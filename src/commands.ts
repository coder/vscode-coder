import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as semver from "semver";
import * as vscode from "vscode";

import {
	agentDiagnostics,
	type AgentDiagnostic,
	type DashboardPage,
} from "@repo/shared";

import {
	extractAgents,
	findAgent,
	createWorkspaceIdentifier,
} from "./api/models";
import { getLatestVersionMessage } from "./api/workspace";
import * as cliExec from "./cli/cliExec";
import { runDiagnosticCli } from "./command/diagnosticFlow";
import { recentlyOpened, reusableAuthority } from "./command/workspaceFolders";
import {
	requireBaseUrl,
	type WorkspacePicker,
} from "./command/workspacePicker";
import { escapeNotificationLinks } from "./common/strings";
import { openInBrowser, toSafeHost } from "./common/url";
import { validateAgentName } from "./common/validation";
import { toError } from "./error/normalize";
import { type CliFeatureSet, cliFeatureSet } from "./featureSet";
import {
	AuthTelemetry,
	type AuthLoginOutcome,
	type AuthLogoutOutcome,
} from "./instrumentation/auth";
import {
	DiagnosticTelemetry,
	type DiagnosticTrace,
} from "./instrumentation/diagnostics";
import { WorkspaceOperationTelemetry } from "./instrumentation/workspace";
import {
	LegacyEditorId,
	currentEditorId,
	hostEditorId,
	parseRemoteAuthority,
	toRemoteAuthority,
} from "./remote/authority";
import {
	applySettingOverrides,
	getRecommendedSshSettings,
} from "./remote/sshOverrides";
import { isKeyringEnabled, resolveCliAuth } from "./settings/cli";
import {
	createLocalSupportBundle,
	createSupportBundle,
	type SupportBundleContext,
} from "./supportBundle/command";
import { runExportTelemetryCommand } from "./telemetry/export/command";
import { reportElapsedProgress, withProgress } from "./ui/progress";
import { maybeAskUrl } from "./ui/prompts";
import { vscodeProposed } from "./vscode/proposed";
import { parseNetcheckReport } from "./webviews/netcheck/types";
import { parseSpeedtestResult } from "./webviews/speedtest/types";

import type {
	Workspace,
	WorkspaceAgent,
} from "coder/site/src/api/typesGenerated";

import type { CoderApi } from "./api/coderApi";
import type { CliManager } from "./cli/cliManager";
import type { ServiceContainer } from "./container";
import type { DeploymentManager } from "./deployment/deploymentManager";
import type { WorkspacePickerErrorCategory } from "./instrumentation/workspaceOpen";
import type { Logger } from "./logging/logger";
import type { LoginCoordinator, LoginMethod } from "./login/loginCoordinator";
import type { MementoManager } from "./storage/mementoManager";
import type { PathResolver } from "./storage/pathResolver";
import type { SecretsManager, SessionAuth } from "./storage/secretsManager";
import type { SupportBundleKind } from "./supportBundle/types";
import type { TelemetryService } from "./telemetry/service";
import type { NetcheckPanelFactory } from "./webviews/netcheck/netcheckPanelFactory";
import type { SpeedtestPanelFactory } from "./webviews/speedtest/speedtestPanelFactory";
import type { OpenableTreeItem } from "./workspace/workspacesProvider";

const NO_SSH_CONFIG_MESSAGE =
	"No SSH config has been generated yet. It is written when you connect to a workspace.";

interface LoginArgs {
	readonly url?: string;
	readonly autoLogin?: boolean;
}

/** A workspace, and optionally the agent within it, that a command acts on. */
interface WorkspaceTarget {
	readonly workspace: Workspace;
	readonly agent?: WorkspaceAgent;
}

type WorkspaceResolution =
	| {
			readonly status: "selected";
			readonly agentName?: string;
			readonly client: CoderApi;
			readonly workspaceId: string;
			/** Authority for the workspace, live or reconstructed from metadata. */
			readonly remoteAuthority?: string;
	  }
	| { readonly status: "cancelled" }
	/** The target changed and can no longer run this. */
	| { readonly status: "unavailable" }
	| {
			readonly status: "failed";
			readonly category: WorkspacePickerErrorCategory;
	  };

type SelectedWorkspace = Extract<WorkspaceResolution, { status: "selected" }>;

const UPDATE_AND_RESTART_ACTION = "Update and Restart";

const DIAGNOSTIC_VERBS: Readonly<Record<AgentDiagnostic, string>> = {
	ping: "ping",
	speedTest: "run a speed test on",
	supportBundle: "create a support bundle for",
};

const DASHBOARD_PATHS: Readonly<Record<DashboardPage, string>> = {
	workspace: "",
	settings: "/settings",
	sharing: "/settings/sharing",
};

