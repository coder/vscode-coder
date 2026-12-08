import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as semver from "semver";
import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import * as cliExec from "@/cli/cliExec";
import { cliFeatureSet } from "@/featureSet";
import { DiagnosticTelemetry } from "@/instrumentation/diagnostics";
import {
	createLocalSupportBundle,
	createSupportBundle,
	type SupportBundleContext,
	type SupportBundleWorkspace,
} from "@/supportBundle/command";

import { createMockLogger } from "../../mocks/testHelpers";

import {
	CLI_ENTRY,
	DEPLOYMENT_PROMPT,
	LOCAL_ENTRIES,
	LOCAL_PROMPT,
	setupSupportBundle,
} from "./supportBundleHarness";

import type { LocalOnlyReason } from "@/supportBundle/types";

vi.mock("@/cli/cliExec", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/cli/cliExec")>()),
	supportBundle: vi.fn(),
}));

function makeWorkspace(
	overrides: Partial<SupportBundleWorkspace> & { cliVersion?: string } = {},
): SupportBundleWorkspace {
	const { cliVersion = "v2.36.0", ...rest } = overrides;
	return {
		workspaceId: "owner/ws",
		agentName: "dev",
		resolveCliEnv: () =>
			Promise.resolve({
				binary: "/bin/coder",
				configs: vscode.workspace.getConfiguration(),
				auth: {
					store: "extension",
					url: "https://coder.test",
					configDir: "/cfg",
					useKeyring: false,
					refuseRedirects: false,
				},
				featureSet: cliFeatureSet(semver.parse(cliVersion)),
			}),
		...rest,
	};
}

async function setup() {
	const harness = await setupSupportBundle();
	const flush = vi.fn(() => Promise.resolve());
	const diagnostics = new DiagnosticTelemetry(harness.telemetryService);
	const traced = (
		run: (ctx: SupportBundleContext) => Promise<unknown>,
	): Promise<unknown> =>
		diagnostics.trace("support_bundle", (telemetry) =>
			run({
				logSources: harness.logSources,
				flush,
				logger: createMockLogger(),
				telemetry,
			}),
		);
	return {
		...harness,
		flush,
		createDeployment: (workspace = makeWorkspace()) =>
			traced((ctx) => createSupportBundle(workspace, ctx)),
		createLocal: (reason: LocalOnlyReason, error?: unknown) =>
			traced((ctx) => createLocalSupportBundle(ctx, reason, error)),
	};
}

function rejectOnAbort(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((_resolve, reject) => {
		signal?.addEventListener("abort", () =>
			reject(Object.assign(new Error("Aborted"), { name: "AbortError" })),
		);
	});
}

