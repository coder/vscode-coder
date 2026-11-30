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
 * Restricts the Coder-managed config directory and the files it generates.
 * A config without one is not Coder-managed, so it is written untouched.
 */
export interface ManagedPermissions {
	prepareDirectory(directory: string): Promise<void>;
	secure(filePath: string): Promise<void>;
}

/** Injectable for tests. */
export interface FileSystem {
	mkdir: typeof mkdir;
	readFile: typeof readFile;
	readdir: typeof readdir;
	rename: typeof rename;
	stat: typeof stat;
	unlink: typeof unlink;
	writeFile: typeof writeFile;
}

const defaultFileSystem: FileSystem = {
	mkdir,
	readFile,
	readdir,
	rename,
	stat,
	unlink,
	writeFile,
};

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

/**
 * SSH options a deployment may not set, mirroring the server's validation of
 * --ssh-config-options (codersdk.ValidateSSHConfigOption).
 */
const DENIED_DEPLOYMENT_KEYS: ReadonlySet<Lowercase<string>> = new Set([
	// Structural directives that escape Coder's managed block.
	"host",
	"match",
	"include",
	// Directives that run an attacker-supplied command string.
	"proxycommand",
	"localcommand",
	"permitlocalcommand",
	"remotecommand",
	"knownhostscommand",
	// Directives that load an attacker-controlled shared library.
	"pkcs11provider",
	"securitykeyprovider",
	"smartcarddevice",
	// Directives that execute a command for X11 authentication.
	"xauthlocation",
	// Conflicts with Coder's managed ProxyCommand.
	"proxyjump",
]);

/**
 * Options that send local environment variables (directly or through `${VAR}`
 * expansion) or local sockets to the workspace. Ignored rather than rejected,
 * since the server accepts them.
 */
const IGNORED_DEPLOYMENT_KEYS: ReadonlySet<Lowercase<string>> = new Set([
	"sendenv",
	"setenv",
	"user",
	"remoteforward",
]);

/**
 * Connection-critical options Coder always writes itself, so the error must
 * not suggest overriding them in coder.sshConfig.
 */
const PINNED_KEYS: ReadonlySet<Lowercase<string>> = new Set([
	"proxycommand",
	"userknownhostsfile",
	"stricthostkeychecking",
]);

/**
 * Validate SSH options sent by the Coder deployment, removing the ignored ones.
 * Keys in `userOverrides` are exempt from the deny list: the user's value wins
 * the merge, so the deployment's value is never written.
 * @throws {Error} when an option is malformed or denied.
 */
