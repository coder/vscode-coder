import * as vscode from "vscode";

import { toRemoteAuthority } from "../remote/authority";
import { getRemoteSshExtension } from "../remote/sshExtension";
import { vscodeProposed } from "../vscode/proposed";
import {
	AgentTreeItem,
	type OpenableTreeItem,
	WorkspaceTreeItem,
} from "../workspace/workspacesProvider";

import {
	chooseFolder,
	type FolderOptions,
	recentlyOpened,
	remoteFolderUri,
	reusableAuthority,
	workspaceAuthority,
} from "./workspaceFolders";
import {
	requireBaseUrl,
	type WorkspaceLookup,
	type WorkspacePicker,
	type WorkspaceSelection,
} from "./workspacePicker";

import type {
	Workspace,
	WorkspaceAgent,
} from "coder/site/src/api/typesGenerated";

import type { CoderApi } from "../api/coderApi";
import type { ServiceContainer } from "../container";
import type {
	DevContainerMode,
	WorkspaceOpenSource,
	WorkspaceOpenTelemetry,
	WorkspaceOpenTrace,
} from "../instrumentation/workspaceOpen";
import type { Logger } from "../logging/logger";
import type { MementoManager } from "../storage/mementoManager";
import type { ContextManager } from "../vscode/contextManager";
import type {
	DuplicateWorkspaceIpc,
	PongMessage,
} from "../workspace/duplicateWorkspaceIpc";

interface OpenOptions extends WorkspaceLookup, FolderOptions {
	source?: WorkspaceOpenSource;
}

export class EditorWorkspaceOpen {
	private readonly context: ContextManager;
	private readonly logger: Logger;
	private readonly mementoManager: MementoManager;
	private readonly duplicateWorkspaceIpc: DuplicateWorkspaceIpc;

	public constructor(
		services: ServiceContainer,
		private readonly client: CoderApi,
		private readonly picker: Pick<
			WorkspacePicker,
			"selectForOpen" | "selectAgent"
		>,
		private readonly telemetry: WorkspaceOpenTelemetry,
	) {
		this.context = services.getContextManager();
		this.logger = services.getLogger();
		this.mementoManager = services.getMementoManager();
		this.duplicateWorkspaceIpc = services.getDuplicateWorkspaceIpc();
	}

	/**
	 * Open a workspace or agent that is showing in the sidebar.
	 *
	 * This builds the host name and passes it to the VS Code Remote SSH
	 * extension.
	 * Throw if not logged into a deployment.
	 */
	public async openFromSidebar(item: OpenableTreeItem): Promise<void> {
		if (item instanceof AgentTreeItem) {
			await this.openWorkspaceFromSidebar(item.workspace, item.agent);
		} else if (item instanceof WorkspaceTreeItem) {
			await this.openWorkspaceFromSidebar(item.workspace);
		} else if (item) {
			throw new TypeError("Unable to open unknown sidebar item");
		} else {
			// If there is no tree item, then the user manually ran this command.
			// Default to the regular open instead.
			await this.open({ source: "sidebar_fallback" });
		}
	}

	/**
	 * Open a workspace, or one of its agents, that the sidebar lists.
	 *
	 * Throws if not logged into a deployment.
	 */
	public async openWorkspaceFromSidebar(
		workspace: Workspace,
		agent?: WorkspaceAgent,
	): Promise<void> {
		const baseUrl = requireBaseUrl(this.client);
		await this.telemetry.traceOpen(
			agent ? "sidebar_agent" : "sidebar_workspace",
			{ workspace, agent },
			async (telemetry) => {
				const selection = agent
					? { workspace, agent }
					: await this.picker.selectAgent(workspace, undefined, telemetry);
				if (!selection) return false;
				return this.openWorkspace(
					baseUrl,
					selection,
					{ openRecent: true },
					telemetry,
				);
			},
		);
	}

