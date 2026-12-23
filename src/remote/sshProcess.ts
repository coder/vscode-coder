import find from "find-process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";

import { cleanupFiles } from "../common/fs";
import { SshTelemetry, type ProcessLossCause } from "../instrumentation/ssh";
import { createStatusBarItem } from "../ui/statusBar";

import { NetworkStatusReporter } from "./networkStatus";
import {
	isOutputLoggingDir,
	isSharedChannelRemoteSshLog,
} from "./sshExtension";

import type { Logger } from "../logging/logger";
import type { TelemetryReporter } from "../telemetry/reporter";

/**
 * Network information from the Coder CLI.
 */
export interface NetworkInfo {
	p2p: boolean;
	latency: number;
	preferred_derp: string;
	derp_latency: Record<string, number>;
	upload_bytes_sec: number;
	download_bytes_sec: number;
	using_coder_connect: boolean;
}

/**
 * Options for creating an SshProcessMonitor.
 */
export interface SshProcessMonitorOptions {
	sshHost: string;
	networkInfoPath: string;
	proxyLogDir?: string;
	logger: Logger;
	// Initial poll interval for SSH process and file discovery (ms)
	discoveryPollIntervalMs?: number;
	// Maximum backoff interval for process and file discovery (ms)
	maxDiscoveryBackoffMs?: number;
	// Poll interval for network info updates
	networkPollInterval?: number;
	// For port-based SSH process discovery
	codeLogDir: string;
	remoteSshExtensionId: string;
	telemetry: TelemetryReporter;
}

// 1 hour cleanup threshold for old network info files
const CLEANUP_NETWORK_MAX_AGE_MS = 60 * 60 * 1000;

interface LogRetention {
	/** Never delete the newest files, up to this many. */
	readonly maxFilesToKeep: number;
	/** Beyond those, delete files older than this. */
	readonly maxAgeMs: number;
}

const PROXY_LOG_RETENTION: LogRetention = {
	maxFilesToKeep: 20,
	maxAgeMs: 7 * 24 * 60 * 60 * 1000,
};

/**
 * Monitors the SSH process for a Coder workspace connection and displays
 * network status in the VS Code status bar.
 */
export class SshProcessMonitor implements vscode.Disposable {
	private readonly statusBarItem: vscode.StatusBarItem;
	private readonly options: Required<
		Omit<SshProcessMonitorOptions, "proxyLogDir" | "telemetry">
	> & {
		readonly proxyLogDir: string | undefined;
	};
	private readonly telemetry: SshTelemetry;

	private readonly _onLogFilePathChange = new vscode.EventEmitter<
		string | undefined
	>();
	private readonly _onPidChange = new vscode.EventEmitter<number | undefined>();

	/**
	 * Event fired when the log file path changes (e.g., after reconnecting to a new process).
	 */
	public readonly onLogFilePathChange = this._onLogFilePathChange.event;

	/**
	 * Event fired when the SSH process PID changes (e.g., after reconnecting).
	 */
	public readonly onPidChange = this._onPidChange.event;

	private disposed = false;
	private currentPid: number | undefined;
	private logFilePath: string | undefined;
	private readonly pendingDelays = new Set<{
		timer: NodeJS.Timeout;
		resolve: () => void;
	}>();
	private lastStaleSearchTime = 0;
	private readonly reporter: NetworkStatusReporter;

	/**
	 * Cleans up network info files older than the specified age.
	 */
	private static async cleanupOldNetworkFiles(
		networkInfoPath: string,
		maxAgeMs: number,
		logger: Logger,
	): Promise<void> {
		await cleanupFiles(networkInfoPath, logger, {
			label: "network info file",
			filter: (name) => name.endsWith(".json"),
			select: (files, now) => files.filter((f) => now - f.mtime > maxAgeMs),
		});
	}

	/**
	 * Cleans up old proxy log files that exceed the retention limit.
	 * Only deletes files older than maxAgeMs when file count exceeds maxFilesToKeep.
	 */
	private static async cleanupOldLogFiles(
		logDir: string,
		{ maxFilesToKeep, maxAgeMs }: LogRetention,
		logger: Logger,
	): Promise<void> {
		await cleanupFiles(logDir, logger, {
			label: "log file",
			filter: (name) => name.startsWith("coder-ssh") && name.endsWith(".log"),
			select: (files, now) =>
				files
					.toSorted((a, b) => a.mtime - b.mtime) // oldest first
					.slice(0, -maxFilesToKeep) // keep the newest maxFilesToKeep
					.filter((f) => now - f.mtime > maxAgeMs), // only delete stale files
		});
	}

