import * as vscode from "vscode";

import { joinNoProxy, pinProxyEnv } from "../api/proxy";
import { LocalProxySettings } from "../settings/proxy";
import { sessionId } from "../telemetry/ids";

import { preventTerminalRestarts } from "./terminalRestarts";

import type {
	GlobalEnvironmentVariableCollection,
	WorkspaceConfiguration,
} from "vscode";

import type { WatchedSetting } from "../configWatcher";

export const SESSION_TYPE_ENV = "CODER_SSH_SESSION_TYPE";

/** Variables that workspace terminals must not inherit. */
const LOCAL_ONLY_ENV = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"CODER_TRACE_SESSION_ID",
	SESSION_TYPE_ENV,
] as const;

type Environment = Record<string, string | undefined>;
type TerminalEnvironmentCollection = Pick<
	GlobalEnvironmentVariableCollection,
	"persistent" | "replace" | "delete" | "clear"
>;
type SshProxyEnvironment = Partial<
	Record<"HTTP_PROXY" | "HTTPS_PROXY" | "NO_PROXY", string>
>;

/**
 * The settings {@link getSshProxyEnvironment} reads, with a display title and a
 * getter for each current value.
 */
export const SSH_PROXY_SETTINGS: ReadonlyArray<
	WatchedSetting & { title: string }
> = [
	{
		setting: "http.proxy",
		title: "HTTP Proxy",
		getValue: () => LocalProxySettings.get("http.proxy"),
	},
	{
		setting: "http.proxySupport",
		title: "HTTP Proxy Support",
		getValue: () => LocalProxySettings.get("http.proxySupport"),
	},
	{
		setting: "http.noProxy",
		title: "HTTP No Proxy",
		getValue: () => LocalProxySettings.get("http.noProxy"),
	},
	{
		setting: "coder.proxyBypass",
		title: "Proxy Bypass",
		getValue: () =>
			vscode.workspace.getConfiguration().get("coder.proxyBypass"),
	},
];

/**
 * Apply the SSH environment that the spawned `coder ssh` ProxyCommand inherits.
 * Includes the proxy config (HTTP_PROXY/HTTPS_PROXY/NO_PROXY), read by the coder
 * CLI like any Go HTTP client, the session ID via CODER_TRACE_SESSION_ID so
 * the CLI reuses the plugin's session ID instead of generating its own, and
 * CODER_SSH_SESSION_TYPE, which ssh forwards to the agent through `SendEnv`. Applied
 * via both process.env (ssh spawned as a child, `remote.SSH.useLocalServer=true`)
 * and the terminal env collection (ssh spawned in a terminal,
 * `useLocalServer=false`, which can't see process.env), since the mode isn't
 * knowable up front. Mutating env rather than the SSH config keeps credentialed
 * URLs off disk and windows independent. Disposable restores both.
 */
export function applySshEnvironment(
	cfg: Pick<WorkspaceConfiguration, "get">,
	collection: TerminalEnvironmentCollection,
	{
		sessionApp,
		remoteAuthority,
	}: { sessionApp: string; remoteAuthority: string },
	env: Environment = process.env,
): vscode.Disposable {
	const values: Environment = {
		...getSshProxyEnvironment(cfg),
		CODER_TRACE_SESSION_ID: sessionId,
		[SESSION_TYPE_ENV]: sessionApp,
	};
	const applied = [
		applyEnvironment(values, env),
		applyTerminalEnvironment(values, collection, remoteAuthority),
	];
	return {
		dispose() {
			for (const entry of applied) {
				entry.dispose();
			}
		},
	};
}

/**
 * Remote-SSH may run ssh or scp in a local terminal. VS Code also applies `values`
 * to workspace terminals, so set them only until the remote responds.
 */
function applyTerminalEnvironment(
	values: Environment,
	collection: TerminalEnvironmentCollection,
	remoteAuthority: string,
): vscode.Disposable {
	let latestRefresh = 0;

	const refresh = async () => {
		const thisRefresh = ++latestRefresh;
		preventTerminalRestarts(
			vscode.window.terminals.filter((terminal) => !isLocalTerminal(terminal)),
		);
		// Set before any await, since a terminal reads these right after it opens.
		for (const [key, value] of Object.entries(values)) {
			if (value) {
				collection.replace(key, value);
			}
		}
		try {
			await localTerminalsStarted();
			await remoteResponds(remoteAuthority);
		} catch {
			return; // Keep them set: ssh may need the proxy to reconnect.
		}
		// Skip if a later refresh or dispose took over.
		if (thisRefresh === latestRefresh) {
			LOCAL_ONLY_ENV.forEach((key) => collection.delete(key));
		}
	};
	const onTerminalChange = (terminal: vscode.Terminal) => {
		if (isLocalTerminal(terminal)) {
			void refresh();
		}
	};

	collection.persistent = false;
	// Drop stale vars from a prior connect (e.g. NO_PROXY set last time, not now).
	collection.clear();
	void refresh();
	// When ssh dies, either event can come first depending on the platform.
	const onOpen = vscode.window.onDidOpenTerminal(onTerminalChange);
	const onClose = vscode.window.onDidCloseTerminal(onTerminalChange);

	return {
		dispose() {
			latestRefresh++;
			onOpen.dispose();
			onClose.dispose();
			collection.clear();
		},
	};
}

/** A terminal has a process ID only once it has read its environment. */
async function localTerminalsStarted(): Promise<void> {
	const localTerminals = vscode.window.terminals.filter(isLocalTerminal);
	await Promise.all(localTerminals.map((terminal) => terminal.processId));
}

/** VS Code holds remote file requests until the connection is up. */
async function remoteResponds(remoteAuthority: string): Promise<void> {
	await vscode.workspace.fs.stat(
		vscode.Uri.from({
			scheme: "vscode-remote",
			authority: remoteAuthority,
			path: "/",
		}),
	);
}

/** In a remote window, VS Code runs a terminal locally when its cwd is a file URI. */
function isLocalTerminal({ creationOptions }: vscode.Terminal): boolean {
	const cwd = "cwd" in creationOptions ? creationOptions.cwd : undefined;
	return cwd instanceof vscode.Uri && cwd.scheme === "file";
}

/** The proxy portion of the SSH environment, derived from VS Code's settings. */
export function getSshProxyEnvironment(
	cfg: Pick<WorkspaceConfiguration, "get">,
): SshProxyEnvironment {
	if (LocalProxySettings.get<string>("http.proxySupport") === "off") {
		return {};
	}

	const httpProxy = trimmed(
		LocalProxySettings.get<string | null>("http.proxy"),
	);
	const noProxy =
		trimmed(cfg.get<string | null>("coder.proxyBypass")) ??
		joinNoProxy(LocalProxySettings.get<string[]>("http.noProxy"));

	return {
		HTTP_PROXY: httpProxy,
		HTTPS_PROXY: httpProxy,
		NO_PROXY: noProxy,
	};
}

function applyEnvironment(
	values: Environment,
	env: Environment,
): vscode.Disposable {
	// Stored `undefined` means the key was absent and should be deleted on cleanup.
	const previous: Environment = {};
	const unpins: Array<() => void> = [];
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) {
			continue;
		}
		if (env === process.env) {
			unpins.push(pinProxyEnv(key));
		}
		previous[key] = env[key];
		env[key] = value;
	}

	let disposed = false;
	return {
		dispose: () => {
			if (disposed) {
				return;
			}
			disposed = true;
			unpins.forEach((unpin) => unpin());
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) {
					delete env[key];
				} else {
					env[key] = value;
				}
			}
		},
	};
}

function trimmed(value: string | null | undefined): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}