	/**
	 * Open a workspace belonging to the currently logged-in deployment.
	 *
	 * If no workspace is provided, ask the user for one.  If no agent is
	 * provided, use the first or ask the user if there are multiple.
	 *
	 * Throw if not logged into a deployment or if a matching workspace or agent
	 * cannot be found.
	 */
	public async open(options: OpenOptions = {}): Promise<boolean> {
		return this.telemetry.traceOpen(
			options.source ?? "command",
			undefined,
			(telemetry) => this.runOpen(options, telemetry),
		);
	}

	private async runOpen(
		options: OpenOptions,
		telemetry: WorkspaceOpenTrace,
	): Promise<boolean> {
		const baseUrl = requireBaseUrl(this.client);
		const selection = await this.picker.selectForOpen(telemetry, options);
		if (!selection) return false;
		return this.openWorkspace(baseUrl, selection, options, telemetry);
	}

	/**
	 * Open a devcontainer from a workspace belonging to the currently logged-in deployment.
	 *
	 * Throw if not logged into a deployment.
	 */
	public async openDevContainer(
		workspaceOwner: string,
		workspaceName: string,
		workspaceAgent: string,
		devContainerName: string,
		devContainerFolder: string,
		localWorkspaceFolder = "",
		localConfigFile = "",
	): Promise<void> {
		const mode: DevContainerMode = localWorkspaceFolder
			? "dev_container"
			: "attached_container";
		await this.telemetry.traceDevContainer(mode, () =>
			this.runOpenDevContainer(
				workspaceOwner,
				workspaceName,
				workspaceAgent,
				devContainerName,
				devContainerFolder,
				localWorkspaceFolder,
				localConfigFile,
			),
		);
	}

	private async runOpenDevContainer(
		workspaceOwner: string,
		workspaceName: string,
		workspaceAgent: string,
		devContainerName: string,
		devContainerFolder: string,
		localWorkspaceFolder: string,
		localConfigFile: string,
	): Promise<void> {
		this.requireRemoteSsh("devcontainer");
		const baseUrl = requireBaseUrl(this.client);

		const remoteAuthority = toRemoteAuthority(
			baseUrl,
			workspaceOwner,
			workspaceName,
			workspaceAgent,
		);

		const hostPath = localWorkspaceFolder || undefined;
		const configFile =
			hostPath && localConfigFile
				? {
						path: localConfigFile,
						scheme: "vscode-fileHost",
					}
				: undefined;
		const devContainer = Buffer.from(
			JSON.stringify({
				containerName: devContainerName,
				hostPath,
				configFile,
				localDocker: false,
			}),
			"utf-8",
		).toString("hex");

		const type = localWorkspaceFolder ? "dev-container" : "attached-container";
		const target = `${type}+${devContainer}@${remoteAuthority}`;

		const { entries } = await recentlyOpened(this.logger);
		const authority = reusableAuthority(entries, target);

		this.logger.info("Opening devcontainer", { remoteAuthority: authority });

		// Only set the memento when opening a new folder
		await this.mementoManager.setStartupMode("start");
		await this.openRemoteFolder(remoteFolderUri(authority, devContainerFolder));
	}

	/** Open a folder or a bare remote window through the editor's SSH extension. */
	private async openWorkspace(
		baseUrl: string,
		selection: WorkspaceSelection,
		options: FolderOptions,
		telemetry: WorkspaceOpenTrace,
	): Promise<boolean> {
		this.requireRemoteSsh("workspace");
		const { workspace, agent } = selection;
		const authority = workspaceAuthority(baseUrl, selection);
		const { folders, entries } = await recentlyOpened(this.logger);
		const folder = await chooseFolder(authority, agent, options, folders);
		if (folder.status === "cancelled") {
			telemetry.abort("recent_folder_picker", selection);
			return false;
		}
		const { folderPath } = folder;
		const remoteAuthority = reusableAuthority(entries, authority);

		// Only set the memento when opening a new folder/window
		await this.mementoManager.setStartupMode("start");

		this.logger.info("Opening remote workspace", {
			remoteAuthority,
			workspace: `${workspace.owner_name}/${workspace.name}`,
			agent: agent.name,
			handoff: folderPath ? "folder" : "empty_window",
		});

		if (folderPath) {
			await this.openRemoteFolder(remoteFolderUri(remoteAuthority, folderPath));
			telemetry.handoff("folder");
			return true;
		}

		const otherWindow = this.duplicateWorkspaceIpc.sendPing(remoteAuthority);
		// This opens the workspace without an active folder opened.
		await vscode.commands.executeCommand("vscode.newWindow", {
			remoteAuthority,
			reuseWindow: canReuseWindow(),
		});
		void otherWindow.then((pong) =>
			this.notifyIfOpenElsewhere(pong, remoteAuthority),
		);
		telemetry.handoff("empty_window");
		return true;
	}