	private constructor(options: SshProcessMonitorOptions) {
		this.options = {
			...options,
			proxyLogDir: options.proxyLogDir,
			discoveryPollIntervalMs: options.discoveryPollIntervalMs ?? 1000,
			maxDiscoveryBackoffMs: options.maxDiscoveryBackoffMs ?? 30_000,
			// Matches the SSH update interval
			networkPollInterval: options.networkPollInterval ?? 3000,
		};
		this.telemetry = new SshTelemetry(options.telemetry);
		this.statusBarItem = createStatusBarItem("networkStatus");
		this.reporter = new NetworkStatusReporter(this.statusBarItem);
	}

	/**
	 * Creates and starts an SSH process monitor.
	 * Begins searching for the SSH process in the background.
	 */
	public static start(options: SshProcessMonitorOptions): SshProcessMonitor {
		const monitor = new SshProcessMonitor(options);

		// Clean up old network info files (non-blocking, fire-and-forget)
		SshProcessMonitor.cleanupOldNetworkFiles(
			options.networkInfoPath,
			CLEANUP_NETWORK_MAX_AGE_MS,
			options.logger,
		).catch(() => {
			// Ignore cleanup errors - they shouldn't affect monitoring
		});

		// Clean up old proxy log files (combined: count + age threshold)
		if (options.proxyLogDir) {
			SshProcessMonitor.cleanupOldLogFiles(
				options.proxyLogDir,
				PROXY_LOG_RETENTION,
				options.logger,
			).catch(() => {
				// Ignore cleanup errors - they shouldn't affect monitoring
			});
		}

		monitor.searchForProcess().catch((err) => {
			options.logger.error("Error in SSH process monitor", err);
		});
		return monitor;
	}

	/**
	 * Returns the path to the log file for this connection, or undefined if not found.
	 */
	getLogFilePath(): string | undefined {
		return this.logFilePath;
	}

