import * as vscode from "vscode";

import { createWorkspaceIdentifier } from "../api/models";
import { throwIfAborted } from "../error/abort";
import { parseRemoteAuthority } from "../remote/authority";
import {
	type ConnectionSetup,
	resolveReadyAgent,
} from "../remote/connectionSetup";
import { WorkspaceStartCancelledError } from "../remote/workspaceStateMachine";
import { openAgentsWindow } from "../vscode/agentsWindow";
import { watchWorkspaceChanges } from "../workspace/workspaceMonitor";

import {
	chooseFolder,
	recentlyOpened,
	remoteFolderUri,
	workspaceAuthority,
} from "./workspaceFolders";
import {
	requireBaseUrl,
	type WorkspacePicker,
	type WorkspaceSelection,
} from "./workspacePicker";

import type { CoderApi } from "../api/coderApi";
import type { ServiceContainer } from "../container";
import type { SessionState } from "../deployment/sessionStore";
import type {
	WorkspaceOpenTelemetry,
	WorkspaceOpenTrace,
} from "../instrumentation/workspaceOpen";

/** The collaborators that pick, trace and connect a workspace. */
export interface AgentsWindowOpeners {
	readonly picker: Pick<WorkspacePicker, "selectForOpen">;
	readonly telemetry: WorkspaceOpenTelemetry;
	readonly connectionSetup: ConnectionSetup;
}

interface ConnectionTarget {
	readonly baseUrl: string;
	readonly remoteAuthority: string;
	readonly workspace: WorkspaceSelection["workspace"];
}

/** Picks a workspace, prepares its SSH connection, and opens it in the Agents window. */
export function openInAgentsWindow(
	services: ServiceContainer,
	client: CoderApi,
	session: SessionState,
	openers: AgentsWindowOpeners,
): Promise<boolean> {
	return openers.telemetry.traceOpen(
		"agents_window",
		undefined,
		async (trace) => {
			const abort = new AbortController();
			const subscription = session.onDidChange(() => abort.abort());
			try {
				return await prepareAndOpen(
					services,
					client,
					openers,
					trace,
					abort.signal,
				);
			} catch (error) {
				if (abort.signal.aborted) {
					trace.abort("session_changed");
					void vscode.window.showInformationMessage(
						"The Coder session changed. Select the workspace again to open it in the Agents window.",
					);
					return false;
				}
				if (error instanceof WorkspaceStartCancelledError) {
					trace.abort("start_prompt");
					return false;
				}
				throw error;
			} finally {
				subscription.dispose();
			}
		},
	);
}

async function prepareAndOpen(
	services: ServiceContainer,
	client: CoderApi,
	{ picker, connectionSetup }: AgentsWindowOpeners,
	trace: WorkspaceOpenTrace,
	signal: AbortSignal,
): Promise<boolean> {
	const baseUrl = requireBaseUrl(client);
	const selection = await picker.selectForOpen(trace, {}, signal);
	if (!selection) return false;

	const remoteAuthority = workspaceAuthority(baseUrl, selection);
	const ready = await prepareConnection(
		services,
		client,
		connectionSetup,
		{ baseUrl, remoteAuthority, workspace: selection.workspace },
		trace,
		signal,
	);

	const { folders } = await recentlyOpened(services.getLogger());
	throwIfAborted(signal);
	const folder = await chooseFolder(remoteAuthority, ready.agent, {}, folders);
	throwIfAborted(signal);
	if (folder.status === "cancelled") {
		trace.abort("recent_folder_picker", ready);
		return false;
	}
	if (!folder.folderPath) {
		void vscode.window.showWarningMessage(
			`The Agents window needs a folder. Open a folder on ${createWorkspaceIdentifier(ready.workspace)} in the editor first, or set a directory in the template.`,
		);
		trace.abort("no_folder", ready);
		return false;
	}

	await openAgentsWindow(remoteFolderUri(remoteAuthority, folder.folderPath));
	trace.handoff("folder");
	return true;
}

/**
 * Start the workspace if needed and write the SSH config. The Agents window
 * has no Remote SSH and runs plain `ssh`, so the config goes to `~/.ssh/config`.
 */
async function prepareConnection(
	services: ServiceContainer,
	client: CoderApi,
	connectionSetup: ConnectionSetup,
	{ baseUrl, remoteAuthority, workspace }: ConnectionTarget,
	trace: WorkspaceOpenTrace,
	signal: AbortSignal,
): Promise<WorkspaceSelection> {
	const parts = parseRemoteAuthority(remoteAuthority);
	if (!parts) {
		throw new Error(`Not a Coder remote authority: ${remoteAuthority}`);
	}
	const connection = await connectionSetup.prepareConnection(
		client,
		baseUrl,
		parts,
		trace,
		signal,
	);
	// The client is rebound on sign-in. Never pair its next token with this URL.
	throwIfAborted(signal);
	await services
		.getCliManager()
		.configure(baseUrl, client.getSessionToken() ?? "");

	throwIfAborted(signal);
	const monitor = await watchWorkspaceChanges(
		workspace,
		client,
		services.getLogger(),
	);
	const ready = await connectionSetup
		.waitForWorkspaceReady(
			connection,
			workspace,
			monitor.onChange.event,
			"none",
		)
		.finally(() => monitor.dispose());
	const agent = resolveReadyAgent(ready);

	await connectionSetup.writeSshConfig({
		...connection,
		logDir: services.getPathResolver().getProxyLogPath(),
		configFile: undefined,
		sshPath: undefined,
	});
	return { workspace: ready.workspace, agent };
}
