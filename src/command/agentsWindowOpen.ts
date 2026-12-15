import * as vscode from "vscode";

import { createWorkspaceIdentifier } from "../api/models";
import { throwIfAborted } from "../error/abort";
import { prepareAgentsWindowConnection } from "../remote/agentsWindowConnection";
import { WorkspaceStartCancelledError } from "../remote/workspaceStateMachine";
import { openAgentsWindow } from "../vscode/agentsWindow";

import {
	chooseFolder,
	recentlyOpened,
	remoteFolderUri,
	workspaceAuthority,
} from "./workspaceFolders";
import { requireBaseUrl, type WorkspacePicker } from "./workspacePicker";

import type { CoderApi } from "../api/coderApi";
import type { ServiceContainer } from "../container";
import type { SessionState } from "../deployment/sessionStore";
import type {
	AgentsWindowOpenTrace,
	WorkspaceOpenTelemetry,
} from "../instrumentation/workspaceOpen";
import type { ConnectionSetup } from "../remote/connectionSetup";

export class AgentsWindowOpen {
	public constructor(
		private readonly services: ServiceContainer,
		private readonly client: CoderApi,
		private readonly picker: Pick<WorkspacePicker, "selectForOpen">,
		private readonly telemetry: WorkspaceOpenTelemetry,
		private readonly session: SessionState,
		private readonly connectionSetup: ConnectionSetup,
	) {}

	public open(): Promise<boolean> {
		return this.telemetry.traceAgentsWindow(async (trace) => {
			if (this.session.current.kind !== "signedIn") {
				throw new Error("You are not logged in");
			}
			const abort = new AbortController();
			const subscription = this.session.onDidChange(() => abort.abort());
			try {
				return await this.prepareAndOpen(trace, abort.signal);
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
		});
	}

	private async prepareAndOpen(
		trace: AgentsWindowOpenTrace,
		signal: AbortSignal,
	): Promise<boolean> {
		const baseUrl = requireBaseUrl(this.client);
		const selection = await this.picker.selectForOpen(trace, {}, signal);
		throwIfAborted(signal);
		if (!selection) return false;

		const remoteAuthority = workspaceAuthority(baseUrl, selection);
		const ready = await prepareAgentsWindowConnection({
			client: this.client,
			baseUrl,
			workspace: selection.workspace,
			remoteAuthority,
			connectionSetup: this.connectionSetup,
			serviceContainer: this.services,
			trace,
			signal,
		});
		throwIfAborted(signal);

		const folders = ready.agent.expanded_directory
			? []
			: (await recentlyOpened(this.services.getLogger())).folders;
		throwIfAborted(signal);
		const folder = await chooseFolder(
			remoteAuthority,
			ready.agent,
			{},
			folders,
		);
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
}
