import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as vscode from "vscode";

import {
	agent as createAgent,
	resource as createResource,
	workspace as createWorkspace,
} from "@repo/mocks";

import { createTestEditor } from "../../mocks/commands";
import {
	MockConfigurationProvider,
	MockContextManager,
	mockRecentlyOpened,
	openedAuthority,
	useEditor,
} from "../../mocks/testHelpers";

import type { WorkspaceAgent } from "coder/site/src/api/typesGenerated";

vi.mock("@/workspace/workspacesProvider", () => ({
	AgentTreeItem: class {
		constructor(
			public agent: unknown,
			public workspace: unknown,
		) {}
	},
	WorkspaceTreeItem: class {},
}));

const AGENT = { name: "main" } as WorkspaceAgent;
const FOLDER = "/home/foo/project";
const BASE_URL = "https://dev.coder.com";
const CURSOR = "ssh-remote+coder-cursor.dev.coder.com--foo--bar.main";
const LEGACY = "ssh-remote+coder-vscode.dev.coder.com--foo--bar.main";
const DEVIN = "ssh-remote+coder-devin.dev.coder.com--foo--bar.main";

/**
 * Open the workspace from the sidebar, with the given authorities standing in
 * for recently opened folders, and report the authority the window was handed.
 */
async function openFromSidebar(
	recents: string[],
	{
		path = FOLDER,
		kind,
		services,
	}: {
		path?: string;
		kind?: "folder" | "workspaceFile";
		services?: Record<string, unknown>;
	} = {},
): Promise<string | undefined> {
	new MockConfigurationProvider();
	mockRecentlyOpened(recents, path, kind);
	const editor = createTestEditor({ baseUrl: BASE_URL, services });
	const { AgentTreeItem } = await import("@/workspace/workspacesProvider");
	await editor.openFromSidebar(
		new AgentTreeItem(
			AGENT,
			createWorkspace({ owner_name: "foo", name: "bar" }),
		),
	);
	return openedAuthority();
}

/** Open as a link does, without openRecent, from an agent built as given. */
async function openFromLink(
	recents: string[],
	agent: Partial<WorkspaceAgent> = {},
): Promise<string | undefined> {
	new MockConfigurationProvider();
	mockRecentlyOpened(recents, FOLDER);
	const editor = createTestEditor({
		baseUrl: BASE_URL,
		client: {
			getWorkspaceByOwnerAndName: vi.fn().mockResolvedValue(
				createWorkspace({
					owner_name: "foo",
					name: "bar",
					latest_build: {
						resources: [createResource({ agents: [createAgent(agent)] })],
					},
				}),
			),
		},
	});
	await editor.open({
		workspaceOwner: "foo",
		workspaceName: "bar",
		agentName: "main",
		source: "uri",
	});
	return openedAuthority();
}

describe("openWorkspace", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useEditor("cursor");
		vi.mocked(vscode.extensions.getExtension).mockReturnValue({
			id: "anysphere.remote-ssh",
		} as vscode.Extension<unknown>);
	});

	it.each([
		{ supported: true, authenticated: true, suggestAgents: true },
		{ supported: false, authenticated: true, suggestAgents: false },
		{ supported: true, authenticated: false, suggestAgents: false },
	])(
		"suggests the Agents command only when available ($supported, $authenticated)",
		async ({ supported, authenticated, suggestAgents }) => {
			vi.mocked(vscode.extensions.getExtension).mockReturnValue(undefined);
			const context = new MockContextManager();
			context.set("coder.agentsWindowSupported", supported);
			context.set("coder.authenticated", authenticated);
			const open = openFromSidebar([], {
				services: { getContextManager: context },
			});
			await expect(open).rejects.toThrow("Remote SSH");
			const command = "Coder: Open Workspace in Agents Window";
			if (suggestAgents) {
				await expect(open).rejects.toThrow(command);
			} else {
				await expect(open).rejects.not.toThrow(command);
			}
			expect(openedAuthority()).toBeUndefined();
		},
	);

	interface RecentCase {
		label: string;
		recents: string[];
		expected: string;
	}
	it.each<RecentCase>([
		{ label: "the legacy host it used", recents: [LEGACY], expected: LEGACY },
		{ label: "its own host", recents: [CURSOR], expected: CURSOR },
		{ label: "its own host with no history", recents: [], expected: CURSOR },
		{
			label: "its own host, ignoring another editor's",
			recents: [DEVIN],
			expected: CURSOR,
		},
		{
			label: "the host it used last, of the two it has used",
			recents: [CURSOR, LEGACY],
			expected: CURSOR,
		},
		{
			label: "the legacy host it used last",
			recents: [LEGACY, CURSOR],
			expected: LEGACY,
		},
	])("reopens the workspace on $label", async ({ recents, expected }) => {
		expect(await openFromSidebar(recents)).toBe(expected);
	});

	it("reopens a multi-root workspace on the host its file used", async () => {
		expect(
			await openFromSidebar([LEGACY], {
				path: "/home/foo/project.code-workspace",
				kind: "workspaceFile",
			}),
		).toBe(LEGACY);
	});

	it("reuses the host of a directory the agent supplies", async () => {
		expect(await openFromLink([LEGACY], { expanded_directory: FOLDER })).toBe(
			LEGACY,
		);
	});

	it("does not ask between one folder recorded on both hosts", async () => {
		expect(await openFromLink([CURSOR, LEGACY])).toBe(CURSOR);
		expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
	});
});