describe("createSupportBundle", () => {
	interface CliVersionCase {
		cliVersion: string;
		collectsRemoteLogs: boolean;
	}
	it.each<CliVersionCase>([
		{ cliVersion: "v2.36.0", collectsRemoteLogs: true },
		{ cliVersion: "v2.35.0", collectsRemoteLogs: false },
	])(
		"adds local diagnostics to the CLI bundle (CLI $cliVersion)",
		async ({ cliVersion, collectsRemoteLogs }) => {
			const {
				createDeployment,
				bundleEntries,
				flush,
				savedNotice,
				outputPath,
			} = await setup();

			await expect(
				createDeployment(makeWorkspace({ cliVersion })),
			).resolves.toBe("deployment");

			await expect(bundleEntries()).resolves.toEqual(
				[CLI_ENTRY, ...LOCAL_ENTRIES].sort(),
			);
			const [, workspaceId, options] =
				vi.mocked(cliExec.supportBundle).mock.lastCall ?? [];
			expect(workspaceId).toBe("owner/ws");
			expect(options?.agentName).toBe("dev");
			expect((options?.workspaceFiles?.length ?? 0) > 0).toBe(
				collectsRemoteLogs,
			);
			expect(flush).toHaveBeenCalledTimes(1);
			expect(savedNotice()).toEqual({
				level: "information",
				message: `Support bundle saved to ${outputPath}`,
			});
		},
	);

	it("writes nothing when the user declines the disclosure", async () => {
		const { interaction, createDeployment, promptDetail, bundleEvent } =
			await setup();
		interaction.setResponse(DEPLOYMENT_PROMPT, undefined);

		await expect(createDeployment()).resolves.toBeUndefined();

		expect(promptDetail(DEPLOYMENT_PROMPT)).toContain(
			"Deployment and workspace diagnostics",
		);
		expect(vscode.window.showSaveDialog).not.toHaveBeenCalled();
		expect(bundleEvent()).toMatchObject({
			abort_stage: "prompt",
			result: "aborted",
		});
	});

	it("replaces a partial CLI bundle with local diagnostics without asking again", async () => {
		const {
			outputPath,
			createDeployment,
			bundleEntries,
			modalPrompts,
			progressMessages,
			savedNotice,
			flush,
			bundleEvent,
		} = await setup();
		vi.mocked(cliExec.supportBundle).mockImplementationOnce(
			async (_env, _workspace, options) => {
				await fs.writeFile(options.outputPath, "partial");
				throw new Error("dial tcp: no such host");
			},
		);

		await expect(createDeployment()).resolves.toBe("local_only");

		await expect(bundleEntries()).resolves.toEqual(LOCAL_ENTRIES);
		expect(modalPrompts()).toEqual([DEPLOYMENT_PROMPT]);
		expect(vscode.window.showSaveDialog).toHaveBeenCalledTimes(1);
		expect(flush).toHaveBeenCalledTimes(1);
		expect(progressMessages()).toContain(
			"Could not collect deployment diagnostics. Saving local VS Code logs only...",
		);
		expect(savedNotice()).toEqual({
			level: "warning",
			message: `Local-only support bundle saved to ${outputPath}. It doesn't include deployment or workspace diagnostics. Could not collect deployment diagnostics: dial tcp: no such host`,
		});
		expect(bundleEvent()).toMatchObject({
			outcome: "local_only",
			local_only_reason: "deployment_error",
			result: "success",
		});
	});

	it("falls back to local diagnostics when the CLI cannot be resolved", async () => {
		const { createDeployment, bundleEntries } = await setup();

		await expect(
			createDeployment(
				makeWorkspace({
					resolveCliEnv: () => Promise.reject(new Error("download failed")),
				}),
			),
		).resolves.toBe("local_only");

		await expect(bundleEntries()).resolves.toEqual(LOCAL_ENTRIES);
		expect(cliExec.supportBundle).not.toHaveBeenCalled();
	});

	it("stops without a fallback when the user cancels", async () => {
		const { progress, outputPath, createDeployment, bundleEvent } =
			await setup();
		progress.setCancellation(true);
		vi.mocked(cliExec.supportBundle).mockImplementationOnce(
			(_env, _workspace, options) => rejectOnAbort(options.signal),
		);

		await expect(createDeployment()).resolves.toBeUndefined();

		await expect(fs.access(outputPath)).rejects.toThrow();
		expect(bundleEvent()).toMatchObject({
			abort_stage: "progress",
			result: "aborted",
		});
	});
});

describe("createLocalSupportBundle", () => {
	it("explains what is missing and saves only local diagnostics", async () => {
		const {
			outputPath,
			createLocal,
			bundleEntries,
			modalPrompts,
			promptDetail,
			savedNotice,
			bundleEvent,
		} = await setup();

		await expect(
			createLocal("workspace_lookup_error", new Error("ENOTFOUND")),
		).resolves.toBe("local_only");

		await expect(bundleEntries()).resolves.toEqual(LOCAL_ENTRIES);
		expect(modalPrompts()).toEqual([LOCAL_PROMPT]);
		expect(promptDetail(LOCAL_PROMPT)).toMatch(
			/^Could not look up the workspace: ENOTFOUND\n/,
		);
		expect(vscode.window.showSaveDialog).toHaveBeenCalledWith(
			expect.objectContaining({
				title: "Save Local-Only Support Bundle",
				defaultUri: expect.objectContaining({
					fsPath: expect.stringMatching(/coder-support-local-\d+\.zip$/),
				}),
			}),
		);
		expect(savedNotice()).toEqual({
			level: "warning",
			message: `Local-only support bundle saved to ${outputPath}. It doesn't include deployment or workspace diagnostics. Could not look up the workspace: ENOTFOUND`,
		});
		expect(cliExec.supportBundle).not.toHaveBeenCalled();
		expect(bundleEvent()).toMatchObject({
			outcome: "local_only",
			local_only_reason: "workspace_lookup_error",
			result: "success",
		});
	});

	it("reports the error when the bundle cannot be written", async () => {
		const { dir, interaction, createLocal, savedNotice, bundleEvent } =
			await setup();
		vi.mocked(vscode.window.showSaveDialog).mockResolvedValue(
			vscode.Uri.file(path.join(dir, "missing", "bundle.zip")),
		);

		await expect(createLocal("signed_out")).resolves.toBeUndefined();

		expect(interaction.getMessageCalls()).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: expect.stringMatching(/^Support bundle failed: .*ENOENT/),
			}),
		);
		expect(savedNotice()).toBeUndefined();
		expect(bundleEvent()).toMatchObject({ result: "error" });
	});
});
