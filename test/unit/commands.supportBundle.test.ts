import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as vscode from "vscode";

import * as cliExec from "@/cli/cliExec";
import {
	AgentTreeItem,
	WorkspaceTreeItem,
} from "@/workspace/workspacesProvider";

import { agent, resource, workspace } from "@repo/mocks";

import { createTestCoderApi } from "../mocks/coderApi";
import { createTestCommands } from "../mocks/commands";
import { createMockLogger } from "../mocks/testHelpers";

import {
	CLI_ENTRY,
	LOCAL_PROMPT,
	setupSupportBundle,
} from "./supportBundle/supportBundleHarness";

import type { Workspace } from "coder/site/src/api/typesGenerated";

import type { CoderApi } from "@/api/coderApi";
import type { Commands } from "@/commands";

vi.mock("@/cli/cliExec", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/cli/cliExec")>()),
	version: vi.fn(),
	supportBundle: vi.fn(),
}));

const TEST_WORKSPACE = workspace({
	owner_name: "owner",
	name: "ws",
	latest_build: {
		status: "running",
		resources: [
			resource({
				agents: [
					agent({ id: "agent-main", name: "main" }),
					agent({ id: "agent-dev", name: "dev" }),
				],
			}),
		],
	},
});
const LIVE_AUTHORITY = "ssh-remote+coder-vscode.example--owner--ws.main";
// Remote-SSH install paths per SSH host, so the server log globs the CLI
// receives show which remote authority the command resolved.
const INSTALL_PATHS = {
	"coder-vscode.coder.test--owner--ws.dev": "/srv/dev",
	"coder-vscode.coder.test--owner--ws.main": "/srv/main",
	"coder-vscode.example--owner--ws.main": "/srv/live",
};

async function setup(
	options: { authenticated?: boolean; latest?: Workspace } = {},
) {
	const harness = await setupSupportBundle({
		"remote.SSH.serverInstallPath": INSTALL_PATHS,
	});
	vi.mocked(cliExec.version).mockResolvedValue("v2.36.0");
	await useEditorInstall(harness.dir);
	setRemoteAuthority(undefined);

	const logger = createMockLogger();
	const getWorkspace = vi.fn(() =>
		Promise.resolve(options.latest ?? TEST_WORKSPACE),
	);
	const getWorkspaces = vi.fn<CoderApi["getWorkspaces"]>();
	const commands = createTestCommands({
		baseUrl: "https://coder.test",
		client: { getWorkspace, getWorkspaces },
		deploymentManager: {
			isAuthenticated: () => options.authenticated ?? true,
		},
		services: {
			getLogger: logger,
			getTelemetryService: harness.telemetryService,
			getCliManager: {
				locateBinary: () => Promise.resolve("/bin/coder"),
				configure: () => Promise.resolve(),
			},
			getPathResolver: {
				getGlobalConfigDir: () => path.join(harness.dir, "cfg"),
				getProxyLogPath: () => harness.logSources.proxyLogDir,
				getCodeLogDir: () => path.join(harness.dir, "code"),
				getTelemetryPath: () => path.join(harness.dir, "telemetry"),
			},
		},
	});

	return {
		...harness,
		commands,
		getWorkspace,
		getWorkspaces,
		logger,
		connect: (agentName: string) => {
			commands.workspace = TEST_WORKSPACE;
			commands.agent = agent({ name: agentName });
			commands.remoteWorkspaceClient = createTestCoderApi({
				baseUrl: "https://coder.test",
			});
			setRemoteAuthority(LIVE_AUTHORITY);
		},
		/** The workspace, agent and first server log glob the CLI received. */
		cliTarget: () => {
			const [, workspaceId, cliOptions] =
				vi.mocked(cliExec.supportBundle).mock.lastCall ?? [];
			return {
				workspaceId,
				agentName: cliOptions?.agentName,
				serverLogs: cliOptions?.workspaceFiles?.[0],
			};
		},
	};
}

/** A Remote-SSH editor whose server data folder is `.vscode-server`. */
async function useEditorInstall(appRoot: string): Promise<void> {
	await fs.writeFile(
		path.join(appRoot, "product.json"),
		JSON.stringify({ serverDataFolderName: ".vscode-server" }),
	);
	const env = vscode.env as { appRoot: string };
	const previous = env.appRoot;
	env.appRoot = appRoot;
	onTestFinished(() => {
		env.appRoot = previous;
	});
	vi.mocked(vscode.extensions.getExtension).mockImplementation(
		(id) =>
			(id === "ms-vscode-remote.remote-ssh" ? { id } : undefined) as
				| vscode.Extension<unknown>
				| undefined,
	);
}

function setRemoteAuthority(value: string | undefined): void {
	(vscode.env as { remoteAuthority?: string }).remoteAuthority = value;
}

function agentItem(agentName: string): AgentTreeItem {
	return new AgentTreeItem(
		agent({ id: `agent-${agentName}`, name: agentName }),
		TEST_WORKSPACE,
	);
}

