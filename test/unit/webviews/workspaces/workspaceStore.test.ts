import { describe, expect, it, onTestFinished, vi } from "vitest";

import { WorkspaceStore } from "@/webviews/workspaces/workspaceStore";

import {
	agent,
	agentMetadata,
	REPORTED_METADATA,
	workspace,
} from "@repo/mocks";

import {
	createAxiosError,
	flush,
	createMockLogger,
	MockWorkspacesClient,
	TEST_DEPLOYMENT,
	TestSessionStore,
	userWithRoles,
} from "../../../mocks/testHelpers";

import type { WorkspaceStatus } from "coder/site/src/api/typesGenerated";

import type { Workspace, WorkspacesState } from "@repo/shared";

/** The 400 a deployment answers with when it cannot run a filter's query. */
const queryRejected = () => createAxiosError(400, "invalid query");

const withAgent = () =>
	workspace({ id: "workspace-1", agents: [agent({ id: "agent-1" })] });

const ids = (state?: WorkspacesState) => state?.workspaces.map((w) => w.id);

/** A store whose stored session is still being checked. */
function setupRestoring() {
	const client = new MockWorkspacesClient();
	const session = new TestSessionStore();
	const store = new WorkspaceStore(client, createMockLogger(), session);
	onTestFinished(() => store.dispose());
	const states: WorkspacesState[] = [];
	store.onDidChange((state) => states.push(state));
	return {
		client,
		session,
		store,
		states,
		last: () => states.at(-1),
		/** Answer the next lists with `responses`, then reveal the store. */
		show: (...responses: Workspace[][]) => {
			responses.forEach((listed) => client.respondOnce(listed));
			return store.setVisible(true);
		},
	};
}

function setup() {
	const h = setupRestoring();
	void h.store.markSessionRestored();
	return h;
}

type Store = ReturnType<typeof setup>;

async function shown(...responses: Workspace[][]) {
	const h = setup();
	await h.show(...responses);
	return h;
}

async function watchingAgent() {
	const h = await shown([withAgent()]);
	await h.store.watchAgents(["agent-1"]);
	return h;
}

const pushMetadata = (h: Store) =>
	h.client.metadataStream("agent-1").pushMessage({ data: [agentMetadata()] });

