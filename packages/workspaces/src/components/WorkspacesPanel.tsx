import {
	Banner,
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
	EmptyState,
	ErrorState,
	Icon,
	LoadingState,
	MenuRadioGroup,
	MenuRadioItem,
	ProgressBar,
	Tooltip,
	TooltipProvider,
	Tree,
	TreeFindWidget,
	type TreeNode,
} from "@repo/ui";
import { format, formatISO } from "date-fns";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { AgentActions } from "./AgentActions";
import {
	AgentHover,
	AgentRow,
	appStatusNodes,
	metadataNodes,
} from "./AgentRow";
import { useWorkspaceSearch } from "./useWorkspaceSearch";
import { WorkspaceActions } from "./WorkspaceActions";
import { WorkspaceHover, WorkspaceRow } from "./WorkspaceRow";

import type { Workspace, WorkspaceAgent, WorkspacesState } from "@repo/shared";

import type { useWorkspaces } from "../hooks/useWorkspaces";

export type WorkspaceCommands = Pick<
	ReturnType<typeof useWorkspaces>["api"],
	| "login"
	| "openWorkspace"
	| "openAppStatus"
	| "viewInDashboard"
	| "runAgentDiagnostic"
	| "runWorkspaceAction"
	| "refresh"
	| "setFilter"
	| "watchAgents"
	| "onShowSearch"
>;

const FILTERS = [
	{ value: "all", label: "All" },
	{ value: "mine", label: "Mine" },
	{ value: "shared", label: "Shared" },
] as const;

/** A plain substring match, until the panel gets a search bar that queries. */
function matchesSearch(workspace: Workspace, query: string): boolean {
	return [
		workspace.name,
		workspace.owner_name,
		workspace.template_display_name,
		workspace.template_name,
	].some((text) => text.toLowerCase().includes(query));
}

function workspaceAgents(workspace: Workspace) {
	return workspace.latest_build.resources.flatMap(
		(resource) => resource.agents ?? [],
	);
}