	private requireRemoteSsh(target: "workspace" | "devcontainer"): void {
		if (getRemoteSshExtension()) return;
		if (
			target === "workspace" &&
			this.context.get("coder.agentsWindowSupported") &&
			this.context.get("coder.authenticated")
		) {
			throw new Error(
				'Run "Coder: Open Workspace in Agents Window" from the Command Palette. To open the workspace in the editor, install or enable Remote SSH.',
			);
		}
		throw new Error(
			"Install or enable a Remote SSH extension in the editor to open a Coder workspace.",
		);
	}

	private async openRemoteFolder(folder: vscode.Uri): Promise<void> {
		const reuseWindow = canReuseWindow();
		const otherWindow = this.duplicateWorkspaceIpc.sendPing(folder.authority);
		await vscode.commands.executeCommand(
			"vscode.openFolder",
			folder,
			!reuseWindow,
		);
		// Safe after the open: on an exact match VS Code focuses the other window
		// instead of reloading this one, so this window is still here to close.
		void otherWindow.then((pong) =>
			reuseWindow
				? this.closeIfOpenElsewhere(pong, folder)
				: this.notifyIfOpenElsewhere(pong, folder.authority),
		);
	}

	private async closeIfOpenElsewhere(
		pong: PongMessage | undefined,
		folder: vscode.Uri,
	): Promise<void> {
		const otherWindowHasFolder = pong?.workspaceUri === folder.toString();
		const hasUnsavedChanges = vscode.workspace.textDocuments.some(
			(doc) => doc.isDirty,
		);
		if (!otherWindowHasFolder || hasUnsavedChanges) {
			this.notifyIfOpenElsewhere(pong, folder.authority);
			return;
		}
		const closeAction = "Close Window";
		const choice = await vscodeProposed.window.showInformationMessage(
			"This folder is already open in another window.",
			{
				useCustom: true,
				modal: true,
				detail: "You can close this window and keep working in the other one.",
			},
			closeAction,
		);
		if (choice === closeAction) {
			this.logger.info("Folder is open in another window, closing this one");
			await vscode.commands.executeCommand("workbench.action.closeWindow");
		}
	}

	private notifyIfOpenElsewhere(
		pong: PongMessage | undefined,
		remoteAuthority: string,
	): void {
		if (pong) {
			this.showMultiWindowNotification(pong, remoteAuthority);
		}
	}

	// VS Code may dismiss a non-modal info message without resolving the
	// thenable, so this must not be awaited from the open path.
	private showMultiWindowNotification(
		pong: PongMessage,
		remoteAuthority: string,
	): void {
		const duplicateAction = "Duplicate Window";
		const openEmptyAction = "Open Without Folder";
		vscode.window
			.showInformationMessage(
				"This workspace is already open in another window.",
				duplicateAction,
				openEmptyAction,
			)
			.then(async (choice) => {
				if (choice === duplicateAction) {
					await this.duplicateWorkspaceIpc.sendDuplicate(pong.sessionId);
				} else if (choice === openEmptyAction) {
					await vscode.commands.executeCommand("vscode.newWindow", {
						remoteAuthority,
						reuseWindow: canReuseWindow(),
					});
				}
			})
			.then(undefined, (err: unknown) => {
				this.logger.error(
					`Multi-window notification failed for ${remoteAuthority}`,
					err,
				);
			});
	}
}

function canReuseWindow(): boolean {
	return !vscode.workspace.workspaceFolders?.length;
}