describe("WorkspaceStore", () => {
	it("lists the signed-in user's workspaces once visible", async () => {
		const h = setup();
		await h.store.settled;
		expect(h.states).toEqual([]);
		expect(h.store.state.status).toEqual({ kind: "loading" });

		await h.show([workspace({ id: "workspace-1" })]);
		expect(h.client.getWorkspaces).toHaveBeenCalledWith({ q: "owner:me" });
		expect(h.states).toEqual([
			{
				capabilities: { authenticated: true, filters: ["mine", "shared"] },
				filter: "mine",
				workspaces: [expect.objectContaining({ id: "workspace-1" })],
				status: { kind: "ready" },
				metadata: {},
				listedAt: expect.any(Number),
			},
		]);
		expect(h.store.findWorkspace("workspace-1")).toBeDefined();
		expect(h.store.findWorkspace("gone")).toBeUndefined();
	});

	it("stays loading, even signed out, until the stored session is checked", async () => {
		const h = setupRestoring();
		h.session.signOut();
		await h.store.setVisible(true);
		expect(h.store.state).toMatchObject({
			capabilities: { authenticated: false },
			status: { kind: "loading" },
		});
		expect(h.client.getWorkspaces).not.toHaveBeenCalled();

		h.session.signInAs();
		await h.store.markSessionRestored();
		expect(h.client.getWorkspaces).toHaveBeenCalledOnce();
		expect(h.store.state).toMatchObject({
			capabilities: { authenticated: true },
			status: { kind: "ready" },
		});
	});

	it("polls the filters that poll, saying nothing until the list or the minute changes", async () => {
		vi.useFakeTimers({ now: 0 });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const h = await shown([workspace({ id: "first" })]);
		const second = [workspace({ id: "second" })];
		h.client.getWorkspaces.mockResolvedValue({ workspaces: second, count: 1 });

		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.states.map(ids)).toEqual([["first"], ["second"]]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.states.map((state) => state.listedAt)).toEqual([0, 0, 60_000]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.states).toHaveLength(3);

		await h.store.setFilter("shared");
		const fetches = h.client.getWorkspaces.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.client.getWorkspaces).toHaveBeenCalledTimes(fetches);
	});

	interface ChangingCase {
		name: string;
		changing: Workspace;
	}

	it.each<ChangingCase>([
		{
			name: "a build runs",
			changing: workspace({ latest_build: { status: "starting" } }),
		},
		{
			name: "an agent connects",
			changing: workspace({ agents: [agent({ status: "connecting" })] }),
		},
		{
			name: "an agent starts",
			changing: workspace({
				agents: [agent({ lifecycle_state: "starting" })],
			}),
		},
	])("polls every 5 seconds while $name", async ({ changing }) => {
		vi.useFakeTimers();
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const h = await shown([changing], [changing]);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.client.getWorkspaces).toHaveBeenCalledTimes(3);
		// The default answer lists nothing changing, so polling slows down.
		await vi.advanceTimersByTimeAsync(29_000);
		expect(h.client.getWorkspaces).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(h.client.getWorkspaces).toHaveBeenCalledTimes(4);
	});

	interface LoadingCase {
		name: string;
		act: (h: Store) => Promise<void>;
	}

	it.each<LoadingCase>([
		{ name: "a filter switch", act: (h) => h.store.setFilter("shared") },
		{ name: "a refresh", act: (h) => h.store.refresh() },
	])("reports loading again for $name", async ({ act }) => {
		const h = await shown();
		await act(h);
		expect(h.states.map((s) => s.status.kind)).toEqual([
			"ready",
			"loading",
			"ready",
		]);
	});

	interface ReconnectCase {
		name: string;
		act: (h: Store) => Promise<void>;
		lists: number;
		reconnects: number;
	}
	it.each<ReconnectCase>([
		{
			name: "a visible refresh",
			act: (h) => h.store.refresh(),
			lists: 2,
			reconnects: 1,
		},
		{
			name: "a hidden refresh",
			act: async (h) => {
				await h.store.setVisible(false);
				await h.store.refresh();
			},
			lists: 1,
			reconnects: 0,
		},
		{
			name: "a poll",
			act: async () => {
				await vi.advanceTimersByTimeAsync(30_000);
			},
			lists: 2,
			reconnects: 0,
		},
		{
			name: "a filter switch",
			act: (h) => h.store.setFilter("shared"),
			lists: 2,
			reconnects: 0,
		},
	])(
		"reconnects disconnected sockets $reconnects time(s) on $name",
		async ({ act, lists, reconnects }) => {
			vi.useFakeTimers();
			onTestFinished(() => {
				vi.useRealTimers();
			});
			const h = await shown();
			await act(h);
			expect(h.client.getWorkspaces).toHaveBeenCalledTimes(lists);
			expect(h.client.reconnectDisconnectedSockets).toHaveBeenCalledTimes(
				reconnects,
			);
		},
	);

	it("lists the filter the webview selected, ignoring ones it does not offer", async () => {
		const h = await shown();
		await h.store.setFilter("all");
		expect(h.client.getWorkspaces).toHaveBeenCalledTimes(1);

		await h.store.setFilter("shared");
		expect(h.client.getWorkspaces).toHaveBeenLastCalledWith({
			q: "shared_with_user:current-user",
		});
		expect(h.last()?.filter).toBe("shared");
	});

	it("starts over for each session, offering the filters of whoever signed in", async () => {
		const h = await shown();
		h.session.signIn(TEST_DEPLOYMENT, userWithRoles("owner"));
		await h.store.settled;
		expect(h.last()?.capabilities.filters).toEqual(["mine", "shared", "all"]);
		await h.store.setFilter("all");

		h.session.signInAs("someone-else");
		await h.store.settled;
		expect(h.last()).toMatchObject({
			capabilities: { filters: ["mine", "shared"] },
			filter: "mine",
			workspaces: [],
		});

		const fetches = h.client.getWorkspaces.mock.calls.length;
		h.session.signOut();
		await h.store.settled;
		expect(h.client.getWorkspaces).toHaveBeenCalledTimes(fetches);
		expect(h.last()).toMatchObject({
			capabilities: { authenticated: false, filters: [] },
			status: { kind: "ready" },
		});
	});

	describe("failed fetches", () => {
		it("keeps the last list through a failure, with when it was listed", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			onTestFinished(() => {
				vi.useRealTimers();
			});
			vi.setSystemTime(90_000);
			const h = await shown([workspace({ id: "workspace-1" })]);
			vi.setSystemTime(150_000);
			h.client.getWorkspaces.mockRejectedValueOnce(new Error("network down"));
			await h.store.refresh();
			expect(h.last()).toMatchObject({
				workspaces: [expect.objectContaining({ id: "workspace-1" })],
				status: { kind: "failed", error: "network down" },
				listedAt: 60_000,
			});

			await h.store.refresh();
			expect(h.last()?.status).toEqual({ kind: "ready" });
		});

		it("reports a failure with nothing listed when there is no list to keep", async () => {
			const h = setup();
			h.client.getWorkspaces.mockRejectedValueOnce(new Error("network down"));
			await h.show();
			expect(h.store.state).toMatchObject({
				workspaces: [],
				status: { kind: "failed", error: "network down" },
			});
			expect(h.store.state).not.toHaveProperty("listedAt");
		});

		it("stops offering a filter the deployment rejects, until a visible refresh", async () => {
			const h = await shown();
			h.client.getWorkspaces.mockRejectedValueOnce(queryRejected());
			h.client.respondOnce([workspace({ id: "workspace-1" })]);
			await h.store.setFilter("shared");
			// Falls back to a filter that loads instead of leaving a broken one.
			expect(h.last()).toMatchObject({
				capabilities: { filters: ["mine"] },
				filter: "mine",
				workspaces: [expect.objectContaining({ id: "workspace-1" })],
				status: { kind: "ready" },
			});

			await h.store.setVisible(false);
			await h.store.refresh();
			expect(h.store.state.capabilities.filters).toEqual(["mine"]);

			await h.store.setVisible(true);
			await h.store.refresh();
			expect(h.store.state.capabilities.filters).toEqual(["mine", "shared"]);
		});

		it("keeps the default filter when its query is rejected", async () => {
			const h = setup();
			h.client.getWorkspaces.mockRejectedValueOnce(queryRejected());
			await h.show();
			expect(h.store.state).toMatchObject({
				capabilities: { filters: ["mine", "shared"] },
				status: { kind: "failed", error: "invalid query" },
			});
		});
	});

	describe("Agent workspace associations", () => {
		it("batches listed workspaces and does not refetch for metadata reports", async () => {
			const h = setup();
			h.client.experimental.getChatsByWorkspace.mockResolvedValueOnce({
				"workspace-1": "chat-1",
				unlisted: "chat-2",
			});
			await h.show([withAgent(), workspace({ id: "second" })]);
			expect(
				h.client.experimental.getChatsByWorkspace,
			).toHaveBeenCalledExactlyOnceWith(["workspace-1", "second"]);
			expect(h.store.state.agentWorkspaceIds).toEqual(["workspace-1"]);
			await h.store.watchAgents(["agent-1"]);
			pushMetadata(h);
			expect(h.client.experimental.getChatsByWorkspace).toHaveBeenCalledOnce();
		});

		it("restores cached badges after an empty list without another lookup", async () => {
			vi.useFakeTimers();
			onTestFinished(() => {
				vi.useRealTimers();
			});
			const h = setup();
			const lookup = h.client.experimental.getChatsByWorkspace;
			lookup.mockResolvedValueOnce({ "workspace-1": "chat-1" });
			await h.show([withAgent()], [], [withAgent()]);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(h.store.state.agentWorkspaceIds).toBeUndefined();
			await vi.advanceTimersByTimeAsync(30_000);
			expect(h.store.state.agentWorkspaceIds).toEqual(["workspace-1"]);
			expect(lookup).toHaveBeenCalledOnce();
		});

		it("caches positive and negative results until a new workspace appears or the user refreshes", async () => {
			vi.useFakeTimers();
			onTestFinished(() => {
				vi.useRealTimers();
			});
			const h = setup();
			const lookup = h.client.experimental.getChatsByWorkspace;
			const first = withAgent();
			const second = workspace({ id: "second" });
			const both = [first, second];
			lookup.mockResolvedValue({ "workspace-1": "chat-1" });
			await h.show([first], both, [second]);
			h.client.getWorkspaces.mockResolvedValue({ workspaces: both, count: 2 });
			await vi.advanceTimersByTimeAsync(30_000);
			expect(lookup).toHaveBeenLastCalledWith(["workspace-1", "second"]);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(h.store.state.agentWorkspaceIds).toBeUndefined();
			expect(lookup).toHaveBeenCalledTimes(2);

			await vi.advanceTimersByTimeAsync(30_000);
			expect(h.store.state.agentWorkspaceIds).toEqual(["workspace-1"]);
			await vi.advanceTimersByTimeAsync(100 * 30_000);
			expect(h.client.getWorkspaces).toHaveBeenCalledTimes(104);
			expect(lookup).toHaveBeenCalledTimes(2);

			lookup.mockResolvedValueOnce({ second: "chat-2" });
			await h.store.refresh();
			expect(lookup).toHaveBeenCalledTimes(3);
			expect(h.store.state.agentWorkspaceIds).toEqual(["second"]);
		});

		it("shows the workspace list while associations are pending", async () => {
			const h = setup();
			const lookup = Promise.withResolvers<Record<string, string>>();
			h.client.experimental.getChatsByWorkspace.mockReturnValueOnce(
				lookup.promise,
			);
			const listing = h.show([withAgent()]);
			await Promise.resolve();
			expect(h.store.state.status).toEqual({ kind: "ready" });
			expect(ids(h.store.state)).toEqual(["workspace-1"]);
			lookup.resolve({ "workspace-1": "chat-1" });
			await listing;
			expect(h.store.state.agentWorkspaceIds).toEqual(["workspace-1"]);
		});

		it("stops unsupported lookups until a manual refresh", async () => {
			vi.useFakeTimers();
			onTestFinished(() => {
				vi.useRealTimers();
			});
			const h = setup();
			h.client.experimental.getChatsByWorkspace.mockRejectedValueOnce(
				createAxiosError(404, "not found"),
			);
			await h.show([withAgent()], [withAgent(), workspace({ id: "second" })]);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(h.client.getWorkspaces).toHaveBeenCalledTimes(2);
			expect(h.client.experimental.getChatsByWorkspace).toHaveBeenCalledOnce();
			h.client.respondOnce([withAgent()]);
			h.client.experimental.getChatsByWorkspace.mockResolvedValueOnce({
				"workspace-1": "chat-1",
			});
			await h.store.refresh();
			expect(h.store.state.agentWorkspaceIds).toEqual(["workspace-1"]);
		});

		it("does not apply another session's association response", async () => {
			const h = setup();
			const lookup = Promise.withResolvers<Record<string, string>>();
			h.client.experimental.getChatsByWorkspace.mockReturnValueOnce(
				lookup.promise,
			);
			const listing = h.show([withAgent()]);
			await Promise.resolve();
			expect(
				h.client.experimental.getChatsByWorkspace,
			).toHaveBeenCalledExactlyOnceWith(["workspace-1"]);
			h.session.signOut();
			lookup.resolve({ "workspace-1": "chat-1" });
			await listing;
			expect(h.store.state.agentWorkspaceIds).toBeUndefined();
			expect(h.store.state.capabilities.authenticated).toBe(false);
		});
	});

	describe("agent metadata", () => {
		it("watches the listed agents the webview asks for, and reports what arrives", async () => {
			const h = await shown([withAgent()]);
			expect(h.client.metadataStreams.size).toBe(0);
			await h.store.watchAgents(["agent-1", "not-listed"]);
			expect([...h.client.metadataStreams.keys()]).toEqual(["agent-1"]);

			pushMetadata(h);
			expect(h.last()?.metadata).toEqual({ "agent-1": REPORTED_METADATA });
		});

		it("keeps the sockets and their last report across a hide", async () => {
			const h = await watchingAgent();
			pushMetadata(h);
			const opened = vi.spyOn(h.client, "watchAgentMetadata");
			await h.store.setVisible(false);
			await h.show([withAgent()]);
			expect(opened).not.toHaveBeenCalled();
			expect(h.last()?.metadata).toEqual({ "agent-1": REPORTED_METADATA });
		});

		it("keeps the workspaces when a metadata socket fails", async () => {
			const h = setup();
			vi.spyOn(h.client, "watchAgentMetadata").mockRejectedValue(
				new Error("socket refused"),
			);
			await h.show([withAgent()]);
			await h.store.watchAgents(["agent-1"]);
			expect(h.last()).toMatchObject({
				workspaces: [expect.objectContaining({ id: "workspace-1" })],
				status: { kind: "ready" },
				metadata: {
					"agent-1": {
						kind: "failed",
						error: "Failed to query metadata: socket refused",
					},
				},
			});
		});

		it("keeps watching agents through a failed list, and closes them once the session ends", async () => {
			const h = await watchingAgent();
			const socket = h.client.metadataStream("agent-1");
			h.client.getWorkspaces.mockRejectedValueOnce(new Error("offline"));
			await h.store.refresh();
			expect(h.store.state.metadata).toHaveProperty("agent-1");
			expect(socket.close).not.toHaveBeenCalled();

			h.session.signOut();
			expect(socket.close).toHaveBeenCalledOnce();
		});
	});

	describe("pending actions", () => {
		const withStatus = (status: WorkspaceStatus, id = "workspace-1") =>
			workspace({ id, latest_build: { status } });

		/** Shown under "shared", which lists only on demand. */
		async function onDemand(listed = [withStatus("running")]) {
			const h = await shown([]);
			h.client.respondOnce(listed);
			await h.store.setFilter("shared");
			return h;
		}

		const statusOf = (h: Store, id = "workspace-1") =>
			h.last()?.workspaces.find((w) => w.id === id)?.latest_build.status;

		/** Start `action` on a workspace; the returned function completes it. */
		function runUntilFinished(
			h: Store,
			id = "workspace-1",
			action: "stop" | "delete" = "stop",
		): () => Promise<void> {
			const done = Promise.withResolvers<void>();
			const running = h.store.followAction(id, action, () => done.promise);
			return () => {
				done.resolve();
				return running;
			};
		}

		it("re-reads only the acted-on workspace, publishing it with the action cleared", async () => {
			const h = await onDemand();
			const before = h.states.length;
			const lists = h.client.getWorkspaces.mock.calls.length;
			h.client.getWorkspace.mockResolvedValue(withStatus("stopped"));

			await h.store.followAction("workspace-1", "stop", () =>
				Promise.resolve(),
			);

			expect(
				h.states
					.slice(before)
					.map((state) => [
						state.pendingActions,
						state.workspaces[0].latest_build.status,
					]),
			).toEqual([
				[{ "workspace-1": "stop" }, "running"],
				[undefined, "stopped"],
			]);
			expect(h.client.getWorkspace).toHaveBeenCalledOnce();
			expect(h.client.getWorkspaces).toHaveBeenCalledTimes(lists);
		});

		it("runs actions on different workspaces in parallel", async () => {
			const h = await onDemand([
				withStatus("running", "a"),
				withStatus("running", "b"),
			]);
			h.client.getWorkspace.mockImplementation((id) =>
				Promise.resolve(withStatus("stopped", id)),
			);
			const finishA = runUntilFinished(h, "a");
			const finishB = runUntilFinished(h, "b");
			expect(h.store.state.pendingActions).toEqual({ a: "stop", b: "stop" });

			await finishB();
			expect(h.store.state.pendingActions).toEqual({ a: "stop" });
			expect([statusOf(h, "a"), statusOf(h, "b")]).toEqual([
				"running",
				"stopped",
			]);

			await finishA();
			expect(h.store.state.pendingActions).toBeUndefined();
			expect(statusOf(h, "a")).toBe("stopped");
		});

		it("lets a list started before the builds finished land first, so it cannot undo the re-read", async () => {
			const h = await onDemand();
			const finishStop = runUntilFinished(h);
			const stale = h.client.pending();
			void h.store.refresh();
			h.client.getWorkspace.mockResolvedValue(withStatus("stopped"));

			const finished = finishStop();
			await flush();
			stale.resolve([withStatus("stopping")]);
			await finished;

			expect(statusOf(h)).toBe("stopped");
		});

		it("drops a deleted workspace from the list", async () => {
			const h = await onDemand();
			h.client.getWorkspace.mockRejectedValue(createAxiosError(410, "gone"));

			await h.store.followAction("workspace-1", "delete", () =>
				Promise.resolve(),
			);

			expect(ids(h.last())).toEqual([]);
		});

		it("clears the pending action when it fails", async () => {
			const h = await onDemand();

			await expect(
				h.store.followAction("workspace-1", "stop", () =>
					Promise.reject(new Error("denied")),
				),
			).rejects.toThrow("denied");

			expect(h.store.state.pendingActions).toBeUndefined();
		});

		it("ignores another action on the workspace while one runs", async () => {
			const h = await onDemand();
			const finishStop = runUntilFinished(h);
			const remove = vi.fn(() => Promise.resolve());

			await h.store.followAction("workspace-1", "delete", remove);

			expect(remove).not.toHaveBeenCalled();
			expect(h.store.state.pendingActions).toEqual({ "workspace-1": "stop" });
			await finishStop();
		});

		it("isolates pending actions and their completions across sessions", async () => {
			const h = await onDemand();
			const finishStop = runUntilFinished(h);

			h.session.signInAs("someone-else");
			await h.store.settled;
			expect(h.store.state.pendingActions).toBeUndefined();

			const finishDelete = runUntilFinished(h, "workspace-1", "delete");
			await finishStop();
			expect(h.client.getWorkspace).not.toHaveBeenCalled();
			expect(h.store.state.pendingActions).toEqual({ "workspace-1": "delete" });

			await finishDelete();
			expect(h.store.state.pendingActions).toBeUndefined();
		});

		it("does not read the workspace when an action outlives disposal", async () => {
			const h = await onDemand();
			const finishStop = runUntilFinished(h);
			h.store.dispose();

			await finishStop();

			expect(h.client.getWorkspace).not.toHaveBeenCalled();
			expect(h.store.state.pendingActions).toBeUndefined();
		});
	});

	describe("requests that outlive a hide", () => {
		it("caches a response, and keeps it on reveal while the fresh list loads", async () => {
			const h = await shown();
			const pending = h.client.pending();
			const fetching = h.store.refresh();
			void h.store.setVisible(false);
			pending.resolve([workspace({ id: "cached" })]);
			await fetching;
			expect(ids(h.store.state)).toEqual(["cached"]);

			const next = h.client.pending();
			const revealing = h.show();
			expect(h.store.state).toMatchObject({
				workspaces: [expect.objectContaining({ id: "cached" })],
				status: { kind: "ready" },
			});
			next.resolve([]);
			await revealing;
		});

		interface SettleCase {
			name: string;
			settle: (pending: ReturnType<MockWorkspacesClient["pending"]>) => void;
		}

		it.each<SettleCase>([
			{ name: "resolves", settle: (p) => p.resolve([withAgent()]) },
			{ name: "rejects", settle: (p) => p.reject(new Error("old failure")) },
		])("ignores an old session's request when it $name", async ({ settle }) => {
			const h = setup();
			const pending = h.client.pending();
			const fetching = h.show();
			void h.store.setVisible(false);
			h.session.signOut();
			settle(pending);
			await fetching;
			expect(h.store.state).toMatchObject({
				capabilities: { authenticated: false },
				workspaces: [],
				status: { kind: "ready" },
				metadata: {},
			});
		});

		it("invalidates a request when its filter changes", async () => {
			const h = setup();
			const pending = h.client.pending();
			const fetching = h.show();
			void h.store.setVisible(false);
			await h.store.setFilter("shared");
			pending.resolve([withAgent()]);
			await fetching;
			// Nothing lists while hidden, so the new filter is still loading.
			expect(h.store.state).toMatchObject({
				filter: "shared",
				workspaces: [],
				status: { kind: "loading" },
			});
		});
	});
});