	/**
	 * Cleans up resources and stops monitoring.
	 */
	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.telemetry.disposed();
		this.disposed = true;
		// Unblock all in-flight delay() calls so concurrent loops exit promptly.
		for (const handle of this.pendingDelays) {
			clearTimeout(handle.timer);
			handle.resolve();
		}
		this.pendingDelays.clear();
		this.statusBarItem.dispose();
		this._onLogFilePathChange.dispose();
		this._onPidChange.dispose();
	}

	/**
	 * Delays for the specified duration. Returns early if disposed.
	 */
	private async delay(ms: number): Promise<void> {
		if (this.disposed) {
			return;
		}
		await new Promise<void>((resolve) => {
			const handle = {
				timer: setTimeout(() => {
					this.pendingDelays.delete(handle);
					resolve();
				}, ms),
				resolve,
			};
			this.pendingDelays.add(handle);
		});
	}

	/**
	 * Searches for the SSH process indefinitely until found or disposed.
	 * Starts monitoring when it finds the process through the port.
	 */
	private async searchForProcess(): Promise<void> {
		const pid = await this.telemetry.traceProcessDiscovery(() =>
			this.discoverSshProcess(),
		);
		if (pid === undefined || this.disposed) {
			return;
		}

		this.setCurrentPid(pid);
		this.startMonitoring();
	}

	private async discoverSshProcess(): Promise<{
		pid: number | undefined;
		attempts: number;
	}> {
		const { discoveryPollIntervalMs, maxDiscoveryBackoffMs, logger, sshHost } =
			this.options;
		let attempts = 0;
		let currentBackoff = discoveryPollIntervalMs;
		let lastFoundPort: number | undefined;

		while (!this.disposed) {
			attempts++;

			if (attempts === 1 || attempts % 10 === 0) {
				logger.debug(
					`SSH process search attempt ${attempts} for host: ${sshHost}`,
				);
			}

			const { pid, port } = await this.findSshProcessByPort();

			// Track port changes to reset backoff after VS Code reconnection
			const portChanged =
				lastFoundPort !== undefined &&
				port !== undefined &&
				port !== lastFoundPort;
			if (portChanged) {
				logger.debug(
					`SSH port changed in log file: ${lastFoundPort} -> ${port}`,
				);
				currentBackoff = discoveryPollIntervalMs;
			}
			if (port !== undefined) {
				lastFoundPort = port;
			}

			if (pid !== undefined) {
				return { pid, attempts };
			}

			await this.delay(currentBackoff);
			currentBackoff = Math.min(currentBackoff * 2, maxDiscoveryBackoffMs);
		}

		return { pid: undefined, attempts };
	}

	/**
	 * Finds SSH process by parsing the Remote SSH extension's log to get the port.
	 * This is more accurate as each VS Code window has a unique port.
	 */
	private async findSshProcessByPort(): Promise<{
		pid?: number;
		port?: number;
	}> {
		const { codeLogDir, remoteSshExtensionId, logger } = this.options;

		try {
			const logPath = await findRemoteSshLogPath(
				codeLogDir,
				remoteSshExtensionId,
				logger,
			);
			if (!logPath) {
				logger.debug("No Remote SSH log file found");
				return {};
			}

			const logContent = await fs.readFile(logPath, "utf8");
			logger.debug(`Read Remote SSH log file:`, logPath);

			const port = findPort(logContent);
			if (!port) {
				logger.debug(`No SSH port found in log file: ${logPath}`);
				return {};
			}

			logger.debug(`Found SSH port ${port} in log file`);

			const processes = await find("port", port);
			if (processes.length === 0) {
				logger.debug(`No process found listening on port ${port}`);
				return { port };
			}

			return { pid: processes[0].pid, port };
		} catch (error) {
			logger.debug("SSH process search failed", error);
			return {};
		}
	}

	/**
	 * Updates the current PID and fires change events.
	 */
	private setCurrentPid(pid: number): void {
		const previousPid = this.currentPid;
		this.currentPid = pid;

		if (previousPid === undefined) {
			this.telemetry.processStarted();
			this.options.logger.info(`SSH connection established (PID: ${pid})`);
			this._onPidChange.fire(pid);
			return;
		}

		if (previousPid === pid) {
			this.telemetry.processRecovered();
			return;
		}

		this.telemetry.processReplaced();
		this.options.logger.info(
			`SSH process changed from ${previousPid} to ${pid}`,
		);
		this.logFilePath = undefined;
		this._onLogFilePathChange.fire(undefined);
		this._onPidChange.fire(pid);
	}

	/**
	 * Starts monitoring tasks after finding the SSH process.
	 */
	private startMonitoring(): void {
		if (this.disposed || this.currentPid === undefined) {
			return;
		}
		const { logger } = this.options;
		this.searchForLogFile().catch((error) => {
			logger.error("Failed to search for log file", error);
		});
		this.monitorNetwork().catch((error) => {
			logger.error("Failed to monitor network", error);
		});
	}

	/**
	 * Searches for the log file for the current PID.
	 * Polls until found or PID changes.
	 */
	private async searchForLogFile(): Promise<void> {
		const {
			proxyLogDir: logDir,
			logger,
			discoveryPollIntervalMs,
			maxDiscoveryBackoffMs,
		} = this.options;
		if (!logDir) {
			return;
		}

		let currentBackoff = discoveryPollIntervalMs;

		const targetPid = this.currentPid;
		while (!this.disposed && this.currentPid === targetPid) {
			try {
				const logFiles = (await fs.readdir(logDir))
					.sort((a, b) => a.localeCompare(b))
					.reverse();
				const logFileName = logFiles.find(
					(file) =>
						file === `${targetPid}.log` || file.endsWith(`-${targetPid}.log`),
				);

				if (logFileName) {
					const foundPath = path.join(logDir, logFileName);
					if (foundPath !== this.logFilePath) {
						this.logFilePath = foundPath;
						logger.info(`Log file found: ${this.logFilePath}`);
						this._onLogFilePathChange.fire(this.logFilePath);
					}
					return;
				}
			} catch {
				logger.debug(`Could not read log directory: ${logDir}`);
			}

			await this.delay(currentBackoff);
			currentBackoff = Math.min(currentBackoff * 2, maxDiscoveryBackoffMs);
		}
	}

	/**
	 * Monitors network info and updates the status bar.
	 * Searches for a new process if the file is stale or unreadable.
	 */
	private async monitorNetwork(): Promise<void> {
		const { networkInfoPath, networkPollInterval, logger } = this.options;
		const staleThreshold = networkPollInterval * 5;
		const maxReadFailures = 5;
		let readFailures = 0;

		while (!this.disposed && this.currentPid !== undefined) {
			const filePath = path.join(networkInfoPath, `${this.currentPid}.json`);
			// undefined = file read OK; string = reason to trigger a new process search
			let searchReason: string | undefined;

			try {
				const stats = await fs.stat(filePath);
				const ageMs = Date.now() - stats.mtime.getTime();
				readFailures = 0;

				if (ageMs > staleThreshold) {
					searchReason = `Network info stale (${Math.round(ageMs / 1000)}s old)`;
				} else {
					const content = await fs.readFile(filePath, "utf8");
					const network = JSON.parse(content) as NetworkInfo;
					const isStale = ageMs > networkPollInterval * 2;
					this.reporter.update(network, isStale);
					this.telemetry.networkSampled(network);
				}
			} catch (error) {
				readFailures++;
				logger.debug(
					`Failed to read network info (attempt ${readFailures}): ${(error as Error).message}`,
				);
				if (readFailures >= maxReadFailures) {
					searchReason = `Network info missing for ${readFailures} attempts`;
				}
			}

			if (searchReason !== undefined) {
				const lossCause: ProcessLossCause =
					readFailures >= maxReadFailures
						? "missing_network_info"
						: "stale_network_info";
				const timeSinceLastSearch = Date.now() - this.lastStaleSearchTime;
				if (timeSinceLastSearch < staleThreshold) {
					await this.delay(staleThreshold - timeSinceLastSearch);
					continue;
				}

				logger.debug(`${searchReason}, searching for new SSH process`);
				this.telemetry.processLost(lossCause);
				// searchForProcess will update PID if a different process is found
				this.lastStaleSearchTime = Date.now();
				await this.searchForProcess();
				return;
			}

			await this.delay(networkPollInterval);
		}
	}
}

