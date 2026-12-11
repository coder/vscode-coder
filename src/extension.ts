"use strict";

import axios, { isAxiosError } from "axios";
import { getErrorMessage } from "coder/site/src/api/errors";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as semver from "semver";
import * as vscode from "vscode";

import { AnnouncementManager } from "./announcements/manager";
import { AuthInterceptor } from "./api/authInterceptor";
import { CoderApi } from "./api/coderApi";
import { Commands } from "./commands";
import { InputValidationError } from "./common/validation";
import { ServiceContainer } from "./container";
import { DeploymentManager } from "./deployment/deploymentManager";
import { CertificateError } from "./error/certificateError";
import { CrossOriginRedirectError } from "./error/crossOriginRedirectError";
import { reportInputValidationError } from "./error/inputValidationError";
import { errToStr, getErrorDetail, toError } from "./error/normalize";
import { SshConfigDirError } from "./error/sshConfigDirError";
import { serverFeatureSet } from "./featureSet";
import {
	ActivationTelemetry,
	type ActivationTracer,
} from "./instrumentation/activation";
import { registerMcpServerProvider } from "./mcp/mcpServerProvider";
import { OAuthSessionManager } from "./oauth/sessionManager";
import { ConnectionSetup } from "./remote/connectionSetup";
import { Remote } from "./remote/remote";
import { getRemoteSshExtension } from "./remote/sshExtension";
import { registerUriHandler } from "./uri/uriHandler";
import { canOpenAgentsWindow, isAgentsWindow } from "./vscode/agentsWindow";
import { initVscodeProposed } from "./vscode/proposed";
import { TasksPanelProvider } from "./webviews/tasks/tasksPanelProvider";
import { WorkspaceActionRunner } from "./webviews/workspaces/workspaceActionRunner";
import { WorkspacesPanelProvider } from "./webviews/workspaces/workspacesPanelProvider";
import { WorkspaceStore } from "./webviews/workspaces/workspaceStore";
import { WorkspaceProvider } from "./workspace/workspacesProvider";

import type { WorkspaceFilter } from "@repo/shared";

import type { Logger } from "./logging/logger";
import type { MementoManager } from "./storage/mementoManager";

const MY_WORKSPACES_TREE_ID = "myWorkspaces";
const SHARED_WORKSPACES_TREE_ID = "sharedWorkspaces";
const ALL_WORKSPACES_TREE_ID = "allWorkspaces";
const WORKSPACES_PANEL_SETTING = "coder.workspacesPanel.enabled";

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
	const serviceContainer = new ServiceContainer(ctx);
	ctx.subscriptions.push(serviceContainer);
	const activationTelemetry = new ActivationTelemetry(
		serviceContainer.getTelemetryService(),
	);

	await activationTelemetry.trace((tracer) =>
		doActivate(ctx, serviceContainer, tracer),
	);
}

