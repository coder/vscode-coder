import * as path from "node:path";
import * as vscode from "vscode";

import { resolveLogContext } from "../supportBundle/logFiles";

import { LogFileReader } from "./logFileReader";
import { parseWindowLogLine, type WindowLogEvent } from "./windowLog";

import type { SshTelemetry } from "../instrumentation/ssh";
import type { Logger } from "../logging/logger";

export type ConnectionFailure = Exclude<
	WindowLogEvent,
	"extension_host_restarted"
>;

export interface ConnectionFailureMonitorOptions {
	readonly codeLogDir: string;
	readonly telemetry: SshTelemetry;
	readonly logger: Logger;
}

/**
 * VS Code waits up to 2s for the extension host's exit info before it logs a restart:
 * https://github.com/microsoft/vscode/blob/e54c42b3917fa85e6f8e7c1eef3853f4db66cef6/src/vs/workbench/services/extensions/common/abstractExtensionService.ts#L899-L925
 */
const EXTENSION_HOST_RESTART_WAIT_MS = 3000;
const POLL_INTERVAL_MS = 250;

/**
 * Watches the window log and fires `onDidFail` once, when VS Code gives up on
 * the remote connection.
 */
export class ConnectionFailureMonitor implements vscode.Disposable {
	private readonly failEmitter = new vscode.EventEmitter<ConnectionFailure>();
	public readonly onDidFail = this.failEmitter.event;

	private disposed = false;
	private timer: NodeJS.Timeout | undefined;
	private extensionHostLostAt: number | undefined;
	private readFailing = false;

	private constructor(
		private readonly options: ConnectionFailureMonitorOptions,
	) {}

	public static start(
		options: ConnectionFailureMonitorOptions,
	): ConnectionFailureMonitor {
		const monitor = new ConnectionFailureMonitor(options);
		const logContext = resolveLogContext(options.codeLogDir);
		if (logContext) {
			const logPath = path.join(logContext.currentWindowPath, "renderer.log");
			void monitor.poll(new LogFileReader(logPath));
		} else {
			options.logger.debug(
				"Unrecognized log directory layout; not monitoring connection failures",
			);
		}
		return monitor;
	}

	public dispose(): void {
		this.disposed = true;
		clearTimeout(this.timer);
		this.failEmitter.dispose();
	}

	private async poll(reader: LogFileReader): Promise<void> {
		const lines = await this.readNewLines(reader);
		if (this.disposed) {
			return;
		}
		const failure = this.findFailure(lines);
		if (failure) {
			this.fail(failure);
		} else {
			this.timer = setTimeout(() => void this.poll(reader), POLL_INTERVAL_MS);
		}
	}

	/**
	 * Reads the lines added since the last poll. Never throws: a failed read
	 * returns no lines, is retried next poll, and is logged once per outage.
	 */
	private async readNewLines(reader: LogFileReader): Promise<string[]> {
		try {
			const lines = await reader.readNewLines();
			this.readFailing = false;
			return lines;
		} catch (error) {
			if (!this.readFailing) {
				this.options.logger.debug(
					"Could not read the VS Code window log",
					error,
				);
			}
			this.readFailing = true;
			return [];
		}
	}

	/**
	 * A lost extension host only counts as a failure if VS Code does not
	 * restart it within the wait.
	 */
	private findFailure(lines: readonly string[]): ConnectionFailure | undefined {
		for (const line of lines) {
			const event = parseWindowLogLine(line);
			if (event === "extension_host_restarted") {
				this.extensionHostLostAt = undefined;
			} else if (event === "extension_host_connection_lost") {
				// Restarts are logged at info level; above it a recovery looks like a failure.
				if (vscode.env.logLevel <= vscode.LogLevel.Info) {
					this.extensionHostLostAt ??= Date.now();
				}
			} else if (event) {
				return event;
			}
		}
		const lostAt = this.extensionHostLostAt;
		return lostAt !== undefined &&
			Date.now() - lostAt >= EXTENSION_HOST_RESTART_WAIT_MS
			? "extension_host_connection_lost"
			: undefined;
	}

	private fail(failure: ConnectionFailure): void {
		const { logger, telemetry } = this.options;
		logger.warn(`VS Code gave up on the remote connection: ${failure}`);
		// Write out buffered debug logs before a reload can drop them.
		logger.flush("remote_connection_failed");
		telemetry.connectionFailed(failure);
		this.failEmitter.fire(failure);
		this.dispose();
	}
}
