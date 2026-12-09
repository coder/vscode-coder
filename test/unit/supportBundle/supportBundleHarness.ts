import { strToU8, unzipSync, zipSync } from "fflate";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { onTestFinished, vi } from "vitest";
import * as vscode from "vscode";

import * as cliExec from "@/cli/cliExec";

import { createTestTelemetryService, TestSink } from "../../mocks/telemetry";
import {
	config,
	MockProgressReporter,
	MockUserInteraction,
} from "../../mocks/testHelpers";

export const DEPLOYMENT_PROMPT = "Create a support bundle?";
export const LOCAL_PROMPT = "Create a local-only support bundle?";
/** The entry the stand-in `coder support bundle` writes. */
export const CLI_ENTRY = "deployment/buildinfo.json";
/** Local diagnostics every bundle collects from the harness's log dirs. */
export const LOCAL_ENTRIES = [
	"vscode-logs/proxy/coder-ssh-1.log",
	"vscode-logs/settings.json",
];

/**
 * Real log dirs and output path under a temp dir, a save dialog that picks
 * that path, and a stand-in `coder support bundle` that writes a real zip.
 * The calling file must `vi.mock("@/cli/cliExec")` with a `supportBundle` mock.
 */
export async function setupSupportBundle(
	settings: Record<string, unknown> = {},
) {
	vi.clearAllMocks();
	config({ "coder.telemetry.level": "local", ...settings });
	const progress = new MockProgressReporter();
	const interaction = new MockUserInteraction();
	interaction.setResponse(DEPLOYMENT_PROMPT, "Continue");
	interaction.setResponse(LOCAL_PROMPT, "Continue");
	const sink = new TestSink();

	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "support-bundle-"));
	onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
	const proxyLogDir = path.join(dir, "proxy");
	await fs.mkdir(proxyLogDir);
	await fs.writeFile(path.join(proxyLogDir, "coder-ssh-1.log"), "proxy log");
	const outputPath = path.join(dir, "bundle.zip");
	vi.mocked(vscode.window.showSaveDialog).mockResolvedValue(
		vscode.Uri.file(outputPath),
	);
	vi.mocked(cliExec.supportBundle).mockImplementation(
		(_env, _workspace, options) =>
			fs.writeFile(options.outputPath, zipSync({ [CLI_ENTRY]: strToU8("{}") })),
	);

	const messages = () => interaction.getMessageCalls();
	return {
		dir,
		outputPath,
		logSources: { proxyLogDir },
		progress,
		interaction,
		telemetryService: createTestTelemetryService(sink),
		/** Sorted entry names of the saved zip. */
		bundleEntries: async () =>
			Object.keys(unzipSync(await fs.readFile(outputPath))).sort(),
		/** Titles of the modal prompts shown, in order. */
		modalPrompts: () =>
			messages()
				.filter((call) => call.options?.modal)
				.map((call) => call.message),
		promptDetail: (title: string) =>
			messages().find((call) => call.message === title)?.options?.detail,
		/** The level and text of the notification offering to reveal the bundle. */
		savedNotice: () => {
			const call = messages().find((c) =>
				c.items.includes("Reveal in File Explorer"),
			);
			return call && { level: call.level, message: call.message };
		},
		progressMessages: () =>
			progress.getProgressReports().map((report) => report.message),
		/** Properties of the single `support_bundle` diagnostic event. */
		bundleEvent: () =>
			sink.expectOne("command.diagnostic.completed").properties,
	};
}
