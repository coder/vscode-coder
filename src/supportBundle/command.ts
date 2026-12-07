import { zip } from "fflate";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";

import * as cliExec from "../cli/cliExec";
import { writeAtomically } from "../common/fs";
import { escapeNotificationLinks } from "../common/strings";
import { isAbortError, raceWithAbort, throwIfAborted } from "../error/abort";
import { toError } from "../error/normalize";
import { withCancellableProgress, type ProgressContext } from "../ui/progress";

import { appendVsCodeLogs } from "./appendVsCodeLogs";
import { collectVsCodeDiagnostics, type LogSources } from "./logFiles";
import {
	getRemoteServerDataPath,
	toRemoteLogGlobs,
} from "./remoteServerDataPath";

import type { CliFeatureSet } from "../featureSet";
import type { DiagnosticTrace } from "../instrumentation/diagnostics";
import type { Logger } from "../logging/logger";

const zipAsync = promisify(zip);

/** `deployment` bundles come from `coder support bundle`; `local_only` bundles hold only local VS Code diagnostics. */
export type SupportBundleKind = "deployment" | "local_only";

/** Why a bundle holds only local VS Code diagnostics. */
export type LocalOnlyReason =
	| "signed_out"
	| "workspace_lookup_error"
	| "deployment_error";

/** A workspace to run `coder support bundle` against. */
export interface SupportBundleWorkspace {
	readonly workspaceId: string;
	readonly agentName?: string;
	readonly remoteAuthority?: string;
	readonly resolveCliEnv: () => Promise<
		cliExec.CliEnv & { featureSet: CliFeatureSet }
	>;
}

export interface SupportBundleContext {
	readonly logSources: LogSources;
	/** Writes buffered logs and telemetry to disk so the bundle includes them. */
	readonly flush: () => Promise<void>;
	readonly logger: Logger;
	readonly telemetry: Pick<
		DiagnosticTrace,
		"abort" | "error" | "succeedSupportBundle"
	>;
}

/** A context whose logs and telemetry are being flushed for one bundle. */
type BundleJob = SupportBundleContext & { readonly flushed: Promise<void> };

/** What was written: a deployment bundle, or a local-only one and why. */
type WrittenBundle =
	| { readonly kind: "deployment" }
	| {
			readonly kind: "local_only";
			readonly reason: LocalOnlyReason;
			readonly error?: unknown;
	  };

const REVEAL_ACTION = "Reveal in File Explorer";

const LOCAL_ITEMS = [
	"Coder extension and connection logs from recent VS Code windows",
	"VS Code window logs, including remote connection events",
	"Remote SSH extension logs",
	"Locally recorded telemetry",
	"Coder extension settings",
] as const;

/**
 * Bundle deployment diagnostics for `workspace` with `coder support bundle`.
 * If that fails, save a local-only bundle to the same path instead.
 */
export async function createSupportBundle(
	workspace: SupportBundleWorkspace,
	ctx: SupportBundleContext,
): Promise<SupportBundleKind | undefined> {
	const uri = await askToSave(ctx, {
		title: "Create a support bundle?",
		intro: "A support bundle may contain sensitive information. It collects:",
		items: ["Deployment and workspace diagnostics", ...LOCAL_ITEMS],
		fileName: "coder-support",
		saveTitle: "Save Support Bundle",
	});
	if (!uri) {
		return undefined;
	}

	return saveBundle(
		uri,
		`Creating support bundle for ${workspace.workspaceId}`,
		ctx,
		(job, task) => writeBundleWithFallback(uri.fsPath, workspace, job, task),
	);
}

/**
 * Bundle only local VS Code diagnostics. `reason`, and `error` when given,
 * tell the user why deployment and workspace diagnostics are missing.
 */
export async function createLocalSupportBundle(
	ctx: SupportBundleContext,
	reason: LocalOnlyReason,
	error?: unknown,
): Promise<SupportBundleKind | undefined> {
	const uri = await askToSave(ctx, {
		title: "Create a local-only support bundle?",
		intro: `${describeReason(reason, error)}\n\nThe bundle won't include deployment and workspace diagnostics. It collects:`,
		items: LOCAL_ITEMS,
		fileName: "coder-support-local",
		saveTitle: "Save Local-Only Support Bundle",
	});
	if (!uri) {
		return undefined;
	}

	return saveBundle(
		uri,
		"Creating local-only support bundle",
		ctx,
		async (job, task) => {
			task.progress.report({ message: "Collecting VS Code logs..." });
			await writeLocalBundle(uri.fsPath, job, task);
			return { kind: "local_only", reason, error };
		},
	);
}

/**
 * Run `write` under a cancellable progress notification, then report the
 * outcome. Logs and telemetry are flushed once, before `write` reads them.
 */
async function saveBundle(
	uri: vscode.Uri,
	title: string,
	ctx: SupportBundleContext,
	write: (job: BundleJob, task: ProgressContext) => Promise<WrittenBundle>,
): Promise<SupportBundleKind | undefined> {
	const { logger, telemetry } = ctx;
	const job: BundleJob = {
		...ctx,
		// Flush once per bundle: a second retained log flush would duplicate `[buffered]` entries.
		flushed: ctx.flush().catch((error: unknown) => {
			logger.warn(
				"Could not flush logs and telemetry for the support bundle",
				error,
			);
		}),
	};
	const result = await withCancellableProgress((task) => write(job, task), {
		location: vscode.ProgressLocation.Notification,
		title,
		cancellable: true,
	});
	if (!result.ok) {
		if (result.cancelled) {
			telemetry.abort("progress");
			return undefined;
		}
		logger.error("Support bundle failed", result.error);
		telemetry.error();
		vscode.window.showErrorMessage(
			escapeNotificationLinks(
				`Support bundle failed: ${toError(result.error).message}`,
			),
		);
		return undefined;
	}

	const bundle = result.value;
	if (bundle.kind === "deployment") {
		telemetry.succeedSupportBundle("deployment");
	} else {
		telemetry.succeedSupportBundle("local_only", bundle.reason);
	}
	void offerToReveal(uri, bundle, logger);
	return bundle.kind;
}

