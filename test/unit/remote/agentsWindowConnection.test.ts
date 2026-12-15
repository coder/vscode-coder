import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { prepareAgentsWindowConnection } from "@/remote/agentsWindowConnection";
import { type Compatibility, ConnectionSetup } from "@/remote/connectionSetup";
import { WorkspaceStartCancelledError } from "@/remote/workspaceStateMachine";
import { MementoManager } from "@/storage/mementoManager";
import { PathResolver } from "@/storage/pathResolver";

import { agent, workspace } from "@repo/mocks";

import { createTestCoderApi } from "../../mocks/coderApi";
import { createMockServiceContainer } from "../../mocks/serviceContainer";
import {
	InMemoryMemento,
	MockConfigurationProvider,
	MockContextManager,
	MockEventStream,
	MockProgressReporter,
	MockStatusBarItem,
} from "../../mocks/testHelpers";

import type { ServerSentEvent } from "coder/site/src/api/typesGenerated";

import type { CliManager } from "@/cli/cliManager";

const baseUrl = "https://dev.coder.com";

function setup() {
	new MockConfigurationProvider();
	const progress = new MockProgressReporter();
	const status = new MockStatusBarItem();
	const contextManager = new MockContextManager();
	contextManager.set("coder.workspace.updatable", true);
	const stream = new MockEventStream<ServerSentEvent>();
	const client = createTestCoderApi({
		baseUrl,
		overrides: { watchWorkspace: vi.fn().mockResolvedValue(stream) },
	});
	const configure = vi.fn();
	const serviceContainer = createMockServiceContainer({
		contextManager,
		cliManager: {
			configure,
			fetchBinary: vi.fn().mockResolvedValue("/bin/coder"),
		} as unknown as CliManager,
		pathResolver: new PathResolver("/mock/global", "/mock/log"),
		mementoManager: new MementoManager(new InMemoryMemento()),
	});
	const connectionSetup = new ConnectionSetup(
		serviceContainer,
		vscode.ExtensionMode.Production,
	);
	const capabilities: Compatibility = {
		serverFeatures: {
			tasks: false,
			onSuccessBuild: true,
			customSessionAppNames: true,
		},
		cliAuth: {
			store: "cli",
			url: baseUrl,
			useKeyring: false,
			refuseRedirects: false,
		},
		sessionApp: "vscode",
	};
	const compatibility = vi
		.spyOn(connectionSetup, "checkCompatibility")
		.mockResolvedValue(capabilities);
	const write = vi
		.spyOn(connectionSetup, "writeSshConfig")
		.mockResolvedValue({});
	const abort = new AbortController();
	const options = {
		client,
		baseUrl,
		connectionSetup,
		serviceContainer,
		remoteAuthority: "ssh-remote+coder-vscode.dev.coder.com--foo--bar.main",
		workspace: workspace({ owner_name: "foo", name: "bar", agents: [agent()] }),
		signal: abort.signal,
		trace: {
			phase: <T>(_name: string, fn: () => Promise<T>) => fn(),
		},
	};
	return {
		options,
		progress,
		status,
		contextManager,
		stream,
		configure,
		compatibility,
		capabilities,
		write,
		abort,
	};
}

describe("prepareAgentsWindowConnection", () => {
	it("waits for the requested agent without changing the editor workspace's update UI", async () => {
		const { options, progress, status, contextManager, stream, write } =
			setup();
		const initial = workspace({ agents: [agent({ status: "connecting" })] });
		const pending = prepareAgentsWindowConnection({
			...options,
			workspace: initial,
		});
		await vi.waitFor(() =>
			expect(progress.getProgressReports()).not.toHaveLength(0),
		);
		expect(write).not.toHaveBeenCalled();
		stream.pushMessage({ type: "data", data: options.workspace });
		expect((await pending).workspace).toEqual(options.workspace);
		expect(contextManager.get("coder.workspace.updatable")).toBe(true);
		expect(status.hide).not.toHaveBeenCalled();
		expect(stream.close).toHaveBeenCalledOnce();
		expect(write).toHaveBeenCalledWith(
			expect.objectContaining({ configFile: undefined, sshPath: undefined }),
		);
	});

	it("does not configure the CLI if the session changes during compatibility checks", async () => {
		const { options, configure, compatibility, capabilities, abort } = setup();
		const deferred = Promise.withResolvers<Compatibility>();
		compatibility.mockReturnValueOnce(deferred.promise);
		const pending = prepareAgentsWindowConnection(options);
		await vi.waitFor(() => expect(compatibility).toHaveBeenCalledOnce());
		options.client.setCredentials("https://other.example.com", "other");
		abort.abort();
		deferred.resolve(capabilities);
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(configure).not.toHaveBeenCalled();
	});

	it("closes the watch immediately on sign-out even without another workspace event", async () => {
		const { options, progress, stream, abort, write } = setup();
		const pending = prepareAgentsWindowConnection({
			...options,
			workspace: workspace({ agents: [agent({ status: "connecting" })] }),
		});
		await vi.waitFor(() =>
			expect(progress.getProgressReports()).not.toHaveLength(0),
		);
		abort.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(stream.close).toHaveBeenCalledOnce();
		expect(write).not.toHaveBeenCalled();
	});

	it("prompts before starting and closes the watch on dismissal", async () => {
		const { options, stream, write } = setup();
		vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(
			undefined,
		);
		const stopped = workspace({ latest_build: { status: "stopped" } });
		await expect(
			prepareAgentsWindowConnection({ ...options, workspace: stopped }),
		).rejects.toThrow(WorkspaceStartCancelledError);
		expect(stream.close).toHaveBeenCalledOnce();
		expect(write).not.toHaveBeenCalled();
	});
});
