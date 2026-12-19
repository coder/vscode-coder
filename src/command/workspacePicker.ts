import * as vscode from "vscode";

import { extractAgents, workspaceStatusLabel } from "../api/models";
import { throwIfAborted } from "../error/abort";
import { toError } from "../error/normalize";
import { NotifiableError } from "../error/notifiableError";
import { maybeAskAgent } from "../ui/prompts";

import type {
	Workspace,
	WorkspaceAgent,
} from "coder/site/src/api/typesGenerated";

import type { CoderApi } from "../api/coderApi";
import type {
	WorkspaceOpenTelemetry,
	WorkspaceOpenTrace,
	WorkspacePickerResult,
	WorkspacePickerSource,
} from "../instrumentation/workspaceOpen";
import type { Logger } from "../logging/logger";

export interface WorkspaceLookup {
	workspaceOwner?: string;
	workspaceName?: string;
	agentName?: string;
}

export interface WorkspaceSelection {
	readonly workspace: Workspace;
	readonly agent: WorkspaceAgent;
}

interface WorkspaceItem extends vscode.QuickPickItem {
	readonly workspace?: Workspace;
}

/** Get the current deployment, throwing if not logged in. */
export function requireBaseUrl(client: CoderApi): string {
	const url = client.getHost();
	if (!url) {
		throw new Error("You are not logged in");
	}
	return url;
}

export class WorkspacePicker {
	public constructor(
		private readonly extensionClient: CoderApi,
		private readonly logger: Logger,
		private readonly telemetry: WorkspaceOpenTelemetry,
	) {}

	public pick(source: WorkspacePickerSource): Promise<WorkspacePickerResult> {
		return this.telemetry.tracePicker(source, async (trace) => {
			const picker = vscode.window.createQuickPick<WorkspaceItem>();
			const runningOnly = source === "diagnostic";
			picker.value = runningOnly ? "owner:me status:running " : "owner:me ";
			picker.placeholder = runningOnly
				? "Search running workspaces..."
				: "owner:me template:go";
			picker.title = runningOnly
				? "Select a running workspace"
				: "Connect to a workspace";

			let resultCount = 0;
			let failed = false;
			const updateItems = async (value: string) => {
				picker.busy = true;
				try {
					const { workspaces } = await this.extensionClient.getWorkspaces({
						q: value,
					});
					const matches = runningOnly
						? workspaces.filter((w) => w.latest_build.status === "running")
						: workspaces;
					failed = false;
					resultCount = matches.length;
					picker.items = matches.length
						? matches.map(workspaceItem)
						: [
								{
									label: "$(info) No matching workspaces found",
									alwaysShow: true,
								},
							];
				} catch (error) {
					failed = true;
					this.logger.error("Failed to fetch workspaces", error);
					if (error instanceof NotifiableError) {
						void error.showNotification();
					} else {
						void vscode.window.showErrorMessage(
							`Failed to fetch workspaces: ${toError(error).message}`,
						);
					}
				} finally {
					picker.busy = false;
				}
			};

			const disposables: vscode.Disposable[] = [];
			try {
				const result = await new Promise<WorkspacePickerResult>((resolve) => {
					disposables.push(
						picker.onDidHide(() =>
							resolve(
								failed
									? { status: "failed", category: "fetch_error" }
									: { status: "cancelled" },
							),
						),
						picker.onDidChangeSelection(([item]) =>
							resolve(
								item?.workspace
									? { status: "selected", workspace: item.workspace }
									: { status: "cancelled" },
							),
						),
						picker.onDidChangeValue(updateItems),
					);
					picker.show();
				});
				trace.finish(result, resultCount);
				return result;
			} finally {
				for (const disposable of disposables) disposable.dispose();
				picker.dispose();
			}
		});
	}

	public async selectForOpen(
		telemetry: WorkspaceOpenTrace,
		{ workspaceOwner, workspaceName, agentName }: WorkspaceLookup,
		signal?: AbortSignal,
	): Promise<WorkspaceSelection | undefined> {
		let workspace: Workspace;
		if (workspaceOwner && workspaceName) {
			workspace = await this.extensionClient.getWorkspaceByOwnerAndName(
				workspaceOwner,
				workspaceName,
			);
		} else {
			const pick = await this.pick("workspace_open");
			throwIfAborted(signal);
			if (pick.status === "cancelled") {
				telemetry.abort("workspace_picker");
				return undefined;
			}
			if (pick.status === "failed") {
				telemetry.error(pick.category);
				return undefined;
			}
			workspace = pick.workspace;
		}

		return this.selectAgent(workspace, agentName, telemetry, signal);
	}

	public async selectAgent(
		workspace: Workspace,
		agentName: string | undefined,
		telemetry: WorkspaceOpenTrace,
		signal?: AbortSignal,
	): Promise<WorkspaceSelection | undefined> {
		const agents = await this.extractAgentsWithFallback(workspace);
		throwIfAborted(signal);
		const agent = await maybeAskAgent(agents, agentName);
		throwIfAborted(signal);
		if (!agent) {
			telemetry.abort("agent_picker", { workspace });
			return undefined;
		}
		const selection = { workspace, agent };
		telemetry.select(selection);
		return selection;
	}

	/**
	 * Return agents from the workspace.
	 *
	 * This function can return agents even if the workspace is off.  Use this to
	 * ensure we have an agent so we get a stable host name, because Coder will
	 * happily connect to the same agent with or without it in the URL (if it is
	 * the first) but VS Code will treat these as different sessions.
	 */
	private async extractAgentsWithFallback(
		workspace: Workspace,
	): Promise<WorkspaceAgent[]> {
		const agents = extractAgents(workspace.latest_build.resources);
		if (workspace.latest_build.status !== "running" && agents.length === 0) {
			// If we have no agents, the workspace may not be running, in which case
			// we need to fetch the agents through the resources API, as the
			// workspaces query does not include agents when off.
			this.logger.info("Fetching agents from template version");
			const resources = await this.extensionClient.getTemplateVersionResources(
				workspace.latest_build.template_version_id,
			);
			return extractAgents(resources);
		}
		return agents;
	}
}

function workspaceItem(workspace: Workspace): WorkspaceItem {
	const status = workspace.latest_build.status;
	const icon = status === "running" ? "$(debug-start)" : "$(debug-stop)";
	return {
		workspace,
		alwaysShow: true,
		label: `${icon} ${workspace.owner_name} / ${workspace.name}`,
		detail: `Template: ${workspace.template_display_name || workspace.template_name} • Status: ${workspaceStatusLabel(status)}`,
	};
}