/**
 * Finds the Remote SSH extension's log file path.
 * Tries extension-specific folder first (Cursor, Devin Desktop / Windsurf, Antigravity),
 * then output_logging_ fallback (MS VS Code).
 */
async function findRemoteSshLogPath(
	codeLogDir: string,
	extensionId: string,
	logger: Logger,
): Promise<string | undefined> {
	const logsParentDir = path.dirname(codeLogDir);

	// Try extension-specific folder (for VS Code clones like Cursor, Devin Desktop)
	try {
		const extensionLogDir = path.join(logsParentDir, extensionId);
		const remoteSshLog = await findSshLogInDir(extensionLogDir);
		if (remoteSshLog) {
			return remoteSshLog;
		}

		logger.debug(
			`Extension log folder exists but no Remote SSH log found: ${extensionLogDir}`,
		);
	} catch {
		// Extension-specific folder doesn't exist - expected for MS VS Code, try fallback
	}

	try {
		const dirs = await fs.readdir(logsParentDir);
		const outputDirs = dirs
			.filter(isOutputLoggingDir)
			.sort((a, b) => a.localeCompare(b))
			.reverse();

		if (outputDirs.length > 0) {
			const outputPath = path.join(logsParentDir, outputDirs[0]);
			logger.debug(`Using Remote SSH log directory: ${outputPath}`);
			const remoteSshLog = await findSshLogInDir(outputPath);
			if (remoteSshLog) {
				return remoteSshLog;
			}

			logger.debug(
				`Output logging folder exists but no Remote SSH log found: ${outputPath}`,
			);
		} else {
			logger.debug(`No output_logging_ folders found in: ${logsParentDir}`);
		}
	} catch {
		logger.debug(`Could not read logs parent directory: ${logsParentDir}`);
	}

	return undefined;
}

async function findSshLogInDir(dirPath: string): Promise<string | undefined> {
	const files = await fs.readdir(dirPath);
	const remoteSshLog = files.find(isSharedChannelRemoteSshLog);
	return remoteSshLog ? path.join(dirPath, remoteSshLog) : undefined;
}

/** Lines each Remote-SSH extension logs with the SSH process's local port. */
const REMOTE_SSH_PORT_PATTERNS: readonly RegExp[] = [
	// ms-vscode-remote.remote-ssh
	/-> socksPort (?<port>\d+) ->/g,
	/between local port (?<port>\d+)/g,
	// codeium.windsurf-remote-openssh, jeanp413.open-remote-ssh, google.antigravity-remote-openssh
	/=> (?<port>\d+)\(socks\) =>/g,
	// anysphere.remote-ssh before 1.1.5
	/Socks port: (?<port>\d+)/g,
	// anysphere.remote-ssh 1.1.5+: the connection's ssh command, which pipes in
	// the install script (its connection report command does not)
	/Launching SSH server via shell with command: [^\n]*?cursor_remote_install_[^\n]*? -(?:D |L "127\.0\.0\.1:)(?<port>\d+)/g,
];

/**
 * Given the contents of a Remote - SSH log file, find the most recent port
 * number used by the SSH process. This is typically the socks port, but the
 * local port works too.
 *
 * Returns null if no port is found.
 */
export function findPort(text: string): number | null {
	let latest: { index: number; port: number } | undefined;
	for (const pattern of REMOTE_SSH_PORT_PATTERNS) {
		for (const match of text.matchAll(pattern)) {
			const port = match.groups?.port;
			if (port && (latest === undefined || match.index > latest.index)) {
				latest = { index: match.index, port: Number.parseInt(port) };
			}
		}
	}
	return latest?.port ?? null;
}
