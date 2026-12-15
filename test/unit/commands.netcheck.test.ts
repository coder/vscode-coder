import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { toSafeHost } from "@/common/url";

import { createTestCoderApi } from "../mocks/coderApi";
import { createTestCommands } from "../mocks/commands";
import { createTelemetryHarness } from "../mocks/telemetry";
import { MockUserInteraction } from "../mocks/testHelpers";

vi.mock("@/workspace/workspacesProvider", () => ({
	AgentTreeItem: class {},
	WorkspaceTreeItem: class {},
}));

function setup(options: { extensionBaseUrl?: string } = {}) {
	vi.clearAllMocks();
	new MockUserInteraction();
	const { sink, service } = createTelemetryHarness();

	const commands = createTestCommands({
		baseUrl: options.extensionBaseUrl,
		services: { getTelemetryService: service },
	});

	return { commands, sink };
}

/** Capture the progress title and end the run early so the CLI never executes. */
function captureProgressTitle(): () => string | undefined {
	let title: string | undefined;
	vi.mocked(vscode.window.withProgress).mockImplementation((opts) => {
		title = (opts as { title?: string }).title;
		return Promise.resolve({ ok: false, cancelled: true });
	});
	return () => title;
}

describe("Commands.netcheck", () => {
	it("reports not-logged-in and skips the CLI when no client has a base URL", async () => {
		const { commands, sink } = setup({ extensionBaseUrl: undefined });

		await commands.netcheck();

		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
			"You are not logged in",
		);
		expect(vscode.window.withProgress).not.toHaveBeenCalled();
		expect(
			sink.expectOne("command.diagnostic.completed").properties,
		).toMatchObject({ command: "netcheck", "error.type": "error" });
	});

	it("derives the host from the extension client when there is no remote workspace", async () => {
		const { commands } = setup({ extensionBaseUrl: "https://ext.coder.test" });
		const title = captureProgressTitle();

		await commands.netcheck();

		expect(title()).toContain(toSafeHost("https://ext.coder.test"));
	});

	it("prefers the remote workspace client over the extension client", async () => {
		const { commands } = setup({ extensionBaseUrl: "https://ext.coder.test" });
		commands.remoteWorkspaceClient = createTestCoderApi({
			baseUrl: "https://remote.coder.test",
		});
		const title = captureProgressTitle();

		await commands.netcheck();

		expect(title()).toContain(toSafeHost("https://remote.coder.test"));
	});
});
