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
	AgentsWindowOpenTrace,
	WorkspaceOpenTelemetry,
} from "../instrumentation/workspaceOpen";

interface ConnectionTarget {
	readonly baseUrl: string;
	readonly remoteAuthority: string;
	readonly workspace: WorkspaceSelection["workspace"];
}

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
		const ready = await this.prepareConnection(
			{ baseUrl, remoteAuthority, workspace: selection.workspace },
			trace,
			signal,
		);

		const { folders } = await recentlyOpened(this.services.getLogger());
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

	/**
	 * Start the workspace if needed and write the SSH config. The Agents window
	 * has no Remote SSH and runs plain `ssh`, so the config goes to `~/.ssh/config`.
	 */
	private async prepareConnection(
		{ baseUrl, remoteAuthority, workspace }: ConnectionTarget,
		trace: AgentsWindowOpenTrace,
		signal: AbortSignal,
	): Promise<WorkspaceSelection> {
		const parts = parseRemoteAuthority(remoteAuthority);
		if (!parts) {
			throw new Error(`Not a Coder remote authority: ${remoteAuthority}`);
		}
		const connection = await this.connectionSetup.prepareConnection(
			this.client,
			baseUrl,
			parts,
			trace,
			signal,
		);
		await trace.phase("cli_configure", () => {
			// The client is rebound on sign-in. Never pair its next token with this URL.
			throwIfAborted(signal);
			return this.services
				.getCliManager()
				.configure(baseUrl, this.client.getSessionToken() ?? "");
		});

		throwIfAborted(signal);
		const monitor = await trace.phase("workspace_monitor_setup", () =>
			watchWorkspaceChanges(workspace, this.client, this.services.getLogger()),
		);
		const ready = await trace
			.phase("workspace_ready", () =>
				this.connectionSetup.waitForWorkspaceReady(
					connection,
					workspace,
					monitor.onChange.event,
					"none",
				),
			)
			.finally(() => monitor.dispose());
		throwIfAborted(signal);
		const agent = resolveReadyAgent(ready);

		await trace.phase("ssh_config_write", () =>
			this.connectionSetup.writeSshConfig({
				...connection,
				logDir: this.services.getPathResolver().getProxyLogPath(),
				configFile: undefined,
				sshPath: undefined,
			}),
		);
		throwIfAborted(signal);
		return { workspace: ready.workspace, agent };
	}
}