async function doActivate(
	ctx: vscode.ExtensionContext,
	serviceContainer: ServiceContainer,
	tracer: ActivationTracer,
): Promise<void> {
	// The Remote SSH extension's proposed APIs are used to override the SSH host
	// name in VS Code itself. It's visually unappealing having a lengthy name!
	//
	// This is janky, but that's alright since it provides such minimal
	// functionality to the extension.
	//
	// Cursor and VSCode are covered by ms remote, and the only other are Devin Desktop / Windsurf for now
	// Means that vscodium is not supported by this for now

	const remoteSshExtension = getRemoteSshExtension();
	const output = serviceContainer.getLogger();
	const mementoManager = serviceContainer.getMementoManager();

	let vscodeProposed: typeof vscode = vscode;

	if (remoteSshExtension) {
		const extensionRequire = createRequire(
			path.join(remoteSshExtension.extensionPath, "package.json"),
		);
		vscodeProposed = extensionRequire("vscode") as typeof vscode;
	} else if (!isAgentsWindow()) {
		// The Agents window disables Remote SSH, so its absence there is expected.
		await warnRemoteSshMissing(mementoManager, output);
	}

	// Initialize the global vscodeProposed module for use throughout the extension
	initVscodeProposed(vscodeProposed);

	const secretsManager = serviceContainer.getSecretsManager();
	const contextManager = serviceContainer.getContextManager();
	const commandManager = serviceContainer.getCommandManager();
	const telemetryService = serviceContainer.getTelemetryService();

	// Migrate auth storage from old flat format to new label-based format
	await migrateAuthStorage(serviceContainer);

	// Clear and capture the startup mode before anything else.
	const startupMode = await mementoManager.getAndClearStartupMode();

	const deployment = await secretsManager.getCurrentDeployment();
	if (deployment) {
		serviceContainer.getTelemetryService().setDeploymentUrl(deployment.url);
	}
	const deploymentSessionAuth = deployment
		? await secretsManager.getSessionAuthForUrl(deployment.url)
		: undefined;
	tracer.setAuthState(deploymentSessionAuth ? "stored" : "none");

	// Shared handler for auth failures (used by interceptor + session manager)
	const handleAuthFailure = (): Promise<void> => {
		deploymentManager.suspendSession("auth_failure");
		vscode.window
			.showWarningMessage(
				"Session expired. You have been signed out.",
				"Log In",
			)
			.then(async (action) => {
				if (action === "Log In") {
					try {
						await commands.login({
							url: deploymentManager.getCurrentDeployment()?.url,
						});
					} catch (err) {
						output.error("Login failed", err);
					}
				}
			});
		return Promise.resolve();
	};

	// Create OAuth session manager - callback handles background refresh failures
	const oauthSessionManager = OAuthSessionManager.create(
		deployment,
		serviceContainer,
		handleAuthFailure,
	);
	ctx.subscriptions.push(oauthSessionManager);

	// This client tracks the current login and will be used through the life of
	// the plugin to poll workspaces for the current login, as well as being used
	// in commands that operate on the current login.
	const client = CoderApi.create(
		deployment?.url || "",
		deploymentSessionAuth?.token,
		output,
		telemetryService,
	);
	ctx.subscriptions.push(client);

	// Handles 401 responses (OAuth and otherwise)
	const authInterceptor = new AuthInterceptor(
		client,
		oauthSessionManager,
		serviceContainer,
		async () => {
			await handleAuthFailure();
			return false;
		},
	);
	ctx.subscriptions.push(authInterceptor);

	const deploymentManager = DeploymentManager.create(
		serviceContainer,
		client,
		oauthSessionManager,
	);
	ctx.subscriptions.push(deploymentManager);

	const announcementManager = new AnnouncementManager(
		client,
		deploymentManager.session,
		mementoManager,
		output,
	);
	ctx.subscriptions.push(announcementManager);

	const mcpServerRegistration = registerMcpServerProvider(
		client,
		deploymentManager.session,
		output,
	);
	if (mcpServerRegistration) {
		ctx.subscriptions.push(mcpServerRegistration);
	}

	// The deprecated Tasks panel only shows on deployments old enough to
	// still support it, which requires fetching the deployment version.
	const updateTasksSupported = async () => {
		let supported = false;
		if (deploymentManager.session.current.kind === "signedIn") {
			try {
				const buildInfo = await client.getBuildInfo();
				supported = serverFeatureSet(semver.parse(buildInfo.version)).tasks;
			} catch (error) {
				output.warn(
					"Unable to fetch deployment version for Tasks panel",
					error,
				);
			}
		}
		contextManager.set("coder.tasksSupported", supported);
	};
	void updateTasksSupported();
	void canOpenAgentsWindow().then((supported) =>
		contextManager.set("coder.agentsWindowSupported", supported),
	);

	ctx.subscriptions.push(
		deploymentManager.session.onDidChange(() => {
			void updateTasksSupported();
		}),
	);

	// Register globally available commands.  Many of these have visibility
	// controlled by contexts, see `when` in the package.json.
	const connectionSetup = new ConnectionSetup(
		serviceContainer,
		ctx.extensionMode,
	);
	const commands = new Commands(
		serviceContainer,
		client,
		deploymentManager,
		connectionSetup,
	);

	// Placeholder tree view for the coderTasks container when not authenticated.
	// Works around a Cursor bug where containers with all views hidden via `when`
	// clauses never re-appear after the context changes.
	ctx.subscriptions.push(
		vscode.window.createTreeView("coder.tasksLogin", {
			treeDataProvider: {
				getTreeItem: () => new vscode.TreeItem(""),
				getChildren: () => [],
			},
		}),
	);

	// Register Tasks webview panel with dependencies
	const tasksPanelProvider = new TasksPanelProvider(
		ctx.extensionUri,
		client,
		output,
	);
	commandManager.register("coder.tasks.refresh", () =>
		tasksPanelProvider.refresh(),
	);
	ctx.subscriptions.push(
		tasksPanelProvider,
		vscode.window.registerWebviewViewProvider(
			TasksPanelProvider.viewType,
			tasksPanelProvider,
			{ webviewOptions: { retainContextWhenHidden: true } },
		),
		// Refresh tasks panel when deployment changes (login/logout/switch)
		secretsManager.onDidChangeCurrentDeployment(() =>
			tasksPanelProvider.refresh(),
		),
	);

	// The `when` clauses show either the workspaces panel or the tree views, as
	// the setting picks. Both stay registered and only fetch while visible.
	const workspaceStore = new WorkspaceStore(
		client,
		output,
		deploymentManager.session,
	);
	// Until the stored session is checked, signed out means "not known yet".
	const markSessionRestored = () => {
		contextManager.set("coder.loaded", true);
		void workspaceStore.markSessionRestored();
	};
	const workspacesPanelProvider = new WorkspacesPanelProvider(
		ctx.extensionUri,
		workspaceStore,
		commands,
		new WorkspaceActionRunner(
			client,
			deploymentManager.session,
			commands,
			telemetryService,
			output,
		),
		output,
	);

	ctx.subscriptions.push(
		workspaceStore,
		workspacesPanelProvider,
		vscode.window.registerWebviewViewProvider(
			WorkspacesPanelProvider.viewType,
			workspacesPanelProvider,
			{ webviewOptions: { retainContextWhenHidden: true } },
		),
	);

	// createTreeView, unlike registerTreeDataProvider, gives us the tree view API
	// (so we can see when it is visible) but otherwise they have the same effect.
	const createWorkspaceTree = (viewId: string, filter: WorkspaceFilter) => {
		const provider = new WorkspaceProvider(
			filter,
			client,
			output,
			deploymentManager.session,
		);
		const tree = vscode.window.createTreeView(viewId, {
			treeDataProvider: provider,
		});
		provider.setVisibility(tree.visible);
		ctx.subscriptions.push(
			provider,
			tree,
			tree.onDidChangeVisibility((event) =>
				provider.setVisibility(event.visible),
			),
		);
		return provider;
	};
	const workspaceTrees = [
		createWorkspaceTree(MY_WORKSPACES_TREE_ID, "mine"),
		createWorkspaceTree(SHARED_WORKSPACES_TREE_ID, "shared"),
		createWorkspaceTree(ALL_WORKSPACES_TREE_ID, "all"),
	];

	commandManager.register("coder.workspaces.search", () =>
		workspacesPanelProvider.showSearch(),
	);
	commandManager.register("coder.workspaces.showPanel", () =>
		vscode.workspace
			.getConfiguration()
			.update(
				WORKSPACES_PANEL_SETTING,
				true,
				vscode.ConfigurationTarget.Global,
			),
	);
	commandManager.register("coder.workspaces.showTreeViews", () =>
		vscode.workspace
			.getConfiguration()
			.update(
				WORKSPACES_PANEL_SETTING,
				false,
				vscode.ConfigurationTarget.Global,
			),
	);

	// Hidden views skip the refresh and list again when shown.
	commandManager.register("coder.workspaces.refresh", async () => {
		await Promise.all([
			workspacesPanelProvider.refresh(),
			...workspaceTrees.map((tree) => tree.fetchAndRefresh()),
		]);
	});

	ctx.subscriptions.push(
		registerUriHandler({
			serviceContainer,
			deploymentManager,
			commands,
		}),
	);

	commandManager.register("coder.login", commands.login.bind(commands));
	commandManager.register("coder.logout", commands.logout.bind(commands));
	commandManager.register(
		"coder.switchDeployment",
		commands.switchDeployment.bind(commands),
	);
	commandManager.register("coder.open", commands.open.bind(commands));
	commandManager.register(
		"coder.openInAgentsWindow",
		commands.openInAgentsWindow.bind(commands),
	);
	commandManager.register(
		"coder.openDevContainer",
		commands.openDevContainer.bind(commands),
	);
	commandManager.register(
		"coder.openFromSidebar",
		commands.openFromSidebar.bind(commands),
	);
	commandManager.register(
		"coder.openAppStatus",
		commands.openAppStatus.bind(commands),
	);
	commandManager.register(
		"coder.workspace.update",
		commands.updateWorkspace.bind(commands),
	);
	commandManager.register(
		"coder.createWorkspace",
		commands.createWorkspace.bind(commands),
	);
	commandManager.register(
		"coder.navigateToWorkspace",
		commands.navigateToWorkspace.bind(commands),
	);
	commandManager.register(
		"coder.navigateToWorkspaceSettings",
		commands.navigateToWorkspaceSettings.bind(commands),
	);
	commandManager.register("coder.viewLogs", commands.viewLogs.bind(commands));
	commandManager.register(
		"coder.openSshConfig",
		commands.openSshConfig.bind(commands),
	);
	commandManager.register(
		"coder.exportTelemetry",
		commands.exportTelemetry.bind(commands),
	);
	commandManager.register(
		"coder.viewAnnouncements",
		announcementManager.showAnnouncements.bind(announcementManager),
	);
	commandManager.register("coder.searchMyWorkspaces", async () =>
		showTreeViewSearch(MY_WORKSPACES_TREE_ID),
	);
	commandManager.register("coder.searchSharedWorkspaces", async () =>
		showTreeViewSearch(SHARED_WORKSPACES_TREE_ID),
	);
	commandManager.register("coder.searchAllWorkspaces", async () =>
		showTreeViewSearch(ALL_WORKSPACES_TREE_ID),
	);
	commandManager.register(
		"coder.manageCredentials",
		commands.manageCredentials.bind(commands),
	);
	commandManager.register(
		"coder.applyRecommendedSettings",
		commands.applyRecommendedSettings.bind(commands),
	);
	commandManager.register(
		"coder.pingWorkspace",
		commands.pingWorkspace.bind(commands),
	);
	commandManager.register(
		"coder.pingWorkspace:views",
		commands.pingWorkspace.bind(commands),
	);
	commandManager.register("coder.speedTest", commands.speedTest.bind(commands));
	commandManager.register(
		"coder.speedTest:views",
		commands.speedTest.bind(commands),
	);
	commandManager.register("coder.netcheck", commands.netcheck.bind(commands));
	commandManager.register(
		"coder.supportBundle",
		commands.supportBundle.bind(commands),
	);
	commandManager.register(
		"coder.supportBundle:views",
		commands.supportBundle.bind(commands),
	);

	const remote = new Remote(serviceContainer, commands, ctx, connectionSetup);

	// Respond to PINGs and DUPLICATE commands from other windows.
	const duplicateWorkspaceIpc = serviceContainer.getDuplicateWorkspaceIpc();
	ctx.subscriptions.push(
		duplicateWorkspaceIpc.onRequest(async (msg) => {
			const currentAuthority = vscodeProposed.env.remoteAuthority;
			if (!currentAuthority) {
				return;
			}

			if (msg.type === "ping" && msg.authority === currentAuthority) {
				await duplicateWorkspaceIpc.sendPong(
					msg.id,
					vscode.env.sessionId,
					vscode.workspace,
				);
			}

			if (
				msg.type === "duplicate" &&
				msg.targetSessionId === vscode.env.sessionId
			) {
				await vscode.commands.executeCommand(
					"workbench.action.duplicateWorkspaceInNewWindow",
				);
			}
		}),
	);

	// Since the "onResolveRemoteAuthority:ssh-remote" activation event exists
	// in package.json we're able to perform actions before the authority is
	// resolved by the remote SSH extension.
	//
	// In addition, if we don't have a remote SSH extension, we skip this
	// activation event. This may allow the user to install the extension
	// after the Coder extension is installed, instead of throwing a fatal error
	// (this would require the user to uninstall the Coder extension and
	// reinstall after installing the remote SSH extension, which is annoying)
	if (remoteSshExtension && vscodeProposed.env.remoteAuthority) {
		try {
			const details = await remote.setup(
				vscodeProposed.env.remoteAuthority,
				startupMode,
				remoteSshExtension.id,
			);
			if (details) {
				ctx.subscriptions.push(details);

				const deploymentSet = await deploymentManager.verifyAndApplySession({
					safeHostname: details.safeHostname,
					url: details.url,
					token: details.token,
				});
				tracer.setAuthState(deploymentSet ? "valid_token" : "auth_failed");
			}
		} catch (ex) {
			if (ex instanceof CertificateError) {
				output.warn(ex.detail);
				await ex.showNotification("Failed to open workspace", {
					modal: true,
				});
			} else if (ex instanceof CrossOriginRedirectError) {
				output.warn(ex.message);
				await ex.showNotification("Failed to open workspace");
			} else if (ex instanceof SshConfigDirError) {
				output.warn(ex.message);
				await ex.showNotification("Failed to open workspace");
			} else if (ex instanceof InputValidationError) {
				await reportInputValidationError(
					ex,
					output,
					"Failed to open workspace",
				);
			} else if (isAxiosError(ex)) {
				const msg = getErrorMessage(ex, "None");
				const detail = getErrorDetail(ex) || "None";
				const urlString = axios.getUri(ex.config);
				const method = ex.config?.method?.toUpperCase() || "request";
				const status = ex.response?.status ?? "None";
				const message = `API ${method} to '${urlString}' failed.\nStatus code: ${status}\nMessage: ${msg}\nDetail: ${detail}`;
				output.warn(message);
				await vscodeProposed.window.showErrorMessage(
					"Failed to open workspace",
					{
						detail: message,
						modal: true,
						useCustom: true,
					},
				);
			} else {
				const message = errToStr(ex, "No error message was provided");
				output.warn(message);
				await vscodeProposed.window.showErrorMessage(
					"Failed to open workspace",
					{
						detail: message,
						modal: true,
						useCustom: true,
					},
				);
			}
			// Always close remote session when we fail to open a workspace.
			await remote.closeRemote();
			return;
		}
	}

	// Initialize deployment manager with stored deployment (if any).
	// Skip if already set by remote.setup above.
	if (deploymentManager.getCurrentDeployment()) {
		markSessionRestored();
	} else if (deployment) {
		output.info(`Initializing deployment: ${deployment.url}`);
		tracer
			.traceDeploymentInit(() =>
				deploymentManager.verifyAndApplySession(deployment),
			)
			.then((success) => {
				if (success) {
					output.info("Deployment authenticated and set");
				}
			})
			.catch((error: unknown) => {
				output.warn("Failed to initialize deployment", error);
				const message = toError(error).message;
				vscode.window.showErrorMessage(
					`Failed to check user authentication: ${message}`,
				);
			})
			.finally(() => {
				markSessionRestored();
			});
	} else {
		output.info("Not currently logged in");
		markSessionRestored();

		// Handle autologin, if not already logged in.
		const cfg = vscode.workspace.getConfiguration();
		if (cfg.get("coder.autologin") === true) {
			const defaultUrl =
				cfg.get<string>("coder.defaultUrl")?.trim() ||
				process.env.CODER_URL?.trim();
			if (defaultUrl) {
				commands.login({ url: defaultUrl, autoLogin: true }).catch((error) => {
					output.error("Auto-login failed", error);
				});
			}
		}
	}
}