/** `owner/name.agent` for CLI commands that target one agent. */
function toAgentIdentifier(resolved: SelectedWorkspace): string {
	return resolved.agentName
		? `${resolved.workspaceId}.${validateAgentName(resolved.agentName)}`
		: resolved.workspaceId;
}

export class Commands {
	private readonly logger: Logger;
	private readonly pathResolver: PathResolver;
	private readonly mementoManager: MementoManager;
	private readonly secretsManager: SecretsManager;
	private readonly cliManager: CliManager;
	private readonly loginCoordinator: LoginCoordinator;
	private readonly speedtestPanelFactory: SpeedtestPanelFactory;
	private readonly netcheckPanelFactory: NetcheckPanelFactory;
	private readonly telemetryService: TelemetryService;
	private readonly authTelemetry: AuthTelemetry;
	private readonly diagnosticTelemetry: DiagnosticTelemetry;

	// These will only be populated when actively connected to a workspace and are
	// used in commands.  Because commands can be executed by the user, it is not
	// possible to pass in arguments, so we have to store the current workspace
	// and its client somewhere, separately from the current globally logged-in
	// client, since you can connect to workspaces not belonging to whatever you
	// are logged into (for convenience; otherwise the recents menu can be a pain
	// if you use multiple deployments).
	public workspace?: Workspace;
	public agent?: WorkspaceAgent;
	public workspaceLogPath?: string;
	public remoteWorkspaceClient?: CoderApi;

	public constructor(
		serviceContainer: ServiceContainer,
		private readonly extensionClient: CoderApi,
		private readonly deploymentManager: DeploymentManager,
		private readonly workspacePicker: Pick<WorkspacePicker, "pick">,
	) {
		this.telemetryService = serviceContainer.getTelemetryService();
		this.authTelemetry = new AuthTelemetry(this.telemetryService);
		this.diagnosticTelemetry = new DiagnosticTelemetry(this.telemetryService);
		this.logger = serviceContainer.getLogger();
		this.pathResolver = serviceContainer.getPathResolver();
		this.mementoManager = serviceContainer.getMementoManager();
		this.secretsManager = serviceContainer.getSecretsManager();
		this.cliManager = serviceContainer.getCliManager();
		this.loginCoordinator = serviceContainer.getLoginCoordinator();
		this.speedtestPanelFactory = serviceContainer.getSpeedtestPanelFactory();
		this.netcheckPanelFactory = serviceContainer.getNetcheckPanelFactory();
	}

	/**
	 * Get the remote workspace deployment URL, throwing if not connected.
	 */
	private requireRemoteBaseUrl(): string {
		const url = this.remoteWorkspaceClient?.getAxiosInstance().defaults.baseURL;
		if (!url) {
			throw new Error("No remote workspace connection");
		}
		return url;
	}

	/**
	 * Log into a deployment. If already authenticated, this is a no-op.
	 * If no URL is provided, shows a menu of recent URLs plus defaults.
	 */
	public async login(args?: LoginArgs): Promise<void> {
		if (this.deploymentManager.isAuthenticated()) {
			return;
		}
		await this.authTelemetry.traceLogin(
			args?.autoLogin ? "auto_login" : "command",
			(trace) => this.performLogin(args, trace.setMethod),
		);
	}

	private async performLogin(
		args: LoginArgs | undefined,
		setMethod: (method: LoginMethod) => void,
	): Promise<AuthLoginOutcome> {
		this.logger.debug("Logging in");

		const currentDeployment = await this.secretsManager.getCurrentDeployment();
		const url = await maybeAskUrl(
			this.mementoManager,
			args?.url,
			currentDeployment?.url,
		);
		if (!url) {
			return { success: false, reason: "no_url_provided" };
		}

		const safeHostname = toSafeHost(url);
		this.logger.debug("Using hostname", safeHostname);

		const result = await this.loginCoordinator.ensureLoggedIn({
			safeHostname,
			url,
			autoLogin: args?.autoLogin,
		});

		if (!result.success) {
			return result;
		}

		// Record the method eagerly so it is captured even if persistence throws.
		setMethod(result.method);
		await this.deploymentManager.setDeployment({
			url,
			safeHostname,
			token: result.token,
			user: result.user,
		});
		this.showWelcomeMessage(result.user.username);
		this.logger.debug("Login complete to deployment:", url);
		return { success: true, method: result.method };
	}

	private showWelcomeMessage(username: string): void {
		vscode.window
			.showInformationMessage(
				`Welcome to Coder, ${username}!`,
				{
					detail:
						"You can now use the Coder extension to manage your Coder instance.",
				},
				"Open Workspace",
			)
			.then((action) => {
				if (action === "Open Workspace") {
					vscode.commands.executeCommand("coder.open");
				}
			});
	}