describe("opening a workspace that is open in another window", () => {
	const TARGET = vscode.Uri.from({
		scheme: "vscode-remote",
		authority: CURSOR,
		path: FOLDER,
	}).toString();
	const LOCAL_FOLDERS = [{ uri: vscode.Uri.file("/local") }];
	const CLOSE_WINDOW = "workbench.action.closeWindow";

	beforeEach(() => {
		vi.clearAllMocks();
		useEditor("cursor");
		vi.mocked(vscode.extensions.getExtension).mockReturnValue({
			id: "anysphere.remote-ssh",
		} as vscode.Extension<unknown>);
	});

	async function openFromWindow({
		folders = [],
		textDocuments = [],
		workspaceUri,
		choice,
	}: {
		folders?: unknown[];
		textDocuments?: unknown[];
		workspaceUri?: string;
		choice?: string;
	}): Promise<void> {
		const previous = { ...vscode.workspace };
		Object.assign(vscode.workspace, {
			workspaceFolders: folders,
			textDocuments,
		});
		onTestFinished(() => {
			Object.assign(vscode.workspace, previous);
		});
		vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(
			choice as never,
		);
		const pong = { type: "pong", id: "1", sessionId: "other", workspaceUri };
		const sendPing = vi.fn().mockResolvedValue(pong);
		await openFromSidebar([CURSOR], {
			services: { getDuplicateWorkspaceIpc: { sendPing } },
		});
	}

	it.each([
		{ label: "this window when it has no folder", folders: [], reuse: true },
		{
			label: "a new window when this one has a folder",
			folders: LOCAL_FOLDERS,
			reuse: false,
		},
	])("opens without a folder in $label", async ({ folders, reuse }) => {
		await openFromWindow({ folders, choice: "Open Without Folder" });

		await vi.waitFor(() =>
			expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
				"vscode.newWindow",
				{ remoteAuthority: CURSOR, reuseWindow: reuse },
			),
		);
	});

	it("closes this empty window once the user confirms", async () => {
		await openFromWindow({ workspaceUri: TARGET, choice: "Close Window" });

		await vi.waitFor(() =>
			expect(vscode.commands.executeCommand).toHaveBeenCalledWith(CLOSE_WINDOW),
		);
		expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
			"This folder is already open in another window.",
			expect.objectContaining({ modal: true }),
			"Close Window",
		);
	});

	it("keeps this empty window when the user dismisses the prompt", async () => {
		await openFromWindow({ workspaceUri: TARGET });

		await vi.waitFor(() =>
			expect(vscode.window.showInformationMessage).toHaveBeenCalled(),
		);
		expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(
			CLOSE_WINDOW,
		);
	});

	it.each([
		{ label: "the other window is an older version", state: {} },
		{
			label: "the other window has another folder",
			state: { workspaceUri: `${TARGET}-other` },
		},
		{
			label: "this window has a folder",
			state: { workspaceUri: TARGET, folders: LOCAL_FOLDERS },
		},
		{
			label: "this window has unsaved changes",
			state: { workspaceUri: TARGET, textDocuments: [{ isDirty: true }] },
		},
	])("keeps this window and offers choices when $label", async ({ state }) => {
		await openFromWindow(state);

		await vi.waitFor(() =>
			expect(vscode.window.showInformationMessage).toHaveBeenCalled(),
		);
		expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(
			CLOSE_WINDOW,
		);
	});
});