/**
 * Shows the missing Remote SSH warning once per install and logs it after
 * that, since the extension activates at startup in every window.
 */
async function warnRemoteSshMissing(
	mementoManager: MementoManager,
	logger: Logger,
): Promise<void> {
	logger.warn("Remote SSH extension not found");
	if (mementoManager.hasShownRemoteSshMissing()) {
		return;
	}
	await mementoManager.setShownRemoteSshMissing();
	void vscode.window.showErrorMessage(
		"Remote SSH extension not found, this may not work as expected.\n" +
			// NB should we link to documentation or marketplace?
			"Please install your choice of Remote SSH extension from the VS Code Marketplace.",
	);
}

/**
 * Migrates old flat storage (sessionToken) to new label-based map storage.
 * This is a one-time operation that runs on extension activation.
 */
async function migrateAuthStorage(
	serviceContainer: ServiceContainer,
): Promise<void> {
	const secretsManager = serviceContainer.getSecretsManager();
	const output = serviceContainer.getLogger();

	try {
		const migratedHostname = await secretsManager.migrateFromLegacyStorage();

		if (migratedHostname) {
			output.info(
				`Successfully migrated auth storage (hostname: ${migratedHostname})`,
			);
		}
	} catch (error: unknown) {
		output.error(
			`Auth storage migration failed. You may need to log in again.`,
			error,
		);
	}
}

async function showTreeViewSearch(id: string): Promise<void> {
	await vscode.commands.executeCommand(`${id}.focus`);
	await vscode.commands.executeCommand("list.find");
}
