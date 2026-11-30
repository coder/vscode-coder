import type {
	Workspace,
	WorkspaceAgent,
	WorkspaceAgentMetadata,
	WorkspaceApp,
	WorkspaceAppStatus,
} from "coder/site/src/api/typesGenerated";

import type { WorkspaceAction } from "./actions";
import type { AgentDiagnostic } from "./diagnostics";

// Re-export SDK types for convenience
export type {
	Workspace,
	WorkspaceAgent,
	WorkspaceAgentMetadata,
	WorkspaceApp,
	WorkspaceAppStatus,
};

export type WorkspaceFilter = "mine" | "shared" | "all";

/** A workspace page in the dashboard, opened in the browser. */
export type DashboardPage = "workspace" | "settings" | "sharing";

/** What the panel may offer for the current session. */
export interface WorkspacesCapabilities {
	readonly authenticated: boolean;
	/** Filters the user may select, in display order. */
	readonly filters: readonly WorkspaceFilter[];
}

/**
 * What the list is doing. `loading` is set only for a list the user waits on:
 * the first one for a filter, or a refresh. Polls never set it.
 */
export type WorkspaceListStatus =
	| { readonly kind: "loading" }
	| { readonly kind: "ready" }
	| {
			readonly kind: "failed";
			readonly error: string;
	  };

/** What one agent reports. A failure replaces its metadata in the UI. */
export type AgentMetadataState =
	| { readonly kind: "pending" }
	| {
			readonly kind: "reported";
			readonly metadata: readonly WorkspaceAgentMetadata[];
	  }
	| { readonly kind: "failed"; readonly error: string };

/** Keyed by agent id. */
export type AgentMetadataMap = Readonly<Record<string, AgentMetadataState>>;

/** Everything the panel renders. Pushed whole whenever any of it changes. */
export interface WorkspacesState {
	readonly capabilities: WorkspacesCapabilities;
	readonly filter: WorkspaceFilter;
	readonly workspaces: readonly Workspace[];
	readonly status: WorkspaceListStatus;
	readonly metadata: AgentMetadataMap;
	/** Epoch ms, rounded down to the minute; unset before the first list. */
	readonly listedAt?: number;
	/** Listed workspace IDs associated with Agent chats. */
	readonly agentWorkspaceIds?: readonly string[];
	/** Keyed by workspace ID: the action running there, prompts included. */
	readonly pendingActions?: Readonly<Record<string, WorkspaceAction>>;
}

export interface OpenWorkspaceParams {
	readonly workspaceId: string;
	/** Which agent to connect to. Picked interactively when omitted. */
	readonly agentId?: string;
}

export interface OpenAppStatusParams {
	readonly workspaceId: string;
	readonly agentId: string;
	readonly appId: string;
	readonly statusId: string;
}

export interface ViewInDashboardParams {
	readonly workspaceId: string;
	readonly page: DashboardPage;
}

export interface AgentDiagnosticParams {
	readonly workspaceId: string;
	readonly agentId: string;
	readonly diagnostic: AgentDiagnostic;
}

export interface WorkspaceActionParams {
	readonly workspaceId: string;
	readonly action: WorkspaceAction;
}

export interface SetFilterParams {
	readonly filter: WorkspaceFilter;
}

export interface WatchAgentsParams {
	/** The agents whose metadata the webview is showing. */
	readonly agentIds: readonly string[];
}
