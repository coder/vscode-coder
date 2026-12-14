import * as vscode from "vscode";

import {
	buildCommandHandlers,
	WorkspacesApi,
	type AgentDiagnosticParams,
	type OpenAppStatusParams,
	type OpenWorkspaceParams,
} from "@repo/shared";

import { findAgent } from "../../api/models";
import {
	dispatchWebviewMessage,
	notifyWebview,
	type WebviewHandlers,
} from "../dispatch";
import { getWebviewHtml } from "../html";

import type {
	Workspace,
	WorkspaceAgent,
} from "coder/site/src/api/typesGenerated";

import type { EditorWorkspaceOpen } from "../../command/editorWorkspaceOpen";
import type { Commands } from "../../commands";
import type { Logger } from "../../logging/logger";

import type { WorkspaceActionRunner } from "./workspaceActionRunner";
import type { WorkspaceStore } from "./workspaceStore";

/** Methods whose failures warrant a dialog; others are logged only. */
const USER_ACTION_METHODS: ReadonlySet<string> = new Set([
	WorkspacesApi.openWorkspace.method,
	WorkspacesApi.openAppStatus.method,
	WorkspacesApi.viewInDashboard.method,
	WorkspacesApi.runAgentDiagnostic.method,
	WorkspacesApi.runWorkspaceAction.method,
]);

type PanelCommands = Pick<
	Commands,
	| "login"
	| "openAppStatus"
	| "openWorkspaceInDashboard"
	| "pingWorkspace"
	| "speedTest"
	| "supportBundle"
>;

function requireAgent(workspace: Workspace, agentId: string): WorkspaceAgent {
	const agent = findAgent(workspace, agentId);
	if (!agent) {
		throw new Error("Agent is no longer available");
	}
	return agent;
}

/**
 * Renders the workspaces of the current deployment in a webview. All state
 * lives in the store: every change is pushed whole, and a webview that just
 * loaded asks for it with `ready`.
 */
export class WorkspacesPanelProvider
	implements vscode.WebviewViewProvider, vscode.Disposable
{
	public static readonly viewType = "coder.workspacesPanel";

	private readonly handlers: WebviewHandlers = {
		requests: {},
		commands: buildCommandHandlers(WorkspacesApi, {
			ready: () => {
				// A webview that just loaded has nothing expanded.
				void this.store.watchAgents([]);
				this.pushState();
			},
			refresh: () => this.refresh(),
			login: () => this.commands.login(),
			setFilter: (p) => this.store.setFilter(p.filter),
			watchAgents: (p) => this.store.watchAgents(p.agentIds),
			openWorkspace: (p) => this.openWorkspace(p),
			openAppStatus: (p) => this.openAppStatus(p),
			viewInDashboard: (p) =>
				this.commands.openWorkspaceInDashboard(
					this.requireWorkspace(p.workspaceId),
					p.page,
				),
			runAgentDiagnostic: (p) => this.runAgentDiagnostic(p),
			runWorkspaceAction: (p) =>
				this.store.followAction(p.workspaceId, p.action, () =>
					this.actions.run(this.requireWorkspace(p.workspaceId), p.action),
				),
		}),
	};

	private view: vscode.WebviewView | undefined;
	private disposables: vscode.Disposable[] = [];

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly store: WorkspaceStore,
		private readonly commands: PanelCommands,
		private readonly editor: Pick<
			EditorWorkspaceOpen,
			"openWorkspaceFromSidebar"
		>,
		private readonly actions: Pick<WorkspaceActionRunner, "run">,
		private readonly logger: Logger,
	) {}

	resolveWebviewView(
		webviewView: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		token: vscode.CancellationToken,
	): void {
		if (token.isCancellationRequested) {
			return;
		}
		// Drop the view being replaced first, so its disposal cannot reach this one.
		this.detachView();
		this.view = webviewView;

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [
				vscode.Uri.joinPath(
					this.extensionUri,
					"dist",
					"webviews",
					"workspaces",
				),
			],
		};

		this.disposables.push(
			this.store.onDidChange((state) => this.pushState(state)),
			webviewView.onDidChangeVisibility(() => this.syncVisibility()),
			webviewView.webview.onDidReceiveMessage((message: unknown) => {
				dispatchWebviewMessage(message, this.handlers, webviewView.webview, {
					logger: this.logger,
					userActions: USER_ACTION_METHODS,
				}).catch((err: unknown) => {
					this.logger.error("Unhandled error in message handler", err);
				});
			}),
			webviewView.onDidDispose(() => {
				this.detachView();
				this.syncVisibility();
			}),
		);

		webviewView.webview.html = getWebviewHtml(
			webviewView.webview,
			this.extensionUri,
			"workspaces",
			"Coder Workspaces",
		);

		this.syncVisibility();
	}

	dispose(): void {
		this.detachView();
		this.syncVisibility();
	}

	/**
	 * List again, reporting a failure since the user asked for it. A hidden
	 * panel does nothing: it lists when shown, and its last status may be stale.
	 */
	public async refresh(): Promise<void> {
		if (!this.view?.visible) {
			return;
		}
		await this.store.refresh();
		const { status } = this.store.state;
		if (status.kind === "failed") {
			void vscode.window.showErrorMessage(
				`Failed to refresh workspaces: ${status.error}`,
			);
		}
	}

	public showSearch(): void {
		notifyWebview(this.view?.webview, WorkspacesApi.showSearch);
	}

	private syncVisibility(): void {
		void this.store.setVisible(this.view?.visible ?? false);
	}

	private pushState(state = this.store.state): void {
		notifyWebview(this.view?.webview, WorkspacesApi.stateChanged, state);
	}

	private async openWorkspace({
		workspaceId,
		agentId,
	}: OpenWorkspaceParams): Promise<void> {
		const workspace = this.requireWorkspace(workspaceId);
		const agent = agentId ? requireAgent(workspace, agentId) : undefined;
		await this.editor.openWorkspaceFromSidebar(workspace, agent);
	}

	private async openAppStatus({
		workspaceId,
		agentId,
		appId,
		statusId,
	}: OpenAppStatusParams): Promise<void> {
		const workspace = this.requireWorkspace(workspaceId);
		const agent = requireAgent(workspace, agentId);
		const app = agent.apps.find((item) => item.id === appId);
		const status = app?.statuses.find((item) => item.id === statusId);
		if (!app || !status) {
			throw new Error("App status is no longer available");
		}
		await this.commands.openAppStatus({
			name: status.message || app.display_name || app.slug,
			command: app.command,
			workspaceOwner: workspace.owner_name,
			workspaceName: workspace.name,
			agentName: agent.name,
		});
	}

	private async runAgentDiagnostic({
		workspaceId,
		agentId,
		diagnostic,
	}: AgentDiagnosticParams): Promise<void> {
		const workspace = this.requireWorkspace(workspaceId);
		const agent = requireAgent(workspace, agentId);
		switch (diagnostic) {
			case "ping":
				return this.commands.pingWorkspace({ workspace, agent });
			case "speedTest":
				return this.commands.speedTest({ workspace, agent });
			case "supportBundle":
				await this.commands.supportBundle({ workspace, agent });
				return;
		}
	}

	private requireWorkspace(workspaceId: string): Workspace {
		const workspace = this.store.findWorkspace(workspaceId);
		if (!workspace) {
			throw new Error("Workspace is no longer available");
		}
		return workspace;
	}

	private detachView(): void {
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
		this.disposables = [];
		this.view = undefined;
	}
}
