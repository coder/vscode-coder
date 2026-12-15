import {
	mkdir,
	readFile,
	readdir,
	rename,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";

import { renameWithRetry, tempFilePath } from "../common/fs";
import { lowercase } from "../common/strings";
import { SshConfigDirError } from "../error/sshConfigDirError";
import { SSH_CONFIG_EXT } from "../storage/pathResolver";

import type { Logger } from "../logging/logger";

class SshConfigBadFormat extends Error {}

interface Block {
	start: number;
	end: number;
}

export interface SshValues {
	Host: string;
	ProxyCommand: string;
	ConnectTimeout: string;
	StrictHostKeyChecking: string;
	UserKnownHostsFile: string;
	PermitLocalCommand: string;
	LogLevel: string;
	ServerAliveInterval: string;
	ServerAliveCountMax: string;
	SendEnv: string;
}

/**
 * Windows ACL repair for the Coder config directory and the files it holds.
 * Elsewhere file modes are enough, so there is none.
 */
export interface ManagedPermissions {
	prepareDirectory(directory: string): Promise<void>;
	secure(filePath: string): Promise<void>;
}

/** An SSH config key at the start of a line, e.g. "ConnectTimeout". */
const SSH_KEY_REGEX = /^[a-zA-Z0-9-]+/;

/** The Coder CLI's START-CODER block, flexible on dash count. */
const CODER_BLOCK_REGEX = /^# -+START-CODER-+$(.*?)^# -+END-CODER-+$/ms;

/** Matches a string that is only an SSH config key. */
const KEY_ONLY_REGEX = /^[a-zA-Z0-9-]+$/;

/** Characters that would break a value out of its config line. */
const UNSAFE_CHARS_REGEX = /[\r\n\0]/;

/** A drive (`C:\`) or UNC (`\\server`) path, unlike MSYS `/c/...`. */
const DRIVE_OR_UNC_PATH_REGEX = /^([a-z]:[\\/]|[\\/]{2}[^\\/])/i;

/** The drive of a forward-slashed Windows path, such as `C:/`. */
const FORWARD_SLASH_DRIVE_REGEX = /^([a-z]):\//i;

/** The drive of an MSYS path, such as `/h` or `/h/dir`. */
const MSYS_DRIVE_REGEX = /^\/([a-z])(?=\/|$)/i;

interface BlockMarkers {
	start: string;
	end: string;
}

/** Released versions wrote deployment blocks with these markers into the user's config. */
function legacyDeploymentMarkers(safeHostname: string): BlockMarkers {
	return {
		start: `# --- START CODER VSCODE ${safeHostname} ---`,
		end: `# --- END CODER VSCODE ${safeHostname} ---`,
	};
}

/**
 * Shared include block; identical bytes from every editor, so writers
 * converge. "CODER INCLUDE <id>" is the convention for Coder-managed include
 * blocks with disjoint hosts, so integrations can recognize each other's.
 */
const INCLUDE_MARKERS: BlockMarkers = {
	start: "# --- START CODER INCLUDE CODER-REMOTE ---",
	end: "# --- END CODER INCLUDE CODER-REMOTE ---",
};

/**
 * The home OpenSSH reads `.ssh/config` from. Off Windows that is the passwd
 * entry, which ignores `HOME`, unlike `os.homedir()`.
 */
export function getSshHomeDir(): string {
	if (process.platform === "win32") {
		return os.homedir();
	}
	try {
		return os.userInfo().homedir;
	} catch {
		// No passwd entry, as for some container users.
		return os.homedir();
	}
}

/**
 * The config Git for Windows ssh reads without `-F`. Undefined off Windows,
 * when Git uses the profile, and for an MSYS home such as `/home/jane`. May
 * name the profile's config.
 */
export function getGitForWindowsSshConfigPath(): string | undefined {
	const home = getGitForWindowsHome();
	return home ? path.win32.join(home, ".ssh", "config") : undefined;
}

/**
 * Git for Windows ssh's home as a Windows path:
 * - `HOME`, where an MSYS drive like `/h` is `H:\`.
 * - Else `HOMEDRIVE` + `HOMEPATH`, which Windows sets at logon: the profile
 *   by default, a network drive such as `H:\` for a domain home folder.
 *
 * Undefined off Windows, when neither is set (Git uses the profile), and for
 * an MSYS home such as `/home/jane`.
 */
function getGitForWindowsHome(): string | undefined {
	const { HOME, HOMEDRIVE, HOMEPATH } = process.env;
	const home =
		HOME || (HOMEDRIVE && HOMEPATH ? HOMEDRIVE + HOMEPATH : undefined);
	if (process.platform !== "win32" || !home) {
		return undefined;
	}
	const windowsHome = home.replace(
		MSYS_DRIVE_REGEX,
		(_, drive: string) => `${drive.toUpperCase()}:\\`,
	);
	return DRIVE_OR_UNC_PATH_REGEX.test(windowsHome) ? windowsHome : undefined;
}

/** Whether every ssh build expands `~` to `os.homedir()`. */
function sshTildeIsHomeDir(): boolean {
	if (process.platform !== "win32") {
		// OpenSSH takes `~` from `HOME` or the passwd entry, by version.
		return getSshHomeDir() === os.homedir();
	}
	// Not when `HOME` is set, even to the profile: Windows OpenSSH misreads a
	// non-ASCII one.
	if (process.env.HOME) {
		return false;
	}
	const gitHome = getGitForWindowsHome();
	const key = (dir: string) => path.win32.resolve(dir).toLowerCase();
	return gitHome === undefined || key(gitHome) === key(os.homedir());
}

/** `dir` relative to the home directory, or undefined when outside it. */
function homeRelativePath(dir: string): string | undefined {
	const pathApi = process.platform === "win32" ? path.win32 : path.posix;
	const relative = pathApi.relative(os.homedir(), dir);
	return relative && !relative.startsWith("..") && !pathApi.isAbsolute(relative)
		? relative
		: undefined;
}

/** `C:/Users/...` as MSYS builds such as Git for Windows spell it: `/c/Users/...`. */
function toMsysPath(dir: string): string {
	return dir.replace(
		FORWARD_SLASH_DRIVE_REGEX,
		(_, drive: string) => `/${drive.toLowerCase()}/`,
	);
}

/** Header of the generated per-deployment file. */
const CODER_SSH_CONFIG_HEADER = `# Coder workspace hosts. Do not edit; the Coder extension rewrites this file
# on every connection. Override options with the "coder.sshConfig" setting.`;

/** SSH options a deployment may set; the rest are ignored. */
const ALLOWED_DEPLOYMENT_KEYS: ReadonlySet<Lowercase<string>> = new Set([
	"addressfamily",
	"batchmode",
	"bindaddress",
	"bindinterface",
	"casignaturealgorithms",
	"challengeresponseauthentication",
	"channeltimeout",
	"checkhostip",
	"ciphers",
	"clearallforwardings",
	"compression",
	"connectionattempts",
	"connecttimeout",
	"controlmaster",
	"controlpersist",
	"escapechar",
	"exitonforwardfailure",
	"fingerprinthash",
	"hashknownhosts",
	"hostbasedacceptedalgorithms",
	"hostkeyalgorithms",
	"identitiesonly",
	"ipqos",
	"kbdinteractiveauthentication",
	"kbdinteractivedevices",
	"kexalgorithms",
	"loglevel",
	"logverbose",
	"macs",
	"nohostauthenticationforlocalhost",
	"numberofpasswordprompts",
	"obscurekeystroketiming",
	"passwordauthentication",
	"port",
	"preferredauthentications",
	"pubkeyacceptedalgorithms",
	"pubkeyacceptedkeytypes",
	"pubkeyauthentication",
	"rekeylimit",
	"requesttty",
	"requiredrsasize",
	"serveralivecountmax",
	"serveraliveinterval",
	"syslogfacility",
	"tcpkeepalive",
	"verifyhostkeydns",
	"visualhostkey",
]);

/** SSH options a deployment may set only to accepted values. */
const CHECKED_DEPLOYMENT_KEYS: ReadonlyMap<
	Lowercase<string>,
	(value: string) => boolean
> = new Map([
	["forwardagent", (value: string) => /^(yes|no)$/i.test(value)],
	["setenv", isPlainSetEnv],
]);

/**
 * Whether every SetEnv pair is written as given: ssh treats quotes, backslashes
 * and "#" as quoting, escapes and comments, and OpenSSH 10.0+ expands "$" and
 * "%" locally. Matches coder/coder. TODO: support quoted values.
 */
function isPlainSetEnv(value: string): boolean {
	return value
		.split(" ")
		.every((pair) => pair.indexOf("=") > 0 && !/["'\\#$%\p{Cc}]/u.test(pair));
}

/**
 * SSH options that fail the connection when a deployment sets them: they can
 * run code, load libraries, or override Coder's managed settings. Matches
 * coder/coder, where they also stop `coder server` from starting.
 */
const REJECTED_DEPLOYMENT_KEYS: ReadonlySet<Lowercase<string>> = new Set([
	"host",
	"match",
	"include",
	"proxycommand",
	"localcommand",
	"permitlocalcommand",
	"remotecommand",
	"knownhostscommand",
	"pkcs11provider",
	"securitykeyprovider",
	"smartcarddevice",
	"xauthlocation",
	"proxyjump",
]);

/**
 * Validate SSH options sent by the Coder deployment, removing the ones outside
 * the allow list, checked options with other values, and options repeated in
 * another case.
 * @throws {Error} when an option is malformed or rejected.
 */
export function validateDeploymentSshOptions(
	options: Record<string, unknown>,
): {
	options: Record<string, string>;
	ignored: string[];
} {
	validateSshConfigOptions(options);
	const lowerKeys = Object.keys(options).map(lowercase);
	const rejected = Object.keys(options).find((_key, i) =>
		REJECTED_DEPLOYMENT_KEYS.has(lowerKeys[i]),
	);
	if (rejected !== undefined) {
		throw new Error(
			`SSH config option ${JSON.stringify(rejected)} from the deployment is not allowed: it can execute code, load shared libraries, or override Coder's managed SSH settings`,
		);
	}
	const ignored = Object.keys(options).filter((key, i) => {
		const lower = lowerKeys[i];
		return (
			!(
				ALLOWED_DEPLOYMENT_KEYS.has(lower) ||
				CHECKED_DEPLOYMENT_KEYS.get(lower)?.(options[key])
			) || lowerKeys.indexOf(lower) !== lowerKeys.lastIndexOf(lower)
		);
	});
	return {
		options: Object.fromEntries(
			Object.entries(options).filter(([key]) => !ignored.includes(key)),
		),
		ignored,
	};
}

/** Validate the key and value of every option in the record. */
function validateSshConfigOptions(
	options: Record<string, unknown>,
): asserts options is Record<string, string> {
	for (const [key, value] of Object.entries(options)) {
		if (!KEY_ONLY_REGEX.test(key)) {
			throw new Error(
				`SSH config option key ${JSON.stringify(key)} is invalid`,
			);
		}
		validateSshValue(`option ${JSON.stringify(key)}`, value);
	}
}

/** Check that the value is a string and cannot break out of its config line. */
function validateSshValue(
	name: string,
	value: unknown,
): asserts value is string {
	if (typeof value !== "string") {
		throw new Error(`SSH config ${name} must be a string`);
	}
	if (UNSAFE_CHARS_REGEX.test(value)) {
		throw new Error(
			`SSH config ${name} must not contain carriage return, newline, or NUL characters`,
		);
	}
}

/**
 * Extract `# :ssh-option=` values from the Coder CLI's config block, or `{}`
 * if there is none. These are flags the user passed to `coder config-ssh`.
 */
export function parseCoderSshOptions(raw: string): Record<string, string> {
	const blockMatch = CODER_BLOCK_REGEX.exec(raw);
	const block = blockMatch?.[1];
	if (!block) {
		return {};
	}
	const prefix = "# :ssh-option=";
	const sshOptionLines = block
		.split(/\r?\n/)
		.filter((line) => line.startsWith(prefix))
		.map((line) => line.slice(prefix.length));

	return parseSshConfig(sshOptionLines);
}

/** Directives ssh accumulates across lines, so merged values extend them. */
const ACCUMULATED_KEYS: Readonly<Record<string, string>> = {
	setenv: "SetEnv",
	sendenv: "SendEnv",
};

function accumulate(existing: string | undefined, value: string): string {
	return [existing, value].filter(Boolean).join(" ");
}

/** Parse "Key value" or "Key=value" lines, accumulating SetEnv and SendEnv. */
export function parseSshConfig(lines: string[]): Record<string, string> {
	return lines.reduce(
		(acc, line) => {
			const keyMatch = SSH_KEY_REGEX.exec(line);
			if (!keyMatch) {
				return acc;
			}

			const key = keyMatch[0];
			const separator = line.at(key.length);
			if (separator !== "=" && separator !== " ") {
				return acc;
			}

			const value = line.slice(key.length + 1);

			const accumulated = ACCUMULATED_KEYS[key.toLowerCase()];
			if (accumulated) {
				if (value !== "") {
					acc[accumulated] = accumulate(acc[accumulated], value);
				}
			} else {
				acc[key] = value;
			}
			return acc;
		},
		{} as Record<string, string>,
	);
}

/** Merge overrides into config; keys match case-insensitively. */
export function mergeSshConfigValues(
	config: Record<string, string>,
	overrides: Record<string, string>,
): Record<string, string> {
	const merged: Record<string, string> = {};

	const caseInsensitiveOverrides: Record<string, string> = {};
	Object.keys(overrides).forEach((key) => {
		caseInsensitiveOverrides[key.toLowerCase()] = key;
	});
	const overridden = new Set(Object.keys(caseInsensitiveOverrides));

	Object.keys(config).forEach((key) => {
		const lower = key.toLowerCase();
		if (caseInsensitiveOverrides[lower]) {
			const correctCaseKey = caseInsensitiveOverrides[lower];
			const value = overrides[correctCaseKey];
			delete caseInsensitiveOverrides[lower];

			const accumulated = ACCUMULATED_KEYS[lower];
			if (accumulated) {
				merged[accumulated] = accumulate(config[key], value);
				return;
			}

			// An empty override removes the key.
			if (value !== "") {
				merged[correctCaseKey] = value;
			}

			return;
		}
		if (overridden.has(lower)) {
			return;
		}
		if (config[key] !== "") {
			merged[key] = config[key];
		}
	});

	Object.keys(caseInsensitiveOverrides).forEach((lower) => {
		const correctCaseKey = caseInsensitiveOverrides[lower];
		const value = overrides[correctCaseKey];

		const accumulated = ACCUMULATED_KEYS[lower];
		if (accumulated && merged[accumulated]) {
			merged[accumulated] = accumulate(merged[accumulated], value);
		} else {
			merged[correctCaseKey] = value;
		}
	});

	return merged;
}

/** The generated per-deployment file. */
export interface CoderSshConfigFile {
	path: string;
	/** Windows ACL repair for the file and its directory; undefined elsewhere. */
	permissions?: ManagedPermissions;
}

/** The deployment's `Host` block. */
export interface CoderSshHost {
	values: SshValues;
	/** Applied over `values`; an empty value removes the option. */
	overrides?: Record<string, string>;
}

/** The directory that holds the per-deployment files. */
export interface CoderSshInclude {
	dir: string;
	/** Selects the legacy block this deployment wrote, to remove it. */
	safeHostname: string;
}

/** The file's content, or `""` when it does not exist. */
export async function readSshConfig(filePath: string): Promise<string> {
	try {
		return await readFile(filePath, "utf-8");
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return "";
		}
		throw error;
	}
}

/**
 * Regenerate the whole per-deployment file; last writer wins.
 * @returns the written content.
 * @throws {Error} on invalid values or overrides.
 * @throws {SshConfigDirError} on a `*.conf` entry that is not a regular
 * file, or a failed `stat`, write or rename.
 */
export async function writeCoderSshConfig(
	file: CoderSshConfigFile,
	host: CoderSshHost,
	logger: Logger,
): Promise<string> {
	const raw = `${CODER_SSH_CONFIG_HEADER}\n\n${renderHostBlock(host)}`;
	try {
		await writeSshConfig(file.path, raw, logger, file.permissions);
	} catch (error) {
		throw new SshConfigDirError(path.dirname(file.path), error);
	}
	return raw;
}

/**
 * Put the shared include first so Coder's options win, removing superseded
 * blocks. Read-modify-write with no locking, like the CLI's config-ssh; when
 * the include is already in place nothing is written.
 * @returns the file's resulting content.
 * @throws {SshConfigBadFormat} on malformed Coder block markers.
 * @throws {Error} on an unrepresentable include path, or a failed read,
 * `stat`, write or rename.
 */
export async function includeCoderSshConfig(
	filePath: string,
	include: CoderSshInclude,
	logger: Logger,
): Promise<string> {
	const block = renderIncludeBlock(include.dir);
	const raw = await readSshConfig(filePath);
	const updated = mergeInclude(filePath, raw, block, include.safeHostname);
	if (updated !== raw) {
		await writeSshConfig(filePath, updated, logger);
		logger.debug("Including SSH config dir", include.dir);
	}
	return updated;
}

function renderHostBlock({ values, overrides = {} }: CoderSshHost): string {
	validateSshConfigOptions({ ...values });
	validateSshConfigOptions(overrides);
	const { Host, ...defaults } = values;
	const config = mergeSshConfigValues(defaults, overrides);
	const options = Object.keys(config)
		.sort()
		.filter((key) => config[key] !== "")
		.map((key) => `  ${key} ${config[key]}`);
	return [`Host ${Host}`, ...options].join("\n");
}

function mergeInclude(
	filePath: string,
	raw: string,
	includeBlock: string,
	safeHostname: string,
): string {
	let rest = raw;
	for (const markers of [
		INCLUDE_MARKERS,
		legacyDeploymentMarkers(safeHostname),
	]) {
		const block = findBlock(filePath, rest, markers);
		if (block) {
			rest = removeRange(rest, block);
		}
	}
	// Trim like removeRange, so a second call is a no-op.
	return [includeBlock, rest.trimStart()].filter(Boolean).join("\n\n");
}

/** Whether this config already consumes the extension's generated hosts. */
export function hasCoderSshInclude(raw: string): boolean {
	return raw.includes(INCLUDE_MARKERS.start);
}

function renderIncludeBlock(dir: string): string {
	// One path per line: open source Remote - SSH extensions read one per Include.
	const includes = includeArguments(dir).map(
		(argument) => `Include "${escapeIncludePath(argument)}/*${SSH_CONFIG_EXT}"`,
	);
	return [
		INCLUDE_MARKERS.start,
		"# Managed by the Coder extension for VS Code and its forks.",
		"# Moves back to the top on connect; override options via coder.sshConfig.",
		...includes,
		INCLUDE_MARKERS.end,
	].join("\n");
}

/**
 * How the Include line spells `dir`:
 * - `~/...` under the home directory, when every build's `~` is that home.
 * - Else absolute. A Windows drive path gets `/C:/...` (Windows OpenSSH;
 *   before 8.0 its only absolute form) and `/c/...` (Git for Windows), and
 *   each build skips the other. A UNC path gets `//server/...` (untested).
 *
 * Windows OpenSSH reads `/c/...` as `\c\...` on the current drive, which any
 * local user can create, so the default setup keeps `~/...`.
 */
function includeArguments(dir: string): string[] {
	const relative = sshTildeIsHomeDir() ? homeRelativePath(dir) : undefined;
	if (relative) {
		return [`~/${relative}`];
	}
	if (process.platform !== "win32") {
		return [dir];
	}
	const forward = dir.replaceAll("\\", "/");
	return FORWARD_SLASH_DRIVE_REGEX.test(forward)
		? [`/${forward}`, toMsysPath(forward)]
		: [forward];
}

function escapeIncludePath(argument: string): string {
	// No escape exists for '"' in quoted arguments.
	if (/[\r\n\0"]/.test(argument)) {
		throw new Error(
			"SSH include path must not contain CR, LF, NUL, or double-quote characters.",
		);
	}
	// Bracket classes, since OpenSSH for Windows can't backslash-escape. `?`
	// stands in for `%`, which only OpenSSH 9.9+ expands as a token.
	return argument
		.replaceAll("\\", "/")
		.replace(/[*?[]/g, "[$&]")
		.replaceAll("%", "?");
}

function findBlock(
	filePath: string,
	raw: string,
	markers: BlockMarkers,
): Block | undefined {
	const startCount = countSubstring(markers.start, raw);
	const endCount = countSubstring(markers.end, raw);
	if (startCount !== endCount) {
		throw new SshConfigBadFormat(
			`Malformed config: ${filePath} has ${startCount} "${markers.start}" and ${endCount} "${markers.end}" markers. Each START marker must have exactly one END marker.`,
		);
	}
	if (startCount > 1) {
		throw new SshConfigBadFormat(
			`Malformed config: ${filePath} has ${startCount} "${markers.start}" blocks. Please remove all but one.`,
		);
	}
	if (startCount === 0) {
		return undefined;
	}

	const start = raw.indexOf(markers.start);
	const endMarkerStart = raw.indexOf(markers.end);
	if (endMarkerStart < start) {
		throw new SshConfigBadFormat(
			`Malformed config: ${filePath} has an "${markers.end}" marker before its "${markers.start}" marker.`,
		);
	}
	return { start, end: endMarkerStart + markers.end.length };
}

function removeRange(raw: string, range: Block): string {
	const before = raw.slice(0, range.start).trimEnd();
	const after = raw.slice(range.end).trimStart();
	return [before, after].filter(Boolean).join("\n\n");
}

/** Atomically write `raw` via a temp file, securing it when managed. */
async function writeSshConfig(
	filePath: string,
	raw: string,
	logger: Logger,
	permissions?: ManagedPermissions,
): Promise<void> {
	const mode = await getFileMode(filePath);
	const dirName = path.dirname(filePath);
	await mkdir(dirName, { mode: 0o700, recursive: true });
	if (permissions) {
		// Must come before any file reset or temporary write in this directory.
		await permissions.prepareDirectory(dirName);
		await repairIncludedFiles(dirName, permissions, logger);
	}
	const tempPath = tempFilePath(
		`${dirName}/.${path.basename(filePath)}`,
		"vscode-coder-tmp",
	);
	await writeTemp(tempPath, raw, mode, logger);
	await repairPermissions(tempPath, permissions, logger);
	await replaceWithTemp(tempPath, filePath, logger);
}

/** Preserve the existing file mode, defaulting to owner-only access. */
async function getFileMode(filePath: string): Promise<number> {
	try {
		return (await stat(filePath)).mode;
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return 0o600;
		}
		throw error;
	}
}

/** Repair every direct Include match; one unsafe sibling blocks every host. */
async function repairIncludedFiles(
	dirName: string,
	permissions: ManagedPermissions,
	logger: Logger,
): Promise<void> {
	const entries = await readdir(dirName, { withFileTypes: true }).catch(
		(error: unknown) => {
			logger.warn("Failed to enumerate Coder-managed SSH config files", error);
			return [];
		},
	);
	for (const entry of entries) {
		if (!entry.name.toLowerCase().endsWith(SSH_CONFIG_EXT)) continue;
		const filePath = path.join(dirName, entry.name);
		// On Windows, fopen fails on a directory, so OpenSSH aborts the whole
		// Include. No ACL change fixes that, so report it instead.
		if (!entry.isFile()) {
			throw new Error(
				`SSH config entry ${filePath} is not a regular file. Move or rename it so it no longer matches *.conf, then reconnect.`,
			);
		}
		await repairPermissions(filePath, permissions, logger);
	}
}

/** Create the temporary file exclusively, leaving any preexisting path alone. */
async function writeTemp(
	tempPath: string,
	raw: string,
	mode: number,
	logger: Logger,
): Promise<void> {
	try {
		await writeFile(tempPath, raw, { encoding: "utf-8", flag: "wx", mode });
	} catch (err) {
		// On EEXIST this write did not create the path, so it must not delete it.
		if (!hasErrorCode(err, "EEXIST")) {
			await discardTemp(tempPath, logger);
		}
		throw new Error(
			`Failed to write temporary SSH config file at ${tempPath}: ${err instanceof Error ? err.message : String(err)}. ` +
				`Please check your disk space, permissions, and that the directory exists.`,
			{ cause: err },
		);
	}
}

/** Log a repair failure without preventing an SSH connection attempt. */
async function repairPermissions(
	filePath: string,
	permissions: ManagedPermissions | undefined,
	logger: Logger,
): Promise<void> {
	try {
		await permissions?.secure(filePath);
	} catch (error) {
		logger.warn("Failed to repair SSH config permissions", filePath, error);
	}
}

/** Replace the destination atomically, cleaning up if the rename fails. */
async function replaceWithTemp(
	tempPath: string,
	filePath: string,
	logger: Logger,
): Promise<void> {
	try {
		await renameWithRetry(rename, tempPath, filePath);
		logger.debug("Saved SSH config", filePath);
	} catch (err) {
		await discardTemp(tempPath, logger);
		throw new Error(
			`Failed to rename temporary SSH config file at ${tempPath} to ${filePath}: ${
				err instanceof Error ? err.message : String(err)
			}. Please check your disk space, permissions, and that the directory exists.`,
			{ cause: err },
		);
	}
}

/** Attempt cleanup without hiding the original write or rename failure. */
async function discardTemp(tempPath: string, logger: Logger): Promise<void> {
	try {
		await unlink(tempPath);
	} catch (unlinkErr) {
		logger.warn("Failed to clean up temp SSH config file", tempPath, unlinkErr);
	}
}

function hasErrorCode(
	error: unknown,
	code: string,
): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === code;
}

/**
 * Return the number of times a substring appears in a string.
 */
export function countSubstring(needle: string, haystack: string): number {
	if (needle.length < 1 || haystack.length < 1) {
		return 0;
	}
	let count = 0;
	let pos = haystack.indexOf(needle);
	while (pos !== -1) {
		count++;
		pos = haystack.indexOf(needle, pos + needle.length);
	}
	return count;
}
