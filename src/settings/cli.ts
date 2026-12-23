import os from "node:os";

import { expandPath } from "../common/fs";
import {
	escapeCommandArg,
	escapeProxyCommandArg,
	escapeProxyCommandPath,
} from "../common/strings";
import { validateDeploymentUrl } from "../common/validation";

import { getHeaderArgs } from "./headers";

import type { WorkspaceConfiguration } from "vscode";

import type { CliFeatureSet } from "../featureSet";

/** The CLI's own store (its config directory or the keyring, shared with the terminal), or a directory private to the extension. */
export type CliAuth = {
	url: string;
	/** Pass `--allow-redirects=false`, overriding user flags and env. */
	refuseRedirects: boolean;
} & (
	| { store: "cli"; useKeyring: boolean }
	| { store: "extension"; configDir: string; useKeyring: false }
);

/**
 * Returns the user's `coder.globalFlags` with `expandPath` applied. For
 * `--flag=value` entries the substitution is scoped to the value half so
 * `--cfg=~/coder` works without rewriting the flag name.
 */
export function getExpandedUserGlobalFlags(
	configs: Pick<WorkspaceConfiguration, "get">,
): string[] {
	return configs.get<string[]>("coder.globalFlags", []).map((flag) => {
		const eq = flag.indexOf("=");
		return eq === -1
			? expandPath(flag)
			: flag.slice(0, eq + 1) + expandPath(flag.slice(eq + 1));
	});
}

/**
 * Flags for the SSH `ProxyCommand`, whose environment the extension can't set.
 * `--token=` hides a host `CODER_SESSION_TOKEN`; a user's `--token` comes
 * later and wins.
 */
export function getGlobalShellFlags(
	configs: Pick<WorkspaceConfiguration, "get">,
	auth: CliAuth,
): string[] {
	// Quoting cannot neutralize the URL: OpenSSH expands `%` tokens before any
	// shell runs, and on Windows no single quoting style covers cmd.exe, Windows
	// OpenSSH (no shell), and `sh`. `maybeAskUrl` rejects these at entry; this
	// covers URLs that reach storage some other way.
	validateDeploymentUrl(auth.url);
	return [
		escapeCommandArg("--token="),
		...buildGlobalFlags(configs, auth, {
			userFlag: escapeCommandArg,
			literal: escapeProxyCommandArg,
			path: escapeProxyCommandPath,
		}),
	];
}

/** Raw flags for `execFile` or `spawn` without a shell; pair them with `getCliProcessEnv`. */
export function getGlobalFlags(
	configs: Pick<WorkspaceConfiguration, "get">,
	auth: CliAuth,
): string[] {
	return buildGlobalFlags(configs, auth, {
		userFlag: identity,
		literal: identity,
		path: identity,
	});
}

const identity = (s: string) => s;

interface FlagEscapers {
	userFlag: (s: string) => string;
	literal: (s: string) => string;
	path: (s: string) => string;
}

/**
 * `process.env` without `CODER_SESSION_TOKEN` (any letter case, optionally
 * `HOMEBREW_`-prefixed), which the CLI would use over its stored session.
 */
export function getCliProcessEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !isSessionTokenEnv(name)),
	);
}

function isSessionTokenEnv(name: string): boolean {
	const upper = name.toUpperCase();
	return (
		upper === "CODER_SESSION_TOKEN" || upper === "HOMEBREW_CODER_SESSION_TOKEN"
	);
}

function buildGlobalFlags(
	configs: Pick<WorkspaceConfiguration, "get">,
	auth: CliAuth,
	escape: FlagEscapers,
): string[] {
	// Escape after stripping so expansion whitespace stays in one shell token.
	// User flags keep shell expansion (e.g. `$VAR`); the auth values and
	// header command are quoted literally.
	const flags = stripManagedFlags(
		getExpandedUserGlobalFlags(configs),
		auth.store === "extension",
	).map(escape.userFlag);
	if (auth.store === "extension") {
		flags.push("--global-config", escape.path(auth.configDir));
	}
	flags.push("--url", escape.literal(auth.url));
	flags.push(`--use-keyring=${auth.useKeyring}`);
	if (auth.refuseRedirects) {
		flags.push("--allow-redirects=false");
	}
	return [...flags, ...getHeaderArgs(configs, escape.literal)];
}

/** Drops `--use-keyring`, and `--global-config` when the extension supplies its own. */
function stripManagedFlags(
	flags: string[],
	stripGlobalConfig: boolean,
): string[] {
	const filtered: string[] = [];
	for (let i = 0; i < flags.length; i++) {
		if (isFlag(flags[i], "--use-keyring")) {
			continue;
		}
		if (stripGlobalConfig && isFlag(flags[i], "--global-config")) {
			// Skip the next item too when the value is a separate entry.
			if (flags[i] === "--global-config") {
				i++;
			}
			continue;
		}
		filtered.push(flags[i]);
	}
	return filtered;
}

function isFlag(item: string, name: string): boolean {
	return (
		item === name || item.startsWith(`${name}=`) || item.startsWith(`${name} `)
	);
}

/** True when `coder.useKeyring` is on and the platform supports it. */
export function isKeyringEnabled(
	configs: Pick<WorkspaceConfiguration, "get">,
): boolean {
	return isKeyringSupported() && configs.get<boolean>("coder.useKeyring", true);
}

/** True when settings allow the CLI's own store: the keyring is on or a user config directory is set. `resolveCliAuth` adds the CLI version gates. */
export function mayUseCliStore(
	configs: Pick<WorkspaceConfiguration, "get">,
): boolean {
	return isKeyringEnabled(configs) || hasUserConfigDir(configs);
}

/** Uses the CLI's own store when the keyring is on or the user set a config directory. */
export function resolveCliAuth(
	configs: Pick<WorkspaceConfiguration, "get">,
	featureSet: CliFeatureSet,
	url: string,
	configDir: string,
): CliAuth {
	const useKeyring = shouldUseKeyring(configs, featureSet, url);
	// A user directory is honored on 2.32+, where the CLI reports its token.
	const userDir = hasUserConfigDir(configs) && featureSet.tokenRead;
	const common = { url, refuseRedirects: featureSet.allowRedirectsFlag };
	if (useKeyring || userDir) {
		return { ...common, store: "cli", useKeyring };
	}
	return { ...common, store: "extension", configDir, useKeyring };
}

function hasUserConfigDir(
	configs: Pick<WorkspaceConfiguration, "get">,
): boolean {
	return (
		Boolean(process.env.CODER_CONFIG_DIR) ||
		getExpandedUserGlobalFlags(configs).some((flag) =>
			isFlag(flag, "--global-config"),
		)
	);
}

/**
 * Returns SSH flags for the `coder ssh` command from user configuration.
 */
export function getSshFlags(
	configs: Pick<WorkspaceConfiguration, "get">,
): string[] {
	// Make sure to match this default with the one in the package.json
	return configs.get<string[]>("coder.sshFlags", ["--disable-autostart"]);
}

/** True on platforms with an OS keyring the CLI supports (macOS, Windows). */
function isKeyringSupported(): boolean {
	const platform = os.platform();
	return platform === "darwin" || platform === "win32";
}

/** Below 2.39 the CLI keys keyring entries by host, so only HTTPS may use it. */
function shouldUseKeyring(
	configs: Pick<WorkspaceConfiguration, "get">,
	featureSet: CliFeatureSet,
	url: string,
): boolean {
	return (
		isKeyringEnabled(configs) &&
		(featureSet.keyringByOrigin || URL.parse(url)?.protocol === "https:")
	);
}
