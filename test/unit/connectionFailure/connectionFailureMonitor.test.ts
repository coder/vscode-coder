import { vol } from "memfs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import {
	type ConnectionFailure,
	ConnectionFailureMonitor,
} from "@/connectionFailure/connectionFailureMonitor";
import { SshTelemetry } from "@/instrumentation/ssh";

import { createTelemetryHarness } from "../../mocks/telemetry";
import { createMockLogger } from "../../mocks/testHelpers";

import {
	EXTENSION_HOST_GAVE_UP,
	EXTENSION_HOST_RESTARTED,
	MANAGEMENT_GAVE_UP,
	MANAGEMENT_RECONNECTING,
} from "./windowLogLines";

vi.mock("node:fs/promises", async () => (await import("memfs")).fs.promises);

const WINDOW_DIR = "/logs/20261203T100000/window1";
const LOG_PATH = `${WINDOW_DIR}/renderer.log`;

async function setup() {
	// An earlier failure in this window, which must not be reported.
	vol.fromJSON({ [LOG_PATH]: MANAGEMENT_GAVE_UP });
	const { sink, service } = createTelemetryHarness();
	const logger = createMockLogger();
	const failures: ConnectionFailure[] = [];
	const monitor = ConnectionFailureMonitor.start({
		codeLogDir: `${WINDOW_DIR}/exthost/coder.coder-remote`,
		telemetry: new SshTelemetry(service),
		logger,
	});
	monitor.onDidFail((failure) => failures.push(failure));
	await vi.advanceTimersByTimeAsync(0);
	const writeLog = async (text: string): Promise<void> => {
		vol.appendFileSync(LOG_PATH, text);
		await vi.advanceTimersByTimeAsync(500);
	};
	return { sink, logger, failures, writeLog };
}

describe("ConnectionFailureMonitor", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vol.reset();
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("reports the first failure once", async () => {
		const { sink, logger, failures, writeLog } = await setup();

		await writeLog(EXTENSION_HOST_GAVE_UP + MANAGEMENT_RECONNECTING);
		await writeLog(MANAGEMENT_GAVE_UP + MANAGEMENT_GAVE_UP);
		await vi.advanceTimersByTimeAsync(5000);

		expect(failures).toEqual(["management_connection_lost"]);
		expect(logger.flush).toHaveBeenCalledWith("remote_connection_failed");
		expect(sink.expectOne("ssh.connection.failed").properties).toMatchObject({
			kind: "management_connection_lost",
		});
	});

	it("reports a remote extension host that stays down", async () => {
		const { failures, writeLog } = await setup();

		await writeLog(EXTENSION_HOST_GAVE_UP);
		expect(failures).toEqual([]);
		await vi.advanceTimersByTimeAsync(3000);

		expect(failures).toEqual(["extension_host_connection_lost"]);
	});

	interface ExtensionHostRecovery {
		name: string;
		logLevel: vscode.LogLevel;
		log: string;
	}
	it.each<ExtensionHostRecovery>([
		{
			name: "VS Code restarts the remote extension host",
			logLevel: vscode.LogLevel.Info,
			log: EXTENSION_HOST_GAVE_UP + EXTENSION_HOST_RESTARTED,
		},
		{
			name: "the log level hides restarts",
			logLevel: vscode.LogLevel.Warning,
			log: EXTENSION_HOST_GAVE_UP,
		},
	])("reports nothing when $name", async ({ logLevel, log }) => {
		vi.spyOn(vscode.env, "logLevel", "get").mockReturnValue(logLevel);
		const { failures, writeLog } = await setup();

		await writeLog(log);
		await vi.advanceTimersByTimeAsync(5000);

		expect(failures).toEqual([]);
	});
});