export function validateDeploymentSshOptions(
	options: Record<string, unknown>,
	userOverrides: Record<string, string>,
): { options: Record<string, string>; ignored: string[] } {
	validateSshConfigOptions(options);
	const overridden = new Set(Object.keys(userOverrides).map(lowercase));
	const denied = Object.keys(options).filter((key) => {
		const lower = lowercase(key);
		return DENIED_DEPLOYMENT_KEYS.has(lower) && !overridden.has(lower);
	});
	if (denied.length > 0) {
		const quote = (keys: string[]) =>
			keys.map((key) => JSON.stringify(key)).join(", ");
		const pinned = denied.filter((key) => PINNED_KEYS.has(lowercase(key)));
		const overridable = denied.filter((key) => !pinned.includes(key));
		let message = `The Coder deployment tried to set SSH options that could run code or change how Coder connects: ${quote(denied)}.`;
		if (overridable.length > 0) {
			message += ` To allow ${quote(overridable)}, set the option yourself in the "coder.sshConfig" setting, which overrides the deployment.`;
		}
		if (pinned.length > 0) {
			message += ` Coder manages ${quote(pinned)}, which cannot be overridden.`;
		}
		throw new Error(message);
	}
	const ignored = Object.keys(options).filter((key) =>
		IGNORED_DEPLOYMENT_KEYS.has(lowercase(key)),
	);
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

export class SshConfig {
	private readonly filePath: string;
	private readonly fileSystem: FileSystem;
	private readonly logger: Logger;
	private raw: string | undefined;
	/** Marks this file as Coder-managed; absent for the user's own config. */
	private readonly permissions: ManagedPermissions | undefined;

	constructor(
		filePath: string,
		logger: Logger,
		fileSystem: FileSystem = defaultFileSystem,
		permissions?: ManagedPermissions,
	) {
		this.filePath = filePath;
		this.logger = logger;
		this.fileSystem = fileSystem;
		this.permissions = permissions;
	}

	async load() {
		this.raw = await this.read();
		this.logger.debug("Loaded SSH config", this.filePath);
	}

	/**
	 * Regenerate the whole per-deployment file; last-writer-wins.
	 * @throws {Error} on invalid values or overrides, a `*.conf` entry that is
	 * not a regular file, or a failed `stat`, write or rename.
	 */
	async update(values: SshValues, overrides?: Record<string, string>) {
		const block = this.renderDeploymentBlock(values, overrides);
		this.raw = `${CODER_SSH_CONFIG_HEADER}\n\n${block}`;
		await this.save();
	}

	/**
	 * Keep the shared include first so our options win, removing superseded
	 * blocks. Read-modify-write with no locking, like the CLI's config-ssh;
	 * when the include is already in place nothing is written.
	 * @throws {SshConfigBadFormat} on malformed Coder block markers.
	 * @throws {Error} on an unrepresentable include path, or a failed read,
	 * `stat`, write or rename.
	 */
	async updateInclude(includeDir: string, safeHostname: string) {
		const block = this.renderIncludeBlock(this.includeArguments(includeDir));
		const raw = await this.read();
		this.raw = this.mergeInclude(raw, block, safeHostname);
		if (this.raw !== raw) {
			await this.save();
			this.logger.debug("Including SSH config dir", includeDir);
		}
	}

	public getRaw() {
		if (this.raw === undefined) {
			throw new Error("SshConfig is not loaded. Try sshConfig.load()");
		}

		return this.raw;
	}

	/**
	 * Render the deployment's block, validating everything written into it.
	 * @throws {Error} when the values or overrides fail validation.
	 */
	private renderDeploymentBlock(
		values: SshValues,
		overrides?: Record<string, string>,
	): string {
		validateSshConfigOptions({ ...values });
		validateSshConfigOptions(overrides ?? {});
		const { Host, ...defaults } = values;
		const config = mergeSshConfigValues(defaults, overrides ?? {});
		const options = Object.keys(config)
			.sort()
			.filter((key) => config[key] !== "")
			.map((key) => `  ${key} ${config[key]}`);
		return [`Host ${Host}`, ...options].join("\n");
	}

	private findBlock(raw: string, markers: BlockMarkers): Block | undefined {
		const startCount = countSubstring(markers.start, raw);
		const endCount = countSubstring(markers.end, raw);
		if (startCount !== endCount) {
			throw new SshConfigBadFormat(
				`Malformed config: ${this.filePath} has ${startCount} "${markers.start}" and ${endCount} "${markers.end}" markers. Each START marker must have exactly one END marker.`,
			);
		}
		if (startCount > 1) {
			throw new SshConfigBadFormat(
				`Malformed config: ${this.filePath} has ${startCount} "${markers.start}" blocks. Please remove all but one.`,
			);
		}
		if (startCount === 0) {
			return undefined;
		}

		const start = raw.indexOf(markers.start);
		const endMarkerStart = raw.indexOf(markers.end);
		if (endMarkerStart < start) {
			throw new SshConfigBadFormat(
				`Malformed config: ${this.filePath} has an "${markers.end}" marker before its "${markers.start}" marker.`,
			);
		}
		return { start, end: endMarkerStart + markers.end.length };
	}

	private renderIncludeBlock(includeArguments: string[]): string {
		return [
			INCLUDE_MARKERS.start,
			"# Managed by the Coder extension for VS Code and its forks.",
			"# Moves back to the top on connect; override options via coder.sshConfig.",
			`Include ${includeArguments
				.map((dir) => `"${this.escapeIncludePath(dir)}/*${SSH_CONFIG_EXT}"`)
				.join(" ")}`,
			INCLUDE_MARKERS.end,
		].join("\n");
	}

	/**
	 * How the Include line spells `includeDir`:
	 * - `~/...` under the home directory, when every build's `~` is that home.
	 * - Else absolute. A Windows drive path gets `/C:/...` (Windows OpenSSH;
	 *   before 8.0 its only absolute form) and `/c/...` (Git for Windows), and
	 *   each build skips the other. A UNC path gets `//server/...` (untested).
	 *
	 * Windows OpenSSH reads `/c/...` as `\c\...` on the current drive, which
	 * any local user can create, so the default setup keeps `~/...`.
	 */
	private includeArguments(includeDir: string): string[] {
		const relative = sshTildeIsHomeDir()
			? homeRelativePath(includeDir)
			: undefined;
		if (relative) {
			return [`~/${relative}`];
		}
		if (process.platform !== "win32") {
			return [includeDir];
		}
		const dir = includeDir.replaceAll("\\", "/");
		return FORWARD_SLASH_DRIVE_REGEX.test(dir)
			? [`/${dir}`, toMsysPath(dir)]
			: [dir];
	}

	private escapeIncludePath(argument: string): string {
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

	private mergeInclude(
		raw: string,
		includeBlock: string,
		safeHostname: string,
	): string {
		let rest = raw;
		const superseded = [INCLUDE_MARKERS, legacyDeploymentMarkers(safeHostname)];
		for (const markers of superseded) {
			const block = this.findBlock(rest, markers);
			if (block) {
				rest = this.removeRange(rest, block);
			}
		}
		// Trim like removeRange, so a second call is a no-op.
		return [includeBlock, rest.trimStart()].filter(Boolean).join("\n\n");
	}

	private removeRange(raw: string, range: Block): string {
		const before = raw.slice(0, range.start).trimEnd();
		const after = raw.slice(range.end).trimStart();
		return [before, after].filter(Boolean).join("\n\n");
	}

	/** Atomically write raw via a temp file. */
	private async save(): Promise<void> {
		const existingMode = await this.getFileMode();
		const fileName = path.basename(this.filePath);
		const dirName = path.dirname(this.filePath);
		await this.fileSystem.mkdir(dirName, {
			mode: 0o700,
			recursive: true,
		});
		// Must come before any file reset or temporary write in this directory.
		await this.permissions?.prepareDirectory(dirName);
		await this.repairIncludedFiles(dirName);
		const tempPath = tempFilePath(
			`${dirName}/.${fileName}`,
			"vscode-coder-tmp",
		);
		await this.writeTemp(tempPath, existingMode);
		await this.repairPermissions(tempPath);
		await this.replaceWithTemp(tempPath);
	}

	/** Preserve the existing file mode, defaulting to owner-only access. */
	private async getFileMode(): Promise<number> {
		try {
			return (await this.fileSystem.stat(this.filePath)).mode;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return 0o600;
			}
			throw error;
		}
	}

	/** Repair every direct Include match; one unsafe sibling blocks every host. */
	private async repairIncludedFiles(dirName: string): Promise<void> {
		if (!this.permissions) return;
		const entries = await this.fileSystem
			.readdir(dirName, { withFileTypes: true })
			.catch((error: unknown) => {
				this.logger.warn(
					"Failed to enumerate Coder-managed SSH config files",
					error,
				);
				return [];
			});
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
			await this.repairPermissions(filePath);
		}
	}

	/** Create the temporary file exclusively, leaving any preexisting path alone. */
	private async writeTemp(tempPath: string, mode: number): Promise<void> {
		try {
			await this.fileSystem.writeFile(tempPath, this.getRaw(), {
				encoding: "utf-8",
				flag: "wx",
				mode,
			});
		} catch (err) {
			// On EEXIST this write did not create the path, so it must not delete it.
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
				await this.discardTemp(tempPath);
			}
			throw new Error(
				`Failed to write temporary SSH config file at ${tempPath}: ${err instanceof Error ? err.message : String(err)}. ` +
					`Please check your disk space, permissions, and that the directory exists.`,
				{ cause: err },
			);
		}
	}

	/** Log a repair failure without preventing an SSH connection attempt. */
	private async repairPermissions(filePath: string): Promise<void> {
		try {
			await this.permissions?.secure(filePath);
		} catch (error) {
			this.logger.warn(
				"Failed to repair SSH config permissions",
				filePath,
				error,
			);
		}
	}

	/** Replace the destination atomically, cleaning up if the rename fails. */
	private async replaceWithTemp(tempPath: string): Promise<void> {
		try {
			await renameWithRetry(
				(src, dest) => this.fileSystem.rename(src, dest),
				tempPath,
				this.filePath,
			);
			this.logger.debug("Saved SSH config", this.filePath);
		} catch (err) {
			await this.discardTemp(tempPath);
			throw new Error(
				`Failed to rename temporary SSH config file at ${tempPath} to ${this.filePath}: ${
					err instanceof Error ? err.message : String(err)
				}. Please check your disk space, permissions, and that the directory exists.`,
				{ cause: err },
			);
		}
	}

	/** Attempt cleanup without hiding the original write or rename failure. */
	private async discardTemp(tempPath: string): Promise<void> {
		try {
			await this.fileSystem.unlink(tempPath);
		} catch (unlinkErr) {
			this.logger.warn(
				"Failed to clean up temp SSH config file",
				tempPath,
				unlinkErr,
			);
		}
	}

	private async read(): Promise<string> {
		try {
			return await this.fileSystem.readFile(this.filePath, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return "";
			}
			throw error;
		}
	}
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
