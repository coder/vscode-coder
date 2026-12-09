import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as vscode from "vscode";

import { DuplicateWorkspaceIpc } from "@/workspace/duplicateWorkspaceIpc";

import {
	InMemorySecretStorage,
	createMockLogger,
} from "../../mocks/testHelpers";

const EMPTY_WINDOW = { workspaceFile: undefined, workspaceFolders: undefined };

function makeIpcPair() {
	const secrets = new InMemorySecretStorage();
	return {
		secrets,
		sender: new DuplicateWorkspaceIpc(secrets, createMockLogger()),
		receiver: new DuplicateWorkspaceIpc(secrets, createMockLogger()),
	};
}

describe("DuplicateWorkspaceIpc", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	const uri = (path: string) =>
		vscode.Uri.from({ scheme: "vscode-remote", authority: "a", path });
	const folders = (...paths: string[]) =>
		paths.map((path, index) => ({ uri: uri(path), name: path, index }));
	const file = uri("/x.code-workspace");

	it.each([
		{
			label: "the workspace file",
			opened: { workspaceFile: file, workspaceFolders: folders("/x") },
			workspaceUri: file.toString(),
		},
		{
			label: "the single folder",
			opened: { workspaceFile: undefined, workspaceFolders: folders("/x") },
			workspaceUri: uri("/x").toString(),
		},
		{
			label: "no workspace for several folders without a file",
			opened: {
				workspaceFile: undefined,
				workspaceFolders: folders("/x", "/y"),
			},
			workspaceUri: undefined,
		},
		{
			label: "no workspace for an empty window",
			opened: EMPTY_WINDOW,
			workspaceUri: undefined,
		},
	])("answers a PING with $label", async ({ opened, workspaceUri }) => {
		const { sender, receiver } = makeIpcPair();
		receiver.onRequest(async (msg) => {
			if (msg.type === "ping") {
				await receiver.sendPong(msg.id, "session-abc", opened);
			}
		});

		const promise = sender.sendPing("ssh-remote+my-host", 2000);
		await vi.advanceTimersByTimeAsync(50);

		const pong = await promise;
		expect(pong?.sessionId).toBe("session-abc");
		expect(pong?.workspaceUri).toBe(workspaceUri);
	});

	it("resolves to undefined when no window answers within the timeout", async () => {
		const { sender } = makeIpcPair();
		const promise = sender.sendPing("ssh-remote+my-host", 100);
		await vi.advanceTimersByTimeAsync(150);

		expect(await promise).toBeUndefined();
	});

	it("supports the full ping → pong → duplicate round trip", async () => {
		const { secrets, sender } = makeIpcPair();
		const duplicateReceived = vi.fn();

		const peer = new DuplicateWorkspaceIpc(secrets, createMockLogger());
		peer.onRequest(async (msg) => {
			if (msg.type === "ping" && msg.authority === "ssh-remote+host") {
				await peer.sendPong(msg.id, "win-a", EMPTY_WINDOW);
			} else if (msg.type === "duplicate" && msg.targetSessionId === "win-a") {
				duplicateReceived();
			}
		});

		const promise = sender.sendPing("ssh-remote+host", 2000);
		await vi.advanceTimersByTimeAsync(50);
		const pong = await promise;
		expect(pong).toMatchObject({ sessionId: "win-a" });

		await sender.sendDuplicate("win-a");
		await vi.advanceTimersByTimeAsync(10);
		expect(duplicateReceived).toHaveBeenCalledOnce();
	});
});