/**
 * Write a deployment bundle, or a local-only one if collecting deployment
 * diagnostics fails. The user already agreed to everything a local-only
 * bundle collects, so this doesn't prompt again.
 */
async function writeBundleWithFallback(
	outputPath: string,
	workspace: SupportBundleWorkspace,
	job: BundleJob,
	task: ProgressContext,
): Promise<WrittenBundle> {
	try {
		await writeDeploymentBundle(outputPath, workspace, job, task);
		return { kind: "deployment" };
	} catch (error) {
		if (isAbortError(error)) {
			throw error;
		}
		job.logger.error("Could not collect deployment diagnostics", error);
		task.progress.report({
			message:
				"Could not collect deployment diagnostics. Saving local VS Code logs only...",
		});
		await writeLocalBundle(outputPath, job, task);
		return { kind: "local_only", reason: "deployment_error", error };
	}
}

async function writeDeploymentBundle(
	outputPath: string,
	workspace: SupportBundleWorkspace,
	{ flushed, logSources, logger }: BundleJob,
	{ progress, signal }: ProgressContext,
): Promise<void> {
	progress.report({ message: "Resolving CLI..." });
	// Independent of the CLI and never rejects, so resolve the globs
	// concurrently and discard them when the CLI lacks support.
	const remoteLogGlobs = getRemoteServerDataPath({
		appRoot: vscode.env.appRoot,
		remoteAuthority: workspace.remoteAuthority,
		logger,
	}).then(toRemoteLogGlobs);
	// The resolution APIs take no signal, so race to keep cancel honest.
	const env = await raceWithAbort(workspace.resolveCliEnv(), signal);
	const workspaceFiles = env.featureSet.supportBundleWorkspaceFiles
		? await raceWithAbort(remoteLogGlobs, signal)
		: [];

	progress.report({ message: "Collecting diagnostics..." });
	await cliExec.supportBundle(env, workspace.workspaceId, {
		outputPath,
		agentName: workspace.agentName,
		workspaceFiles,
		signal,
	});

	progress.report({ message: "Adding VS Code logs..." });
	await flushed;
	await appendVsCodeLogs(outputPath, logSources, logger);
}

async function writeLocalBundle(
	outputPath: string,
	{ flushed, logSources, logger }: BundleJob,
	{ signal }: ProgressContext,
): Promise<void> {
	await raceWithAbort(flushed, signal);
	const files = await collectVsCodeDiagnostics(logSources, logger);
	throwIfAborted(signal);
	if (files.size === 0) {
		throw new Error("No local VS Code logs or diagnostics were found.");
	}
	const archive = await zipAsync(Object.fromEntries(files));
	throwIfAborted(signal);
	await writeAtomically(outputPath, (tempPath) =>
		fs.writeFile(tempPath, archive, { mode: 0o600 }),
	);
}

function describeReason(reason: LocalOnlyReason, error?: unknown): string {
	const detail = error === undefined ? "." : `: ${toError(error).message}`;
	switch (reason) {
		case "signed_out":
			return "You are not signed in to a Coder deployment.";
		case "workspace_lookup_error":
			return `Could not look up the workspace${detail}`;
		case "deployment_error":
			return `Could not collect deployment diagnostics${detail}`;
	}
}

/** Local-only bundles get a warning so users know deployment diagnostics are missing. */
async function offerToReveal(
	uri: vscode.Uri,
	bundle: WrittenBundle,
	logger: Logger,
): Promise<void> {
	try {
		const action =
			bundle.kind === "deployment"
				? await vscode.window.showInformationMessage(
						`Support bundle saved to ${uri.fsPath}`,
						REVEAL_ACTION,
					)
				: await vscode.window.showWarningMessage(
						escapeNotificationLinks(
							`Local-only support bundle saved to ${uri.fsPath}. It doesn't include deployment or workspace diagnostics. ${describeReason(bundle.reason, bundle.error)}`,
						),
						REVEAL_ACTION,
					);
		if (action === REVEAL_ACTION) {
			await vscode.commands.executeCommand("revealFileInOS", uri);
		}
	} catch (error) {
		logger.warn("Could not reveal the support bundle", error);
	}
}

/**
 * Disclose what the bundle collects in a modal, then ask where to save it.
 * The CLI's own prompt is suppressed, so this is the only consent step.
 */
async function askToSave(
	{ telemetry }: SupportBundleContext,
	prompt: {
		readonly title: string;
		readonly intro: string;
		readonly items: readonly string[];
		readonly fileName: string;
		readonly saveTitle: string;
	},
): Promise<vscode.Uri | undefined> {
	const detail = [
		prompt.intro,
		"",
		...prompt.items.map((item) => `\u2022 ${item}`),
		"",
		"Review the bundle before sharing it.",
	].join("\n");
	const choice = await vscode.window.showInformationMessage(
		prompt.title,
		{ modal: true, detail },
		"Continue",
	);
	if (choice !== "Continue") {
		telemetry.abort("prompt");
		return undefined;
	}

	const uri = await vscode.window.showSaveDialog({
		defaultUri: vscode.Uri.file(
			path.join(
				os.homedir(),
				`${prompt.fileName}-${Math.floor(Date.now() / 1000)}.zip`,
			),
		),
		filters: { "Zip files": ["zip"] },
		title: prompt.saveTitle,
	});
	if (!uri) {
		telemetry.abort("save_dialog");
	}
	return uri;
}