export function WorkspacesPanel({
	state,
	api,
}: {
	state?: WorkspacesState;
	api: WorkspaceCommands;
}): React.JSX.Element {
	const [expandedIds, setExpandedIds] = useState<readonly string[]>([]);
	const [selectedItemId, setSelectedItemId] = useState<string>();
	const { inputRef: searchRef, ...search } = useWorkspaceSearch(
		api.onShowSearch,
	);
	const treeRef = useRef<HTMLDivElement>(null);
	const focusTree = () => treeRef.current?.focus();
	const listed = state?.capabilities.authenticated ? state.workspaces : [];
	const workspaces = search.query
		? listed.filter((workspace) => matchesSearch(workspace, search.query))
		: listed;
	const showOwner = state?.filter !== "mine";
	const filterLabel = FILTERS.find(
		({ value }) => value === state?.filter,
	)?.label;
	const agentWorkspaces = new Set(state?.agentWorkspaceIds ?? []);
	const expanded = new Set(expandedIds);
	const watched: string[] = [];

	const nodes: readonly TreeNode[] = workspaces.map((workspace) => {
		const agents = workspaceAgents(workspace);
		const agentIds = new Set(agents.map((agent) => agent.id));
		// An agent whose parent is not listed shows at the top level.
		const byParent = Map.groupBy(agents, ({ parent_id }) =>
			parent_id && agentIds.has(parent_id) ? parent_id : null,
		);
		const agentNode = (agent: WorkspaceAgent, visible: boolean): TreeNode => {
			const metadataId = `metadata:${agent.id}`;
			const childrenVisible = visible && expanded.has(agent.id);
			if (childrenVisible && expanded.has(metadataId)) {
				watched.push(agent.id);
			}
			const name = agent.name || "Unknown";
			return {
				id: agent.id,
				textValue: name,
				tooltip: <AgentHover agent={agent} />,
				label: <AgentRow agent={agent} />,
				action: (
					<AgentActions workspaceId={workspace.id} agent={agent} api={api} />
				),
				children: [
					...appStatusNodes(agent, (app, status) =>
						api.openAppStatus({
							workspaceId: workspace.id,
							agentId: agent.id,
							appId: app.id,
							statusId: status.id,
						}),
					),
					...(byParent.get(agent.id) ?? []).map((child) =>
						agentNode(child, childrenVisible),
					),
					{
						id: metadataId,
						label: "Metadata",
						className: "workspace-metadata-heading",
						children: metadataNodes(agent.id, state?.metadata[agent.id]),
					},
				],
			};
		};
		const children = (byParent.get(null) ?? []).map((agent) =>
			agentNode(agent, expanded.has(workspace.id)),
		);
		const name = workspace.name || "Unknown";
		const hasAgentChat = agentWorkspaces.has(workspace.id);
		const pendingAction = state?.pendingActions?.[workspace.id];
		return {
			id: workspace.id,
			textValue: `${name}${hasAgentChat ? " Agent" : ""}${showOwner ? ` ${workspace.owner_name || "Unknown"}` : ""}`,
			tooltip: (
				<WorkspaceHover
					workspace={workspace}
					showOwner={showOwner}
					pendingAction={pendingAction}
				/>
			),
			label: (
				<WorkspaceRow
					workspace={workspace}
					showOwner={showOwner}
					hasAgentChat={hasAgentChat}
					pendingAction={pendingAction}
				/>
			),
			action: (
				<WorkspaceActions
					workspace={workspace}
					pendingAction={pendingAction}
					api={api}
				/>
			),
			children: children.length
				? children
				: [{ id: `agents:${workspace.id}`, label: "No workspace agents" }],
		};
	});

	const watchedKey = JSON.stringify(watched.sort());
	const syncWatch = useEffectEvent(() =>
		api.watchAgents({ agentIds: watched }),
	);
	useEffect(() => {
		syncWatch();
	}, [watchedKey]);

	// Until the stored session is checked, signed out shows as loading.
	if (
		state &&
		!state.capabilities.authenticated &&
		state.status.kind !== "loading"
	) {
		return (
			<EmptyState
				title="Welcome to Coder"
				description="Coder is a platform that provisions remote development environments."
				action={<Button onClick={() => api.login()}>Login</Button>}
			/>
		);
	}

	const loading = !state || state.status.kind === "loading";
	return (
		<TooltipProvider>
			<section className="workspaces-panel" aria-label="Workspaces">
				{state?.capabilities.authenticated && search.isOpen && (
					<div className="workspaces-search">
						<TreeFindWidget
							label="Search workspaces"
							value={search.value}
							onChange={search.setValue}
							onClose={() => {
								search.close();
								focusTree();
							}}
							onFocusList={focusTree}
							ref={searchRef}
						/>
					</div>
				)}
				{state?.capabilities.authenticated && (
					<div className="workspaces-filter-bar">
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										variant="secondary"
										className="workspace-filter"
										aria-label={`Workspace filter: ${filterLabel}`}
									>
										{filterLabel}
										<Icon name="chevron-down" />
									</Button>
								}
							/>
							<DropdownMenuContent align="start">
								<MenuRadioGroup
									value={state.filter}
									onValueChange={(filter) => {
										const choice = FILTERS.find(
											({ value }) => value === filter,
										);
										if (choice) api.setFilter({ filter: choice.value });
									}}
								>
									{FILTERS.map(({ value, label }) => (
										<MenuRadioItem
											key={value}
											value={value}
											disabled={!state.capabilities.filters.includes(value)}
										>
											{label}
										</MenuRadioItem>
									))}
								</MenuRadioGroup>
							</DropdownMenuContent>
						</DropdownMenu>
						{state.listedAt !== undefined && state.status.kind !== "failed" && (
							<span className="workspaces-updated">
								<span
									className="workspaces-updated__separator"
									aria-hidden="true"
								/>
								<Tooltip content={formatISO(state.listedAt)}>
									<span className="workspaces-updated__text" tabIndex={0}>
										Updated {format(state.listedAt, "p")}
									</span>
								</Tooltip>
							</span>
						)}
					</div>
				)}
				{state?.status.kind === "failed" &&
					(listed.length > 0 ? (
						<Banner
							severity="warning"
							className="workspaces-stale"
							actionLabel="Retry"
							onAction={() => api.refresh()}
						>
							Couldn't refresh.
							{state.listedAt !== undefined &&
								` Showing results from ${format(state.listedAt, "p")}.`}
							<div className="workspaces-stale__error">
								{state.status.error}
							</div>
						</Banner>
					) : (
						<ErrorState
							title="Could not load workspaces"
							description={state.status.error}
							onRetry={() => api.refresh()}
						/>
					))}
				{nodes.length > 0 ? (
					<>
						{loading && (
							<ProgressBar
								className="workspaces-refresh-progress"
								label="Refreshing workspaces"
							/>
						)}
						<Tree
							ref={treeRef}
							aria-label="Workspaces"
							nodes={nodes}
							expandedIds={expandedIds}
							onExpandedIdsChange={(ids) => {
								const opened = workspaces.filter(
									(workspace) =>
										ids.includes(workspace.id) &&
										!expandedIds.includes(workspace.id),
								);
								setExpandedIds([
									...ids,
									...opened
										.flatMap(workspaceAgents)
										.map((agent) => agent.id)
										.filter((id) => !ids.includes(id)),
								]);
							}}
							selectedItemId={selectedItemId}
							onSelectedItemChange={setSelectedItemId}
						/>
					</>
				) : loading ? (
					<LoadingState label="Loading workspaces" />
				) : search.query ? (
					<EmptyState
						title="No matching workspaces"
						description={`No workspaces match "${search.value.trim()}".`}
					/>
				) : (
					state.status.kind !== "failed" && (
						<EmptyState
							title="No workspaces"
							description="No workspaces match this filter."
						/>
					)
				)}
			</section>
		</TooltipProvider>
	);
}
