import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { ConnectionFailurePrompt } from "@/connectionFailure/connectionFailurePrompt";
import { MementoManager } from "@/storage/mementoManager";

import {
	createMockLogger,
	flushPromises,
	InMemoryMemento,
} from "../../mocks/testHelpers";

const HOSTNAME = "example.com";
const AUTHORITY = `ssh-remote+coder-vscode.${HOSTNAME}--alice--dev`;
const CREATE_BUNDLE = "Create Support Bundle";
const FAILED =
	"The connection to alice/dev failed. Create a support bundle to capture diagnostics?";
/** `stat` of the remote root, which resolves once VS Code connects. */
const REMOTE_ROOT: vscode.FileStat = {
	type: vscode.FileType.Directory,
	ctime: 0,
	mtime: 0,
	size: 0,
};
const PREVIOUSLY_FAILED =
	"The previous connection to alice/dev failed. Create a support bundle to capture diagnostics?";

function setup() {
	const mementoManager = new MementoManager(new InMemoryMemento());
	const getBuildInfo = vi.fn().mockResolvedValue({});
	/** A prompt in a newly activated window. */
	const activate = () =>
		new ConnectionFailurePrompt({
			safeHostname: HOSTNAME,
			remoteAuthority: AUTHORITY,
			workspaceName: "alice/dev",
			client: { getBuildInfo },
			mementoManager,
			logger: createMockLogger(),
		});
	return { mementoManager, getBuildInfo, activate };
}

function prompts(): unknown[][] {
	return vi.mocked(vscode.window.showErrorMessage).mock.calls;
}

describe("ConnectionFailurePrompt", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		vi.mocked(vscode.window.showErrorMessage).mockResolvedValue(undefined);
		// The next window connects.
		vi.mocked(vscode.workspace.fs.stat).mockResolvedValue(REMOTE_ROOT);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("creates a support bundle and stops offering it", async () => {
		vi.mocked(vscode.window.showErrorMessage).mockResolvedValue(
			CREATE_BUNDLE as never,
		);
		vi.mocked(vscode.commands.executeCommand).mockResolvedValue("deployment");
		const { activate } = setup();

		await activate().offerForFailure();
		await flushPromises();
		await activate().offerForPreviousFailure();

		expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
			"coder.supportBundle",
		);
		expect(prompts()).toEqual([[FAILED, CREATE_BUNDLE]]);
	});

	interface UnsavedBundle {
		name: string;
		answer: () => Promise<unknown>;
		bundleResult?: unknown;
	}
	it.each<UnsavedBundle>([
		{
			name: "the window reloads before the user answers",
			answer: () => new Promise(() => undefined),
		},
		{
			name: "creating the bundle fails",
			answer: () => Promise.resolve(CREATE_BUNDLE),
		},
		{
			name: "only a local-only bundle was saved",
			answer: () => Promise.resolve(CREATE_BUNDLE),
			bundleResult: "local_only",
		},
	])(
		"offers the bundle on the next connection when $name",
		async ({ answer, bundleResult }) => {
			vi.mocked(vscode.window.showErrorMessage).mockReturnValueOnce(
				answer() as never,
			);
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(bundleResult);
			const { activate } = setup();
			await activate().offerForFailure();
			await flushPromises();

			await activate().offerForPreviousFailure();

			expect(prompts()).toEqual([
				[FAILED, CREATE_BUNDLE],
				[PREVIOUSLY_FAILED, CREATE_BUNDLE],
			]);
		},
	);

	it("waits for the next connection when the deployment is unreachable", async () => {
		const { getBuildInfo, activate } = setup();
		getBuildInfo.mockRejectedValueOnce(new Error("getaddrinfo ENOTFOUND"));

		await activate().offerForFailure();
		expect(prompts()).toEqual([]);
		await activate().offerForPreviousFailure();

		expect(prompts()).toEqual([[PREVIOUSLY_FAILED, CREATE_BUNDLE]]);
	});

	it("offers a previous failure only after VS Code connects", async () => {
		let connect = (): void => undefined;
		vi.mocked(vscode.workspace.fs.stat).mockReturnValue(
			new Promise((resolve) => {
				connect = () => resolve(REMOTE_ROOT);
			}),
		);
		const { mementoManager, activate } = setup();
		await mementoManager.setConnectionFailure(HOSTNAME, AUTHORITY);

		const offered = activate().offerForPreviousFailure();
		await flushPromises();
		expect(prompts()).toEqual([]);
		connect();
		await offered;

		expect(prompts()).toEqual([[PREVIOUSLY_FAILED, CREATE_BUNDLE]]);
	});

	it("does not offer a previous failure when the connection fails", async () => {
		vi.mocked(vscode.workspace.fs.stat).mockRejectedValue(
			new Error("ENOPRO: No file system provider found"),
		);
		const { mementoManager, activate } = setup();
		await mementoManager.setConnectionFailure(HOSTNAME, AUTHORITY);

		await activate().offerForPreviousFailure();

		expect(prompts()).toEqual([]);
	});

	it("stops offering the bundle a day after the failure", async () => {
		const { mementoManager, activate } = setup();
		await mementoManager.setConnectionFailure(HOSTNAME, AUTHORITY);
		vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);

		await activate().offerForPreviousFailure();

		expect(prompts()).toEqual([]);
	});
});
