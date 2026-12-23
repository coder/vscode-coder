import * as path from "node:path";

import { type Logger } from "../logging/logger";
import {
	isOutputLoggingDir,
	isRemoteSshExtensionDir,
	isSharedChannelRemoteSshLog,
} from "../remote/sshExtension";
import * as localJsonlFiles from "../telemetry/localJsonlFiles";

import {
	addFiles,
	collectDirFiles,
	collectMatchingFiles,
	type CollectedFile,
	isLogFile,
	normalizeZipPath,
	prefixFiles,
	readDirents,
	readLogFile,
} from "./files";
import { collectSettingsFile } from "./settings";

export interface LogSources {
	activeProxyLogPath?: string;
	proxyLogDir?: string;
	extensionLogDir?: string;
	telemetryDir?: string;
}

interface WindowLogDir {
	relativePath: string;
	windowPath: string;
}

interface LogContext {
	currentWindowPath: string;
	logsRoot: string;
}

/**
 * Proxy, Remote-SSH, and extension logs from recent windows plus a redacted
 * settings snapshot, keyed by zip path under `vscode-logs/`.
 */
export async function collectVsCodeDiagnostics(
	sources: LogSources,
	logger: Logger,
): Promise<Map<string, Uint8Array>> {
	const files = await collectSupportLogFiles(sources, logger);
	const settings = collectSettingsFile(logger);
	if (settings) {
		files.set("vscode-logs/settings.json", settings);
	}
	return files;
}

export async function collectSupportLogFiles(
	sources: LogSources,
	logger: Logger,
): Promise<Map<string, Uint8Array>> {
	const files = await collectProxyLogs(sources, logger);
	if (sources.extensionLogDir) {
		addFiles(
			files,
			await collectVsCodeWindowLogs(sources.extensionLogDir, logger),
		);
	}
	if (sources.telemetryDir) {
		addFiles(files, await collectTelemetryFiles(sources.telemetryDir, logger));
	}
	return files;
}

export function resolveLogContext(
	extensionLogDir: string,
): LogContext | undefined {
	const resolved = path.resolve(extensionLogDir);
	const exthostDir = path.dirname(resolved);
	const windowDir = path.dirname(exthostDir);
	const windowName = path.basename(windowDir);
	const sessionDir = path.dirname(windowDir);

	// Match the layout, not the id: forks rebrand it.
	if (path.basename(exthostDir) !== "exthost" || !isWindowDirName(windowName)) {
		return undefined;
	}

	const sessionName = path.basename(sessionDir);
	return {
		currentWindowPath: windowDir,
		// Anchored so `20240101T000000-foo` doesn't widen logsRoot.
		logsRoot: /^\d{8}T\d{6}$/.test(sessionName)
			? path.dirname(sessionDir)
			: sessionDir,
	};
}