describe("Commands.supportBundle", () => {
	interface TargetCase {
		name: string;
		run: (commands: Commands) => Promise<unknown>;
		connectedAgent?: string;
		authenticated?: boolean;
		latest?: Workspace;
		agentName: string | undefined;
		serverPath: string;
	}
	it.each<TargetCase>([
		{
			name: "a sidebar agent",
			run: (commands) => commands.supportBundle(agentItem("dev")),
			agentName: "dev",
			serverPath: "/srv/dev",
		},
		{
			name: "a disconnected sidebar agent",
			run: (commands) => commands.supportBundle(agentItem("dev")),
			latest: workspace({
				...TEST_WORKSPACE,
				agents: [
					agent({ id: "agent-dev", name: "dev", status: "disconnected" }),
				],
			}),
			agentName: "dev",
			serverPath: "/srv/dev",
		},
		{
			name: "a sidebar workspace, using its first agent's server",
			run: (commands) =>
				commands.supportBundle(new WorkspaceTreeItem(TEST_WORKSPACE, false)),
			agentName: undefined,
			serverPath: "/srv/main",
		},
		{
			name: "a sidebar agent over the active connection",
			run: (commands) => commands.supportBundle(agentItem("dev")),
			connectedAgent: "main",
			agentName: "dev",
			serverPath: "/srv/dev",
		},
		{
			name: "the active connection",
			run: (commands) => commands.supportBundle(),
			connectedAgent: "main",
			agentName: "main",
			serverPath: "/srv/live",
		},
		{
			name: "the active connection while signed out",
			run: (commands) => commands.supportBundle(),
			connectedAgent: "main",
			authenticated: false,
			agentName: "main",
			serverPath: "/srv/live",
		},
	])(
		"bundles deployment diagnostics for $name",
		async ({ run, connectedAgent, authenticated, latest, ...expected }) => {
			const { commands, connect, cliTarget, bundleEntries, logger } =
				await setup({ authenticated, latest });
			if (connectedAgent) {
				connect(connectedAgent);
			}

			await expect(run(commands)).resolves.toBe("deployment");

			expect(cliTarget()).toEqual({
				workspaceId: "owner/ws",
				agentName: expected.agentName,
				serverLogs: `${expected.serverPath}/.vscode-server/data/logs/**/*.log`,
			});
			await expect(bundleEntries()).resolves.toContain(CLI_ENTRY);
			// Retained so a later connection-failure flush still replays them.
			expect(logger.flush).toHaveBeenCalledWith("support_bundle", {
				retain: true,
			});
		},
	);

	it("skips an agent the workspace no longer has", async () => {
		const { commands, modalPrompts, bundleEvent } = await setup();

		await expect(
			commands.supportBundle(agentItem("gone")),
		).resolves.toBeUndefined();

		expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
			"owner/ws's selected agent is no longer available. Refresh and try again.",
		);
		expect(modalPrompts()).toEqual([]);
		expect(bundleEvent()).toMatchObject({
			abort_stage: "unavailable",
			result: "aborted",
		});
	});

	interface LocalOnlyCase {
		name: string;
		authenticated: boolean;
		lookupError?: Error;
		reason: string;
		detail: string;
	}
	it.each<LocalOnlyCase>([
		{
			name: "signed out",
			authenticated: false,
			reason: "signed_out",
			detail: "You are not signed in to a Coder deployment.",
		},
		{
			name: "the workspace lookup fails",
			authenticated: true,
			lookupError: new Error("getaddrinfo ENOTFOUND"),
			reason: "workspace_lookup_error",
			detail: "Could not look up the workspace: getaddrinfo ENOTFOUND",
		},
	])(
		"offers a local-only bundle when $name",
		async ({ authenticated, lookupError, reason, detail }) => {
			const { commands, getWorkspace, promptDetail, bundleEvent } = await setup(
				{ authenticated },
			);
			if (lookupError) {
				getWorkspace.mockRejectedValueOnce(lookupError);
			}

			await expect(
				commands.supportBundle(lookupError ? agentItem("dev") : undefined),
			).resolves.toBe("local_only");

			expect(promptDetail(LOCAL_PROMPT)?.split("\n")[0]).toBe(detail);
			expect(cliExec.supportBundle).not.toHaveBeenCalled();
			expect(bundleEvent()).toMatchObject({
				outcome: "local_only",
				local_only_reason: reason,
			});
		},
	);

	it("offers a local-only bundle when the picker cannot fetch workspaces", async () => {
		const { commands, getWorkspaces, promptDetail, bundleEvent } =
			await setup();
		getWorkspaces.mockRejectedValue(new Error("getaddrinfo ENOTFOUND"));
		const picker = mockWorkspacePicker();

		const bundle = commands.supportBundle();
		await vi.waitFor(() =>
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
				"Failed to fetch workspaces: getaddrinfo ENOTFOUND",
			),
		);
		picker.hide();

		await expect(bundle).resolves.toBe("local_only");
		expect(promptDetail(LOCAL_PROMPT)?.split("\n")[0]).toBe(
			"Could not fetch workspaces from the deployment.",
		);
		expect(bundleEvent()).toMatchObject({
			outcome: "local_only",
			local_only_reason: "workspace_fetch_error",
		});
	});
});

/** A workspace picker that searches once on show; `hide` closes it. */
function mockWorkspacePicker() {
	const changed = new vscode.EventEmitter<string>();
	const hidden = new vscode.EventEmitter<void>();
	const selected = new vscode.EventEmitter<readonly vscode.QuickPickItem[]>();
	const picker = {
		onDidChangeValue: changed.event,
		onDidHide: hidden.event,
		onDidChangeSelection: selected.event,
		show: () => changed.fire(""),
		dispose: () => undefined,
	};
	vi.mocked(vscode.window.createQuickPick).mockReturnValue(
		picker as vscode.QuickPick<vscode.QuickPickItem>,
	);
	return { hide: () => hidden.fire() };
}
