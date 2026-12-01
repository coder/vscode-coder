/**
 * Workspaces API - Type-safe message definitions for the Workspaces webview.
 *
 * The extension owns the data and pushes it; the webview renders what it is
 * given and sends back the actions the user takes.
 */

import { defineCommand, defineNotification } from "../ipc/protocol";

import type {
	AgentDiagnosticParams,
	OpenAppStatusParams,
	OpenWorkspaceParams,
	SetFilterParams,
	ViewInDashboardParams,
	WatchAgentsParams,
	WorkspaceActionParams,
	WorkspacesState,
} from "./types";

export const WorkspacesApi = {
	// Notifications
	/** The whole state, whenever any of it changes */
	stateChanged: defineNotification<WorkspacesState>("stateChanged"),
	/** Open the search box, or focus it if open */
	showSearch: defineNotification<void>("showSearch"),
	// Commands
	/** Webview signals its subscription is live and asks for the state */
	ready: defineCommand<void>("ready"),
	login: defineCommand<void>("login"),
	openWorkspace: defineCommand<OpenWorkspaceParams>("openWorkspace"),
	openAppStatus: defineCommand<OpenAppStatusParams>("openAppStatus"),
	viewInDashboard: defineCommand<ViewInDashboardParams>("viewInDashboard"),
	runAgentDiagnostic:
		defineCommand<AgentDiagnosticParams>("runAgentDiagnostic"),
	runWorkspaceAction:
		defineCommand<WorkspaceActionParams>("runWorkspaceAction"),
	refresh: defineCommand<void>("refresh"),
	setFilter: defineCommand<SetFilterParams>("setFilter"),
	/** Watch metadata for these agents only, so idle rows cost nothing */
	watchAgents: defineCommand<WatchAgentsParams>("watchAgents"),
} as const;