export async function collectWindowLogDirs(
	logsRoot: string,
	logger: Logger,
): Promise<WindowLogDir[]> {
	const windows: WindowLogDir[] = [];
	await Promise.all(
		(await readDirents(logsRoot, logger)).map(async (entry) => {
			if (!entry.isDirectory()) return;
			const entryPath = path.join(logsRoot, entry.name);
			if (isWindowDirName(entry.name)) {
				windows.push({ relativePath: entry.name, windowPath: entryPath });
				return;
			}
			for (const sub of await readDirents(entryPath, logger)) {
				if (sub.isDirectory() && isWindowDirName(sub.name)) {
					windows.push({
						relativePath: `${entry.name}/${sub.name}`,
						windowPath: path.join(entryPath, sub.name),
					});
				}
			}
		}),
	);
	return windows.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

async function collectTelemetryFiles(
	telemetryDir: string,
	logger: Logger,
): Promise<Map<string, Uint8Array>> {
	return prefixFiles(
		"vscode-logs/telemetry",
		await collectDirFiles(telemetryDir, logger, {
			filter: localJsonlFiles.isFileName,
			warnOnMissing: false,
		}),
	);
}

async function collectProxyLogs(
	sources: LogSources,
	logger: Logger,
): Promise<Map<string, Uint8Array>> {
	const files = new Map<string, Uint8Array>();
	const activeBasename = sources.activeProxyLogPath
		? path.basename(sources.activeProxyLogPath)
		: undefined;

	if (sources.activeProxyLogPath && activeBasename) {
		// No age cutoff: long sessions outlive the window.
		const file = await readLogFile(sources.activeProxyLogPath, logger);
		if (file) {
			files.set(`vscode-logs/proxy/${activeBasename}`, file.data);
		}
	}

	if (sources.proxyLogDir) {
		addFiles(
			files,
			prefixFiles(
				"vscode-logs/proxy",
				// Already added above; don't double-bundle.
				await collectDirFiles(sources.proxyLogDir, logger, {
					filter: (name) => isProxyLogFile(name) && name !== activeBasename,
				}),
			),
		);
	}
	return files;
}

async function collectVsCodeWindowLogs(
	extensionLogDir: string,
	logger: Logger,
): Promise<Map<string, Uint8Array>> {
	const files = new Map<string, Uint8Array>();
	const context = resolveLogContext(extensionLogDir);

	if (!context) {
		// Non-canonical layout: scan the ext dir and assumed window dir.
		addFiles(
			files,
			prefixFiles(
				"vscode-logs/extension",
				await collectDirFiles(extensionLogDir, logger, { filter: isLogFile }),
			),
		);
		const exthostDir = path.dirname(extensionLogDir);
		const windowDir =
			path.basename(exthostDir) === "exthost"
				? path.dirname(exthostDir)
				: exthostDir;
		for (const log of await collectMatchingFiles(
			windowDir,
			logger,
			isRemoteSshLog,
		)) {
			files.set(
				`vscode-logs/remote-ssh/${normalizeZipPath(log.relativePath)}`,
				log.data,
			);
		}
		return files;
	}

	const extensionId = path.basename(extensionLogDir);
	const currentWindowSshLogs: CollectedFile[] = [];

	for (const window of await collectWindowLogDirs(context.logsRoot, logger)) {
		const extLogs = await collectDirFiles(
			path.join(window.windowPath, "exthost", extensionId),
			logger,
			{ filter: isLogFile, warnOnMissing: false },
		);
		// Window never hosted Coder; its SSH logs aren't ours.
		if (extLogs.size === 0) continue;

		addFiles(
			files,
			prefixFiles(
				`vscode-logs/extension/${normalizeZipPath(window.relativePath)}`,
				extLogs,
			),
		);
		// The window log holds VS Code's own remote connection and reconnect lines.
		addFiles(
			files,
			prefixFiles(
				`vscode-logs/window/${normalizeZipPath(window.relativePath)}`,
				await collectDirFiles(window.windowPath, logger, {
					filter: isWindowLogFile,
					warnOnMissing: false,
				}),
			),
		);

		const isCurrent = window.windowPath === context.currentWindowPath;
		for (const sshLog of await collectMatchingFiles(
			window.windowPath,
			logger,
			isRemoteSshLog,
		)) {
			const relativePath = normalizeZipPath(
				path.join(window.relativePath, sshLog.relativePath),
			);
			files.set(`vscode-logs/remote-ssh/${relativePath}`, sshLog.data);
			if (isCurrent) {
				currentWindowSshLogs.push({ ...sshLog, relativePath });
			}
		}
	}

	// Current window only: others would mislabel a stale log.
	const activeLog = newestLog(currentWindowSshLogs);
	if (activeLog) {
		files.set(
			`vscode-logs/remote-ssh/${path.basename(activeLog.relativePath)}`,
			activeLog.data,
		);
	}
	return files;
}

/**
 * `window<N>`, or Cursor Glass's per-workspace `window<N>_wb<K>`:
 * https://github.com/microsoft/vscode/blob/e54c42b3917fa85e6f8e7c1eef3853f4db66cef6/src/vs/workbench/services/environment/electron-browser/environmentService.ts#L113-L116
 */
const isWindowDirName = (name: string): boolean =>
	/^window\d+(_wb\d+)?$/i.test(name);

/**
 * `renderer.log`, plus spdlog's rotated `renderer.N.log`:
 * https://github.com/gabime/spdlog/blob/71ab85cdcde1de4c4ab824305ec8cbde8f30c483/include/spdlog/sinks/rotating_file_sink-inl.h#L52-L53
 */
const isWindowLogFile = (name: string): boolean =>
	/^renderer(\.\d+)?\.log$/.test(name);

// Coder CLI logs: `coder-ssh-*.log` or bare `<pid>.log`.
const isProxyLogFile = (name: string): boolean =>
	isLogFile(name) && (name.startsWith("coder-ssh") || /^\d+\.log$/.test(name));

function isRemoteSshLog(relativePath: string, fileName: string): boolean {
	if (!isLogFile(fileName)) {
		return false;
	}
	const parts = normalizeZipPath(relativePath).split("/");
	// exthost dir is per-extension; output_logging_* is shared.
	if (parts.some(isRemoteSshExtensionDir)) {
		return true;
	}
	return (
		parts.some(isOutputLoggingDir) && isSharedChannelRemoteSshLog(fileName)
	);
}

function newestLog(logs: CollectedFile[]): CollectedFile | undefined {
	let newest: CollectedFile | undefined;
	for (const log of logs) {
		if (
			!newest ||
			log.mtimeMs > newest.mtimeMs ||
			// Locale-stable tie-break (not localeCompare).
			(log.mtimeMs === newest.mtimeMs && log.relativePath > newest.relativePath)
		) {
			newest = log;
		}
	}
	return newest;
}
