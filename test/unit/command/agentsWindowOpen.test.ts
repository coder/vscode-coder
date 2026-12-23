import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { openInAgentsWindow } from "@/command/agentsWindowOpen";
import { WorkspaceOpenTelemetry } from "@/instrumentation/workspaceOpen";
import { type Compatibility, ConnectionSetup } from "@/remote/connectionSetup";
import { MementoManager } from "@/storage/mementoManager";
import { PathResolver } from "@/storage/pathResolver";

import { agent, workspace } from "@repo/mocks";

import { createTestCoderApi } from "../../mocks/coderApi";
import { createMockServiceContainer } from "../../mocks/serviceContainer";
import { createTelemetryHarness } from "../../mocks/telemetry";
import {
	InMemoryMemento,
	MockConfigurationProvider,
	MockContextManager,
	MockEventStream,
	MockProgressReporter,
	mockRecentlyOpened,
	TestSessionStore,
} from "../../mocks/testHelpers";

import type {
	ServerSentEvent,
	Workspace,
	WorkspaceAgent,
} from "coder/site/src/api/typesGenerated";

import type { CliManager } from "@/cli/cliManager";
import type { WorkspaceUpdatePanelFactory } from "@/webviews/workspaceUpdate/workspaceUpdatePanelFactory";

const BASE_URL = "https://dev.coder.com";
const AUTHORITY = "ssh-remote+coder-vscode.dev.coder.com--foo--bar.main";
const FOLDER = "/home/foo/project";

const COMPATIBILITY: Compatibility = {
	serverFeatures: {
		tasks: false,
		onSuccessBuild: true,
		customSessionAppNames: true,
	},
	cliAuth: {
		store: "cli",
		url: BASE_URL,
		useKeyring: false,
		refuseRedirects: false,
	},
	sessionApp: "vscode",
};

function fooBarWorkspace(
	agentProps: Partial<WorkspaceAgent> = {},
	props: Parameters<typeof workspace>[0] = {},
): Workspace {
	return workspace({
		owner_name: "foo",
		name: "bar",
		agents: [agent({ name: "main", ...agentProps })],
		...props,
	});
}

function setup(picked: Workspace, recents: string[] = []) {
	new MockConfigurationProvider();
	new MockProgressReporter();
	mockRecentlyOpened(recents, FOLDER);
	const session = new TestSessionStore();
	const stream = new MockEventStream<ServerSentEvent>();
	const client = createTestCoderApi({
		baseUrl: BASE_URL,
		overrides: { watchWorkspace: vi.fn().mockResolvedValue(stream) },
	});
	const configure = vi.fn();
	const { sink, service } = createTelemetryHarness();
	const services = createMockServiceContainer({
		telemetry: service,
		contextManager: new MockContextManager(),
		cliManager: {
			configure,
			fetchBinary: vi.fn().mockResolvedValue("/bin/coder"),
		} as unknown as CliManager,
		pathResolver: new PathResolver("/mock/global", "/mock/log"),
		mementoManager: new MementoManager(new InMemoryMemento()),
		workspaceUpdatePanelFactory: {} as WorkspaceUpdatePanelFactory,
	});
	const connectionSetup = new ConnectionSetup(
		services,
		vscode.ExtensionMode.Production,
	);
	const compatibility = vi
		.spyOn(connectionSetup, "checkCompatibility")
		.mockResolvedValue(COMPATIBILITY);
	const write = vi
		.spyOn(connectionSetup, "writeSshConfig")
		.mockResolvedValue({});
	const picker = {
		selectForOpen: vi.fn().mockResolvedValue({
			workspace: picked,
			agent: picked.latest_build.resources[0].agents![0],
		}),
	};
	const openers = {
		picker,
		telemetry: new WorkspaceOpenTelemetry(service),
		connectionSetup,
	};
	const open = async () => {
		const opened = await openInAgentsWindow(services, client, session, openers);
		const [event] = sink.eventsNamed("workspace.open");
		return { opened, event };
	};
	return { open, session, stream, configure, compatibility, write };
}

function agentsWindowCall(): unknown {
	return vi
		.mocked(vscode.commands.executeCommand)
		.mock.calls.find(
			([command]) => command === "workbench.action.openAgentsWindow",
		)?.[1];
}

describe("openInAgentsWindow", () => {
	beforeEach(() => vi.clearAllMocks());

	it("writes ~/.ssh/config and opens the template's directory", async () => {
		const { open, write } = setup(
			fooBarWorkspace({ expanded_directory: FOLDER }),
		);

		const { opened, event } = await open();

		expect(opened).toBe(true);
		expect(write).toHaveBeenCalledWith(
			expect.objectContaining({ configFile: undefined, sshPath: undefined }),
		);
		expect(agentsWindowCall()).toEqual({
			folderUri: expect.objectContaining({
				scheme: "vscode-remote",
				authority: AUTHORITY,
				path: FOLDER,
			}),
			reveal: "new",
		});
		expect(event.properties).toMatchObject({
			result: "success",
			source: "agents_window",
			handoff: "folder",
		});
	});

	it("falls back to the folder last opened on the workspace", async () => {
		const { open } = setup(fooBarWorkspace(), [AUTHORITY]);

		await open();

		expect(agentsWindowCall()).toMatchObject({
			folderUri: expect.objectContaining({ path: FOLDER }),
		});
	});

	it("explains a missing folder instead of opening", async () => {
		const { open } = setup(fooBarWorkspace());

		const { opened, event } = await open();

		expect(opened).toBe(false);
		expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
			expect.stringContaining("foo/bar"),
		);
		expect(agentsWindowCall()).toBeUndefined();
		expect(event.properties).toMatchObject({
			result: "aborted",
			abort_stage: "no_folder",
		});
	});

	it("never configures the CLI after the session changes", async () => {
		const { open, session, configure, compatibility, write } = setup(
			fooBarWorkspace({ expanded_directory: FOLDER }),
		);
		const deferred = Promise.withResolvers<Compatibility>();
		compatibility.mockReturnValueOnce(deferred.promise);

		const pending = open();
		await vi.waitFor(() => expect(compatibility).toHaveBeenCalledOnce());
		session.signOut();
		deferred.resolve(COMPATIBILITY);
		const { opened, event } = await pending;

		expect(opened).toBe(false);
		expect(configure).not.toHaveBeenCalled();
		expect(write).not.toHaveBeenCalled();
		expect(agentsWindowCall()).toBeUndefined();
		expect(event.properties).toMatchObject({
			result: "aborted",
			abort_stage: "session_changed",
		});
	});

	it("closes the watch when the start prompt is dismissed", async () => {
		const { open, stream, write } = setup(
			fooBarWorkspace({}, { latest_build: { status: "stopped" } }),
		);
		vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(
			undefined,
		);

		const { opened, event } = await open();

		expect(opened).toBe(false);
		expect(stream.close).toHaveBeenCalledOnce();
		expect(write).not.toHaveBeenCalled();
		expect(event.properties).toMatchObject({
			result: "aborted",
			abort_stage: "start_prompt",
		});
	});
});