	/**
	 * Run a speed test against a workspace and display the results in a new
	 * editor document.  Can be triggered from the sidebar or command palette.
	 */
	public async speedTest(target?: WorkspaceTarget): Promise<void> {
		await this.diagnosticTelemetry.trace("speed_test", (telemetry) =>
			this.runSpeedTest(target, telemetry),
		);
	}

	private async runSpeedTest(
		target: WorkspaceTarget | undefined,
		telemetry: DiagnosticTrace,
	): Promise<void> {
		const resolved = await this.resolveDiagnosticWorkspace(
			target,
			"speedTest",
			telemetry,
		);
		if (!resolved) {
			return;
		}

		const { client } = resolved;
		const agentId = toAgentIdentifier(resolved);

		const input = await vscode.window.showInputBox({
			title: "Speed Test Duration",
			prompt: "Duration in seconds",
			value: "5",
			validateInput: (value) => {
				const n = Number(value.trim());
				if (!value.trim() || !Number.isFinite(n) || n <= 0) {
					return "Please enter a positive number";
				}
				return undefined;
			},
		});
		if (input === undefined) {
			telemetry.abort("input");
			return;
		}
		const seconds = Number(input.trim());
		telemetry.setRequestedDuration(seconds);

		await runDiagnosticCli({
			telemetry,
			logger: this.logger,
			name: "Speed test",
			progressTitle: `Running speed test for ${agentId}`,
			exec: async ({ signal, progress }) => {
				progress.report({ message: "Connecting..." });
				const env = await this.resolveCliEnv(client);

				const stopProgress = reportElapsedProgress({
					progress,
					totalMs: seconds * 1000,
					format: (pct, elapsedMs) =>
						pct >= 100
							? "Collecting results..."
							: `${Math.floor(elapsedMs / 1000)}s / ${seconds}s`,
				});
				try {
					return await cliExec.speedtest(env, agentId, `${seconds}s`, signal);
				} finally {
					stopProgress();
				}
			},
			parseAndDisplay: (rawJson) => {
				const parsed = parseSpeedtestResult(rawJson);
				this.speedtestPanelFactory.show({
					result: parsed,
					rawJson,
					workspaceId: agentId,
				});
				// Record success after the panel shows, so a display failure is an
				// error rather than a contradictory success span.
				telemetry.succeedSpeedtest(parsed);
			},
		});
	}

	/**
	 * Run a network check against the current deployment and display the
	 * report in a webview panel.  Can be triggered from the sidebar or command
	 * palette.
	 */
	public async netcheck(): Promise<void> {
		await this.diagnosticTelemetry.trace("netcheck", (telemetry) =>
			this.runNetcheck(telemetry),
		);
	}

	private async runNetcheck(telemetry: DiagnosticTrace): Promise<void> {
		// Netcheck reports on the deployment as a whole, so unlike the other
		// diagnostics there is no workspace to resolve; prefer the deployment
		// the current remote workspace belongs to.
		const client = this.remoteWorkspaceClient ?? this.extensionClient;
		const baseUrl = client.getAxiosInstance().defaults.baseURL;
		if (!baseUrl) {
			telemetry.error();
			vscode.window.showErrorMessage("You are not logged in");
			return;
		}
		const host = toSafeHost(baseUrl);

		await runDiagnosticCli({
			telemetry,
			logger: this.logger,
			name: "Network check",
			progressTitle: `Running network check for ${host}`,
			exec: async ({ signal, progress }) => {
				progress.report({ message: "Resolving CLI..." });
				const env = await this.resolveCliEnv(client);
				progress.report({
					message: "Gathering network report. This may take a few seconds...",
				});
				return await cliExec.netcheck(env, signal);
			},
			parseAndDisplay: (rawJson) => {
				const report = parseNetcheckReport(rawJson);
				this.netcheckPanelFactory.show({ host, report }, rawJson);
				// Record success after the panel shows, so a display failure is an
				// error rather than a contradictory success span.
				telemetry.succeedNetcheck(report);
			},
		});
	}

	/** Returns the kind of bundle saved, or undefined if none was created. */
	public supportBundle(
		target?: WorkspaceTarget,
	): Promise<SupportBundleKind | undefined> {
		return this.diagnosticTelemetry.trace("support_bundle", (telemetry) =>
			this.runSupportBundle(target, telemetry),
		);
	}

