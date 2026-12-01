import { type ExecFileException, execFile, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import * as vscode from "vscode";

import { validateAgentName, validateIdentifier } from "../common/validation";
import { isAbortError } from "../error/abort";
import { toError } from "../error/normalize";
import { type CliFeatureSet } from "../featureSet";
import {
	type CliAuth,
	getCliProcessEnv,
	getGlobalFlags,
} from "../settings/cli";

/** Resolved CLI environment for invoking the coder binary. */
export interface CliEnv {
	binary: string;
	auth: CliAuth;
	configs: Pick<vscode.WorkspaceConfiguration, "get">;
}

const VERSION_CACHE = new Map<string, { fileKey: string; version: string }>();

/**
 * Return the version from the binary, cached until the file changes on disk.
 * Throw if unable to execute the binary or find the version for any reason.
 */
export async function version(binPath: string): Promise<string> {
	const { mtimeNs, size } = await stat(binPath, { bigint: true });
	const fileKey = `${mtimeNs}:${size}`;
	const cached = VERSION_CACHE.get(binPath);
	if (cached?.fileKey === fileKey) {
		return cached.version;
	}
	const result = await readVersion(binPath);
	VERSION_CACHE.set(binPath, { fileKey, version: result });
	return result;
}

async function readVersion(binPath: string): Promise<string> {
	let stdout: string;
	try {
		const result = await execFileAsync(binPath, [
			"version",
			"--output",
			"json",
		]);
		stdout = result.stdout;
	} catch (error) {
		// It could be an old version without support for --output.
		if (
			isExecFileException(error) &&
			error.stderr?.includes("unknown flag: --output")
		) {
			const result = await execFileAsync(binPath, ["version"]);
			if (result.stdout?.startsWith("Coder")) {
				const v = result.stdout.split(" ")[1]?.trim();
				if (!v) {
					throw new Error(`No version found in output: ${result.stdout}`, {
						cause: error,
					});
				}
				return v;
			}
		}
		throw cliError(error);
	}

	const json = JSON.parse(stdout) as { version?: string };
	if (!json.version) {
		throw new Error(`No version found in output: ${stdout}`);
	}
	return json.version;
}

/**
 * Run `coder speedtest` and return the raw JSON output.
 */
export async function speedtest(
	env: CliEnv,
	workspaceName: string,
	duration?: string,
	signal?: AbortSignal,
): Promise<string> {
	const globalFlags = getGlobalFlags(env.configs, env.auth);
	const args = [...globalFlags, "speedtest", "--output", "json"];
	if (duration) {
		args.push("-t", duration);
	}
	args.push("--", workspaceName);
	try {
		const result = await execFileAsync(env.binary, args, {
			env: getCliProcessEnv(),
			signal,
		});
		return result.stdout;
	} catch (error) {
		throw cliError(error);
	}
}

/**
 * Run `coder netcheck` and return the raw JSON report.
 */
export async function netcheck(
	env: CliEnv,
	signal?: AbortSignal,
): Promise<string> {
	const globalFlags = getGlobalFlags(env.configs, env.auth);
	try {
		const result = await execFileAsync(
			env.binary,
			[...globalFlags, "netcheck"],
			{ env: getCliProcessEnv(), signal },
		);
		return result.stdout;
	} catch (error) {
		throw cliError(error);
	}
}

/**
 * Run `coder support bundle` and save the output zip to the given path.
 */
export async function supportBundle(
	env: CliEnv,
	workspaceName: string,
	options: {
		outputPath: string;
		agentName?: string;
		workspaceFiles?: readonly string[];
		signal?: AbortSignal;
	},
): Promise<void> {
	const { outputPath, agentName, workspaceFiles = [], signal } = options;
	const globalFlags = getGlobalFlags(env.configs, env.auth);
	const args = [
		...globalFlags,
		"support",
		"bundle",
		"--output-file",
		outputPath,
		"--yes",
		...workspaceFiles.flatMap((file) => ["--workspace-file", file]),
		"--",
		workspaceName,
		...(agentName ? [agentName] : []),
	];
	try {
		await execFileAsync(env.binary, args, { env: getCliProcessEnv(), signal });
	} catch (error) {
		throw cliError(error);
	}
}

/**
 * Run `coder ping` in a PTY terminal with Ctrl+C support.
 */
export function ping(env: CliEnv, workspaceName: string): vscode.Terminal {
	const globalFlags = getGlobalFlags(env.configs, env.auth);
	return spawnCliInTerminal({
		name: `Coder Ping: ${workspaceName}`,
		binary: env.binary,
		args: [...globalFlags, "ping", "--", workspaceName],
		banner: ["Press Ctrl+C (^C) to stop.", "─".repeat(40)],
	});
}

/** An app status to open, and the workspace agent its app runs on. */
export interface AppStatusTarget {
	readonly name: string;
	/** Without one, the status opens as a message instead of a terminal. */
	readonly command?: string;
	readonly workspaceOwner: string;
	readonly workspaceName: string;
	readonly agentName: string;
}

/**
 * Open a terminal that runs `coder ssh -- <owner/workspace.agent> <command>`
 * with no local shell in between; typing the command into a local shell would
 * let the deployment run local code.
 */
export function openAppStatusTerminal(
	env: CliEnv & { featureSet: CliFeatureSet },
	app: AppStatusTarget & { readonly command: string },
): void {
	const owner = validateIdentifier(app.workspaceOwner, "workspace owner");
	const workspace = validateIdentifier(app.workspaceName, "workspace name");
	const agent = validateAgentName(app.agentName);
	const args = [
		...getGlobalFlags(env.configs, env.auth),
		"ssh",
		...(env.featureSet.sshTty ? ["--tty"] : []),
		"--",
		`${owner}/${workspace}.${agent}`,
		app.command,
	];
	vscode.window
		.createTerminal({
			name: app.name,
			shellPath: env.binary,
			shellArgs: args,
			env: getCliProcessEnv(),
			strictEnv: true,
		})
		.show(false);
}

const execFileAsync = promisify(execFile);

/** Prefer stderr over the default message which includes the full command line. */
function cliError(error: unknown): Error {
	// Pass aborts through; wrapping erases the AbortError name and would surface stale CLI warnings as the failure.
	if (isAbortError(error)) {
		return error;
	}
	if (isExecFileException(error)) {
		const stderr = error.stderr?.trim();
		if (stderr) {
			return new Error(stderr, { cause: error });
		}
	}
	return toError(error);
}

function isExecFileException(error: unknown): error is ExecFileException {
	return error instanceof Error && "code" in error;
}

/**
 * Spawn a CLI command in a PTY terminal with process lifecycle management.
 */
function spawnCliInTerminal(options: {
	name: string;
	binary: string;
	args: string[];
	banner: string[];
}): vscode.Terminal {
	const writeEmitter = new vscode.EventEmitter<string>();
	const closeEmitter = new vscode.EventEmitter<number | void>();

	// On Unix, `detached` puts the child in its own process group so
	// Ctrl+C can signal the whole subtree. On Windows it would open a
	// visible console window and negative-PID kill is unsupported, so we
	// fall back to proc.kill() there.
	const useProcessGroup = process.platform !== "win32";
	const proc = spawn(options.binary, options.args, {
		env: getCliProcessEnv(),
		detached: useProcessGroup,
	});

	let closed = false;
	let exited = false;
	let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

	const sendSignal = (sig: "SIGINT" | "SIGKILL") => {
		try {
			if (useProcessGroup && proc.pid) {
				process.kill(-proc.pid, sig);
			} else {
				proc.kill(sig);
			}
		} catch {
			// Process already exited.
		}
	};

	const gracefulKill = () => {
		sendSignal("SIGINT");
		// Escalate to SIGKILL if the process doesn't exit promptly.
		forceKillTimer = setTimeout(() => sendSignal("SIGKILL"), 5000);
	};

	const terminal = vscode.window.createTerminal({
		name: options.name,
		pty: {
			onDidWrite: writeEmitter.event,
			onDidClose: closeEmitter.event,
			open: () => {
				for (const line of options.banner) {
					writeEmitter.fire(line + "\r\n");
				}
			},
			close: () => {
				closed = true;
				clearTimeout(forceKillTimer);
				sendSignal("SIGKILL");
				writeEmitter.dispose();
				closeEmitter.dispose();
			},
			handleInput: (data: string) => {
				if (exited) {
					closeEmitter.fire();
				} else if (data === "\x03") {
					if (forceKillTimer) {
						// Second Ctrl+C: force kill immediately.
						clearTimeout(forceKillTimer);
						sendSignal("SIGKILL");
					} else {
						if (!closed) {
							writeEmitter.fire("\r\nStopping...\r\n");
						}
						gracefulKill();
					}
				}
			},
		},
	});

	const fireLines = (data: Buffer) => {
		if (closed) {
			return;
		}
		const lines = data
			.toString()
			.split(/\r*\n/)
			.filter((line) => line !== "");
		for (const line of lines) {
			writeEmitter.fire(line + "\r\n");
		}
	};

	proc.stdout?.on("data", fireLines);
	proc.stderr?.on("data", fireLines);
	proc.on("error", (err) => {
		exited = true;
		clearTimeout(forceKillTimer);
		if (closed) {
			return;
		}
		writeEmitter.fire(`\r\nFailed to start: ${err.message}\r\n`);
		writeEmitter.fire("Press any key to close.\r\n");
	});
	proc.on("close", (code, signal) => {
		// On ENOENT/EACCES, `error` fires first and already wrote the failure
		if (exited || closed) {
			return;
		}
		exited = true;
		clearTimeout(forceKillTimer);
		let reason: string;
		if (signal === "SIGKILL") {
			reason = "Process force killed (SIGKILL)";
		} else if (signal) {
			reason = "Process stopped";
		} else {
			reason = `Process exited with code ${code}`;
		}
		writeEmitter.fire(`\r\n${reason}. Press any key to close.\r\n`);
	});

	terminal.show(false);
	return terminal;
}