	private async runSupportBundle(
		target: WorkspaceTarget | undefined,
		telemetry: DiagnosticTrace,
	): Promise<SupportBundleKind | undefined> {
		const ctx: SupportBundleContext = {
			logSources: {
				activeProxyLogPath: this.workspaceLogPath,
				proxyLogDir: this.pathResolver.getProxyLogPath(),
				extensionLogDir: this.pathResolver.getCodeLogDir(),
				telemetryDir: this.pathResolver.getTelemetryPath(),
			},
			flush: async () => {
				// Retain the ring so a later failure flush still replays these entries.
				this.logger.flush("support_bundle", { retain: true });
				await this.telemetryService.flush();
			},
			logger: this.logger,
			telemetry,
		};
		const connected = this.workspace && this.remoteWorkspaceClient;
		if (!target && !connected && !this.deploymentManager.isAuthenticated()) {
			return createLocalSupportBundle(ctx, "signed_out");
		}

		let resolved: WorkspaceResolution;
		try {
			resolved = await this.resolveClientAndWorkspace(target, "supportBundle");
		} catch (error) {
			this.logger.error(
				"Could not look up the support bundle workspace",
				error,
			);
			return createLocalSupportBundle(ctx, "workspace_lookup_error", error);
		}
		switch (resolved.status) {
			case "selected":
				return createSupportBundle(
					{
						workspaceId: resolved.workspaceId,
						agentName: resolved.agentName,
						remoteAuthority: resolved.remoteAuthority,
						resolveCliEnv: () => this.resolveCliEnv(resolved.client),
					},
					ctx,
				);
			case "failed":
				return createLocalSupportBundle(ctx, "workspace_fetch_error");
			case "cancelled":
				telemetry.abort("workspace_picker");
				return undefined;
			case "unavailable":
				telemetry.abort("unavailable");
				return undefined;
		}
	}

	public async exportTelemetry(): Promise<void> {
		await this.diagnosticTelemetry.trace("export_telemetry", (telemetry) =>
			this.runExportTelemetry(telemetry),
		);
	}

	private async runExportTelemetry(telemetry: DiagnosticTrace): Promise<void> {
		await runExportTelemetryCommand(
			this.pathResolver.getTelemetryPath(),
			this.logger,
			() => this.telemetryService.flush(),
			this.telemetryService.getContext(),
			telemetry,
		);
	}

	/** Open the generated SSH config, picking a file when several exist. */
	public async openSshConfig(): Promise<void> {
		const configPath =
			this.connectedSshConfigPath() ?? (await this.pickSshConfigPath());
		if (!configPath) {
			return;
		}
		try {
			await openFile(configPath);
		} catch {
			vscode.window.showInformationMessage(NO_SSH_CONFIG_MESSAGE);
			return;
		}
		// The file is rewritten on every connection, so edits would be lost.
		await vscode.commands.executeCommand(
			"workbench.action.files.setActiveEditorReadonlyInSession",
		);
	}

	/** The file serving this window's connection, if it has one. */
	private connectedSshConfigPath(): string | undefined {
		try {
			// remoteAuthority is a proposed API; our own vscode module may not read it.
			const authority = vscodeProposed.env.remoteAuthority;
			const parts = authority ? parseRemoteAuthority(authority) : null;
			return parts
				? this.pathResolver.getSshConfigPath(
						parts.safeHostname,
						hostEditorId(parts.sshHost),
					)
				: undefined;
		} catch {
			// Malformed Coder authority or unavailable API; fall back to the picker.
			return undefined;
		}
	}

	/** Ask which config to open, of this editor's prefixes and the legacy one. */
	private async pickSshConfigPath(): Promise<string | undefined> {
		const files = await readdirOrEmpty(this.pathResolver.getSshConfigDir());
		const items = [...new Set([currentEditorId(), LegacyEditorId])].flatMap(
			(editorId) =>
				files
					.map((file) => this.pathResolver.parseSshConfigFile(file, editorId))
					.filter((safeHostname) => safeHostname !== undefined)
					.map((safeHostname) => ({
						label: safeHostname,
						// Which hosts it serves; two files can share a deployment.
						description: `coder-${editorId}.${safeHostname}--*`,
						path: this.pathResolver.getSshConfigPath(safeHostname, editorId),
					})),
		);
		if (items.length === 0) {
			vscode.window.showInformationMessage(NO_SSH_CONFIG_MESSAGE);
			return undefined;
		}
		if (items.length === 1) {
			return items[0].path;
		}
		const picked = await vscode.window.showQuickPick(items, {
			title: "Open generated SSH configuration",
			placeHolder: "Select a deployment",
		});
		return picked?.path;
	}

	/**
	 * View the logs for the currently connected workspace.
	 */
	public async viewLogs(): Promise<void> {
		if (this.workspaceLogPath) {
			// Return the connected deployment's log file.
			return openFile(this.workspaceLogPath);
		}

		const logDir = this.pathResolver.getProxyLogPath();
		try {
			const files = await readdirOrEmpty(logDir);
			// Sort explicitly since fs.readdir order is platform-dependent
			const logFiles = files
				.filter((f) => f.endsWith(".log"))
				.sort((a, b) => a.localeCompare(b))
				.reverse();

			if (logFiles.length === 0) {
				vscode.window.showInformationMessage(
					"No log files found in the log directory.",
				);
				return;
			}

			const selected = await vscode.window.showQuickPick(logFiles, {
				title: "Select a log file to view",
			});

			if (selected) {
				await openFile(path.join(logDir, selected));
			}
		} catch (error) {
			vscode.window.showErrorMessage(
				`Failed to read log directory: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * Log out and clear stored credentials, requiring re-authentication on next login.
	 */
	public async logout(): Promise<void> {
		await this.authTelemetry.traceLogout(() => this.performLogout());
	}

	private async performLogout(): Promise<AuthLogoutOutcome> {
		const deployment = this.deploymentManager.getCurrentDeployment();
		if (!this.deploymentManager.isAuthenticated() || !deployment) {
			return { success: false, reason: "not_authenticated" };
		}

		const auth = await this.secretsManager.getSessionAuthForUrl(deployment.url);
		const signOutCli = await this.askSignOutCli(auth);
		if (signOutCli === undefined) {
			return { success: false, reason: "user_dismissed" };
		}
		// Another window may have switched deployments while the prompt was open.
		if (this.deploymentManager.getCurrentDeployment()?.url !== deployment.url) {
			return { success: false, reason: "not_authenticated" };
		}

		this.logger.debug("Logging out");
		await this.deploymentManager.clearDeployment("logout");
		const cleared = await this.cliManager.clearCredentials(deployment.url, {
			signOutCli,
		});
		await this.secretsManager.clearAllAuthData(deployment.safeHostname);
		if (!cleared) {
			vscode.window
				.showWarningMessage(
					'You\'ve been logged out of Coder, but some credentials could not be removed. Log out again to retry, or run "coder logout" in a terminal.',
					"Show Output",
				)
				.then((action) => {
					if (action === "Show Output") {
						this.logger.show();
					}
				});
			return { success: false, reason: "cleanup_incomplete" };
		}

		this.showLogoutMessage();
		this.logger.debug("Logout complete");
		return { success: true };
	}

	private showLogoutMessage(): void {
		vscode.window
			.showInformationMessage("You've been logged out of Coder!", "Login")
			.then((action) => {
				if (action === "Login") {
					this.login().catch((error) => {
						this.logger.error("Login failed", error);
					});
				}
			});
	}

	/** Whether to sign the CLI out too. Asks when it holds this session's token; undefined when dismissed. */
	private async askSignOutCli(
		auth: SessionAuth | undefined,
	): Promise<boolean | undefined> {
		if (!auth || !(await this.cliManager.holdsToken(auth.url, auth.token))) {
			return false;
		}
		// The CLI cannot refresh an OAuth token and logout revokes it, so there is nothing to keep.
		if (auth.oauth) {
			return true;
		}
		const action = await vscodeProposed.window.showWarningMessage(
			"Sign out of the Coder CLI too?",
			{
				useCustom: true,
				modal: true,
				detail: `${auth.url}\n\nThe Coder CLI is signed in with this session. Signing it out also signs out other tools that rely on it.`,
			},
			"Sign Out",
			"Keep Signed In",
		);
		if (action === undefined) {
			return undefined;
		}
		return action === "Sign Out";
	}

	/**
	 * Switch to a different deployment without clearing credentials.
	 * If login fails or user cancels, stays on current deployment.
	 */
	public async switchDeployment(): Promise<void> {
		this.logger.debug("Switching deployment");
		await this.authTelemetry.traceLogin("switch_deployment", (trace) =>
			this.performLogin(undefined, trace.setMethod),
		);
	}

	/**
	 * Manage stored credentials for all deployments.
	 * Shows a list of deployments with options to remove individual or all credentials.
	 */
	public async manageCredentials(): Promise<void> {
		try {
			const hostnames = await this.secretsManager.getKnownSafeHostnames();
			if (hostnames.length === 0) {
				vscode.window.showInformationMessage("No stored credentials.");
				return;
			}

			const items: Array<{
				label: string;
				description: string;
				hostnames: string[];
			}> = hostnames.map((hostname) => ({
				label: `$(key) ${hostname}`,
				description: "Remove stored credentials",
				hostnames: [hostname],
			}));

			// Only show "Remove All" when there are multiple deployments
			if (hostnames.length > 1) {
				items.push({
					label: "$(trash) Remove All",
					description: `Remove credentials for all ${hostnames.length} deployments`,
					hostnames,
				});
			}

			const selected = await vscode.window.showQuickPick(items, {
				title: "Manage Stored Credentials",
				placeHolder: "Select a deployment to remove",
			});

			if (!selected) {
				return;
			}

			if (selected.hostnames.length === 1) {
				const selectedHostname = selected.hostnames[0];
				const auth = await this.secretsManager.getSessionAuth(selectedHostname);
				if (auth?.url) {
					const signOutCli = await this.askSignOutCli(auth);
					if (signOutCli === undefined) {
						return;
					}
					await this.cliManager.clearCredentials(auth.url, { signOutCli });
				}
				await this.secretsManager.clearAllAuthData(selectedHostname);
				this.logger.info("Removed credentials for", selectedHostname);
				vscode.window.showInformationMessage(
					`Removed credentials for ${selectedHostname}`,
				);
			} else {
				const confirm = await vscodeProposed.window.showWarningMessage(
					`Remove ${selected.hostnames.length} Credentials`,
					{
						useCustom: true,
						modal: true,
						detail: `This will remove credentials for: ${selected.hostnames.join(", ")}\n\nYou'll need to log in again to access them.${isKeyringEnabled(vscode.workspace.getConfiguration()) ? " This also signs the Coder CLI out where it shares a session." : ""}`,
					},
					"Remove All",
				);
				if (confirm === "Remove All") {
					// One at a time: `coder logout` rewrites the whole keyring entry.
					for (const h of selected.hostnames) {
						const auth = await this.secretsManager.getSessionAuth(h);
						if (auth?.url) {
							await this.cliManager.clearCredentials(auth.url, {
								signOutCli: await this.cliManager.holdsToken(
									auth.url,
									auth.token,
								),
							});
						}
						await this.secretsManager.clearAllAuthData(h);
					}
					this.logger.info(
						"Removed credentials for all deployments:",
						selected.hostnames.join(", "),
					);
					vscode.window.showInformationMessage(
						"Removed credentials for all deployments",
					);
				}
			}
		} catch (error: unknown) {
			this.logger.error("Failed to manage stored credentials", error);
			vscode.window.showErrorMessage(
				`Failed to manage stored credentials: ${toError(error).message}`,
			);
		}
	}

	/**
	 * Apply recommended SSH settings for reliable Coder workspace connections.
	 */
	public async applyRecommendedSettings(): Promise<void> {
		const entries = Object.entries(
			getRecommendedSshSettings(vscode.workspace.getConfiguration()),
		);
		if (entries.length === 0) {
			vscode.window.showInformationMessage(
				"No recommended SSH settings are supported by the installed Remote SSH extension.",
			);
			return;
		}
		const summary = entries.map(([, s]) => s.label).join("\n");
		const confirm = await vscodeProposed.window.showWarningMessage(
			"Apply Recommended SSH Settings",
			{
				useCustom: true,
				modal: true,
				detail: summary,
			},
			"Apply",
		);
		if (confirm !== "Apply") {
			return;
		}

		const overrides = entries.map(([key, setting]) => ({
			key,
			value: setting.value,
		}));
		const ok = await applySettingOverrides(
			this.pathResolver.getUserSettingsPath(),
			overrides,
			this.logger,
		);
		if (!ok) {
			const action = await vscode.window.showErrorMessage(
				"Failed to write SSH settings. Check the Coder output for details.",
				"Show Output",
			);
			if (action === "Show Output") {
				this.logger.show();
			}
		} else if (this.remoteWorkspaceClient) {
			const action = await vscode.window.showInformationMessage(
				"Applied recommended SSH settings. Reload the window for changes to take effect.",
				"Reload Window",
			);
			if (action === "Reload Window") {
				await vscode.commands.executeCommand("workbench.action.reloadWindow");
			}
		} else {
			vscode.window.showInformationMessage("Applied recommended SSH settings.");
		}
	}

	/**
	 * Create a new workspace for the currently logged-in deployment.
	 *
	 * Must only be called if currently logged in.
	 */
	public async createWorkspace(): Promise<void> {
		await openInBrowser(requireBaseUrl(this.extensionClient), "/templates");
	}

	/**
	 * Open a link to the workspace in the Coder dashboard.
	 *
	 * If passing in a workspace, it must belong to the currently logged-in
	 * deployment.
	 *
	 * Otherwise, the currently connected workspace is used (if any).
	 */
	public async navigateToWorkspace(item?: OpenableTreeItem) {
		if (item) {
			await this.openWorkspaceInDashboard(item.workspace, "workspace");
		} else if (this.workspace && this.remoteWorkspaceClient) {
			await openInBrowser(
				this.requireRemoteBaseUrl(),
				`/@${createWorkspaceIdentifier(this.workspace)}`,
			);
		} else {
			vscode.window.showInformationMessage("No workspace found.");
		}
	}

	/**
	 * Open a link to the workspace settings in the Coder dashboard.
	 *
	 * If passing in a workspace, it must belong to the currently logged-in
	 * deployment.
	 *
	 * Otherwise, the currently connected workspace is used (if any).
	 */
	public async navigateToWorkspaceSettings(item?: OpenableTreeItem) {
		if (item) {
			await this.openWorkspaceInDashboard(item.workspace, "settings");
		} else if (this.workspace && this.remoteWorkspaceClient) {
			await openInBrowser(
				this.requireRemoteBaseUrl(),
				`/@${createWorkspaceIdentifier(this.workspace)}/settings`,
			);
		} else {
			vscode.window.showInformationMessage("No workspace found.");
		}
	}

	/**
	 * Open a page of a workspace in the Coder dashboard. The workspace must
	 * belong to the currently logged-in deployment.
	 */
	public async openWorkspaceInDashboard(
		workspace: Workspace,
		page: DashboardPage,
	): Promise<void> {
		const workspaceId = createWorkspaceIdentifier(workspace);
		await openInBrowser(
			requireBaseUrl(this.extensionClient),
			`/@${workspaceId}${DASHBOARD_PATHS[page]}`,
		);
	}

	public async openAppStatus(app: cliExec.AppStatusTarget): Promise<void> {
		// Launch and run command in terminal if command is provided
		const command = app.command;
		if (command) {
			return withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: `Preparing Coder CLI...`,
				},
				async () => {
					const env = await this.resolveCliEnv(this.extensionClient);
					cliExec.openAppStatusTerminal(env, { ...app, command });
				},
			);
		}

		// If no command, show information about the app status
		vscode.window.showInformationMessage(escapeNotificationLinks(app.name), {
			detail: `Agent: ${app.agentName || "Unknown"}`,
		});
	}

	/**
	 * Update the current workspace.  If there is no active workspace connection,
	 * this is a no-op.
	 */
	public async updateWorkspace(): Promise<void> {
		if (!this.workspace || !this.remoteWorkspaceClient) {
			return;
		}
		const showUpToDate = () =>
			vscode.window.showInformationMessage(
				"The workspace is already up to date.",
			);

		if (!this.workspace.outdated) {
			showUpToDate();
			return;
		}
		const workspaceName = createWorkspaceIdentifier(this.workspace);
		const operationTelemetry = new WorkspaceOperationTelemetry(
			this.telemetryService,
			workspaceName,
		);
		const versionMessage = await getLatestVersionMessage(
			this.remoteWorkspaceClient,
			this.workspace,
		);
		const action = await operationTelemetry.traceConfirmationPrompt(async () =>
			vscodeProposed.window.showWarningMessage(
				"Update Workspace",
				{
					useCustom: true,
					modal: true,
					detail: [
						`Update ${workspaceName} to the latest version?`,
						"Updating will restart your workspace which stops any running processes and may result in the loss of unsaved work.",
						versionMessage,
					]
						.filter(Boolean)
						.join("\n\n"),
				},
				UPDATE_AND_RESTART_ACTION,
			),
		);
		if (action !== UPDATE_AND_RESTART_ACTION) {
			return;
		}

		// Re-check; workspace may have been updated or disconnected while the modal was open.
		if (!this.workspace) {
			return;
		}
		if (!this.workspace.outdated) {
			showUpToDate();
			return;
		}

		this.logger.info(`Updating workspace ${workspaceName}`);
		await this.mementoManager.setStartupMode("update");
		await vscode.commands.executeCommand("workbench.action.reloadWindow");
	}

	public async pingWorkspace(target?: WorkspaceTarget): Promise<void> {
		const resolved = await this.resolveClientAndWorkspace(target, "ping");
		if (resolved.status !== "selected") {
			return;
		}

		const { client } = resolved;
		const agentId = toAgentIdentifier(resolved);
		return withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `Starting ping for ${agentId}...`,
			},
			async (progress) => {
				progress.report({ message: "Resolving CLI..." });
				const env = await this.resolveCliEnv(client);
				progress.report({ message: "Starting..." });
				cliExec.ping(env, agentId);
			},
		);
	}

	/** Like `resolveClientAndWorkspace`, recording why nothing was selected. */
	private async resolveDiagnosticWorkspace(
		target: WorkspaceTarget | undefined,
		diagnostic: AgentDiagnostic,
		telemetry: DiagnosticTrace,
	): Promise<SelectedWorkspace | undefined> {
		const resolved = await this.resolveClientAndWorkspace(target, diagnostic);
		switch (resolved.status) {
			case "selected":
				return resolved;
			case "cancelled":
				telemetry.abort("workspace_picker");
				return undefined;
			case "unavailable":
				telemetry.abort("unavailable");
				return undefined;
			case "failed":
				telemetry.error(resolved.category);
				return undefined;
		}
	}

	/**
	 * Resolve the API client and workspace identifier from a target,
	 * the currently connected workspace, or by prompting the user to pick one.
	 */
	private async resolveClientAndWorkspace(
		target: WorkspaceTarget | undefined,
		diagnostic: AgentDiagnostic,
	): Promise<WorkspaceResolution> {
		if (target) {
			return this.resolveTarget(target, diagnostic);
		}
		if (this.workspace && this.remoteWorkspaceClient) {
			return {
				status: "selected",
				agentName: this.agent?.name,
				client: this.remoteWorkspaceClient,
				workspaceId: createWorkspaceIdentifier(this.workspace),
				remoteAuthority: vscodeProposed.env.remoteAuthority,
			};
		}
		const pick = await this.workspacePicker.pick("diagnostic");
		if (pick.status !== "selected") {
			return pick;
		}
		return this.selectWorkspace(pick.workspace);
	}

	/** Re-read the target, since the caller's copy may be stale. */
	private async resolveTarget(
		target: WorkspaceTarget,
		diagnostic: AgentDiagnostic,
	): Promise<WorkspaceResolution> {
		const workspace = await this.extensionClient.getWorkspace(
			target.workspace.id,
		);
		if (!target.agent) {
			return this.selectWorkspace(workspace);
		}

		const workspaceId = createWorkspaceIdentifier(workspace);
		const agent = findAgent(workspace, target.agent.id);
		if (!agent) {
			void vscode.window.showInformationMessage(
				`${workspaceId}'s selected agent is no longer available. Refresh and try again.`,
			);
			return { status: "unavailable" };
		}
		if (!agentDiagnostics(agent).includes(diagnostic)) {
			void vscode.window.showInformationMessage(
				`Cannot ${DIAGNOSTIC_VERBS[diagnostic]} ${workspaceId}.${agent.name} while it is ${agent.status}.`,
			);
			return { status: "unavailable" };
		}
		return this.selectWorkspace(workspace, agent.name);
	}

	private async selectWorkspace(
		workspace: Workspace,
		agentName?: string,
	): Promise<SelectedWorkspace> {
		return {
			status: "selected",
			agentName,
			client: this.extensionClient,
			workspaceId: createWorkspaceIdentifier(workspace),
			remoteAuthority: await this.toWorkspaceAuthority(workspace, agentName),
		};
	}

	/**
	 * Reconstruct the authority Remote-SSH would use, defaulting to the
	 * first agent like the CLI does.
	 */
	private async toWorkspaceAuthority(
		workspace: Workspace,
		agentName: string | undefined,
	): Promise<string | undefined> {
		const baseUrl = this.extensionClient.getHost();
		if (!baseUrl) {
			return undefined;
		}
		const { entries } = await recentlyOpened(this.logger);
		return reusableAuthority(
			entries,
			toRemoteAuthority(
				baseUrl,
				workspace.owner_name,
				workspace.name,
				agentName ?? extractAgents(workspace.latest_build.resources)[0]?.name,
			),
		);
	}

	/** Resolve a CliEnv, preferring a locally cached binary over a network fetch. */
	private async resolveCliEnv(
		client: CoderApi,
	): Promise<cliExec.CliEnv & { featureSet: CliFeatureSet }> {
		const baseUrl = requireBaseUrl(client);
		const safeHost = toSafeHost(baseUrl);
		const binary =
			(await this.cliManager.locateBinary(baseUrl)) ??
			(await this.cliManager.fetchBinary(client));
		const version = semver.parse(await cliExec.version(binary));
		const featureSet = cliFeatureSet(version);
		const configDir = this.pathResolver.getGlobalConfigDir(safeHost);
		const configs = vscode.workspace.getConfiguration();
		const auth = resolveCliAuth(configs, featureSet, baseUrl, configDir);
		// Same threat model as the connection-time write in remote.ts: token
		// goes to the file (or keyring on supported systems), never env, since
		// child env is sibling-readable on most platforms.
		await this.cliManager.configure(baseUrl, client.getSessionToken() ?? "", {
			silent: true,
		});
		return { binary, configs, auth, featureSet };
	}
}

async function openFile(filePath: string): Promise<void> {
	const uri = vscode.Uri.file(filePath);
	await vscode.window.showTextDocument(uri);
}

/**
 * Read a directory's entries, returning an empty array if it does not exist.
 */
async function readdirOrEmpty(dirPath: string): Promise<string[]> {
	try {
		return await fs.readdir(dirPath);
	} catch (err) {
		if (err instanceof Error && "code" in err && err.code === "ENOENT") {
			return [];
		}
		throw err;
	}
}
