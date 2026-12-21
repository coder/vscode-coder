import { isAxiosError } from "axios";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as semver from "semver";
import * as vscode from "vscode";

import { HttpStatusCode } from "../api/httpStatusCode";
import { findAgent } from "../api/models";
import { version as cliVersion } from "../cli/cliExec";
import {
	escapeCommandArg,
	escapeNotificationLinks,
	escapeProxyCommandPath,
	lowercase,
} from "../common/strings";
import { raceWithAbort, throwIfAborted } from "../error/abort";
import { toError } from "../error/normalize";
import {
	cliFeatureSet,
	serverFeatureSet,
	type ServerFeatureSet,
} from "../featureSet";
import {
	type CliAuth,
	getGlobalShellFlags,
	getSshFlags,
	resolveCliAuth,
} from "../settings/cli";
import { vscodeProposed } from "../vscode/proposed";

import { type AuthorityParts, hostEditorId } from "./authority";
import { SESSION_TYPE_ENV } from "./environment";
import {
	getGitForWindowsSshConfigPath,
	getSshHomeDir,
	hasCoderSshInclude,
	includeCoderSshConfig,
	type SshValues,
	mergeSshConfigValues,
	parseCoderSshOptions,
	parseSshConfig,
	readSshConfig,
	validateDeploymentSshOptions,
	writeCoderSshConfig,
} from "./sshConfig";
import { getRemoteSshConfigFile } from "./sshExtension";
import {
	computeSshProperties,
	resolveSshProperties,
	SshProxyCommandMissingError,
	type SshProperties,
} from "./sshSupport";
import { createManagedPermissions } from "./windowsAcl";
import {
	type WorkspaceConnection,
	WorkspaceStateMachine,
} from "./workspaceStateMachine";

import type { Api } from "coder/site/src/api/api";
import type {
	Workspace,
	WorkspaceAgent,
} from "coder/site/src/api/typesGenerated";

import type { CoderApi } from "../api/coderApi";
import type { CliManager } from "../cli/cliManager";
import type { ServiceContainer } from "../container";
import type { ConnectionTrace } from "../instrumentation/remoteSetup";
import type { Logger } from "../logging/logger";
import type { MementoManager, StartupMode } from "../storage/mementoManager";
import type { PathResolver } from "../storage/pathResolver";

/** Git's home may be an unreachable share; don't stall the connect on it. */
const GIT_SSH_CONFIG_TIMEOUT_MS = 5_000;

export interface Compatibility {
	serverFeatures: ServerFeatureSet;
	cliAuth: CliAuth;
	sessionApp: string;
}

interface ReadyWorkspace {
	readonly workspace: Workspace;
	readonly agentId: string | undefined;
}

/** Resolve against the final build, since starting a workspace can replace its agents. */
export function resolveReadyAgent({
	workspace,
	agentId,
}: ReadyWorkspace): WorkspaceAgent {
	const agent = agentId ? findAgent(workspace, agentId) : undefined;
	if (!agent) {
		throw new Error("Failed to get workspace or agent from state machine");
	}
	return agent;
}

interface SshConfigOptions extends Omit<WorkspaceConnection, "serverFeatures"> {
	logDir: string;
	sessionApp: string;
	/** Passed to ssh as `-F`; undefined uses `~/.ssh/config`. */
	configFile: string | undefined;
	/** The ssh binary that resolves the host; undefined uses `ssh` on PATH. */
	sshPath: string | undefined;
}

/**
 * Steps that prepare a workspace for an SSH connection, independent of the
 * window that connects: CLI resolution, compatibility, readiness and the SSH
 * config.
 */
export class ConnectionSetup {
	private readonly logger: Logger;
	private readonly pathResolver: PathResolver;
	private readonly cliManager: CliManager;
	private readonly mementoManager: MementoManager;

	public constructor(
		private readonly serviceContainer: ServiceContainer,
		private readonly extensionMode: vscode.ExtensionMode,
	) {
		this.logger = serviceContainer.getLogger();
		this.pathResolver = serviceContainer.getPathResolver();
		this.cliManager = serviceContainer.getCliManager();
		this.mementoManager = serviceContainer.getMementoManager();
	}

	/** Resolve the CLI and capabilities once for workspace startup and SSH. */
	public async prepareConnection(
		workspaceClient: CoderApi,
		baseUrl: string,
		parts: AuthorityParts,
		trace: ConnectionTrace,
		signal?: AbortSignal,
	): Promise<WorkspaceConnection & Compatibility> {
		const binaryPath = await trace.phase("cli_resolve", () =>
			this.resolveBinary(workspaceClient),
		);
		throwIfAborted(signal);
		const compatibility = await trace.phase("compatibility_check", () =>
			this.checkCompatibility({
				workspaceClient,
				binaryPath,
				baseUrl,
				safeHostname: parts.safeHostname,
			}),
		);
		return { workspaceClient, parts, binaryPath, ...compatibility, signal };
	}

	private async resolveBinary(workspaceClient: Api): Promise<string> {
		if (this.extensionMode === vscode.ExtensionMode.Production) {
			return this.cliManager.fetchBinary(workspaceClient);
		}
		// Dev override: use a custom binary at /tmp/coder if it exists.
		try {
			const binaryPath = path.join(os.tmpdir(), "coder");
			await fs.stat(binaryPath);
			return binaryPath;
		} catch {
			return this.cliManager.fetchBinary(workspaceClient);
		}
	}

	/**
	 * Resolve server and CLI capabilities independently, disabling optional CLI
	 * features when its version can't be read.
	 */
	public async checkCompatibility(options: {
		workspaceClient: Api;
		binaryPath: string;
		baseUrl: string;
		safeHostname: string;
	}): Promise<Compatibility> {
		const { workspaceClient, binaryPath, baseUrl, safeHostname } = options;
		const buildInfo = await workspaceClient.getBuildInfo();
		const serverVersion = semver.parse(buildInfo.version);

		let parsedCliVersion: semver.SemVer | null;
		try {
			parsedCliVersion = semver.parse(await cliVersion(binaryPath));
		} catch {
			parsedCliVersion = null;
		}
		const cliFeatures = cliFeatureSet(parsedCliVersion);
		const serverFeatures = serverFeatureSet(serverVersion);
		// Report schemes verbatim; normalization and editor families belong to the server.
		const sessionApp =
			cliFeatures.customSessionAppNames && serverFeatures.customSessionAppNames
				? vscode.env.uriScheme || "vscode"
				: "vscode";
		const configDir = this.pathResolver.getGlobalConfigDir(safeHostname);
		const cliAuth = resolveCliAuth(
			vscode.workspace.getConfiguration(),
			cliFeatures,
			baseUrl,
			configDir,
		);
		return {
			serverFeatures,
			cliAuth,
			sessionApp,
		};
	}

	public async waitForWorkspaceReady(
		connection: WorkspaceConnection,
		workspace: Workspace,
		onChange: vscode.Event<Workspace>,
		startupMode: StartupMode,
	): Promise<ReadyWorkspace> {
		const { signal } = connection;
		const stateMachine = new WorkspaceStateMachine(
			connection,
			startupMode,
			this.serviceContainer,
		);
		try {
			const ready = await this.waitForReadyState(
				workspace,
				onChange,
				stateMachine,
				signal,
			);
			throwIfAborted(signal);
			return { workspace: ready, agentId: stateMachine.getAgentId() };
		} finally {
			stateMachine.dispose();
		}
	}

	private async waitForReadyState(
		workspace: Workspace,
		onChange: vscode.Event<Workspace>,
		stateMachine: WorkspaceStateMachine,
		signal: AbortSignal | undefined,
	): Promise<Workspace> {
		return vscodeProposed.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				cancellable: false,
				title: "Connecting to workspace",
			},
			async (progress) => {
				// While a build or prompt is in progress, only the latest snapshot matters.
				let latest = workspace;
				let changed = Promise.withResolvers<void>();
				const subscription = onChange((updated) => {
					latest = updated;
					changed.resolve();
				});
				const wait = <T>(promise: Promise<T>) =>
					signal ? raceWithAbort(promise, signal) : promise;
				try {
					while (true) {
						throwIfAborted(signal);
						const current = latest;
						if (await wait(stateMachine.processWorkspace(current, progress))) {
							return stateMachine.getWorkspace() ?? current;
						}
						await wait(changed.promise);
						changed = Promise.withResolvers<void>();
					}
				} catch (error) {
					throw toError(error);
				} finally {
					subscription.dispose();
				}
			},
		);
	}

	public async writeSshConfig(
		options: SshConfigOptions,
	): Promise<SshProperties> {
		try {
			this.logger.info("Updating SSH config...");
			return await this.updateSSHConfig(options);
		} catch (error) {
			this.logger.warn("Failed to configure SSH", error);
			throw error;
		}
	}

	/**
	 * Returns the --log-dir argument for the ProxyCommand after making sure it
	 * has been created.
	 */
	private async getLogArgs(logDir: string): Promise<string[]> {
		await fs.mkdir(logDir, { recursive: true });
		this.logger.info("SSH proxy diagnostics are being written to", logDir);
		return ["--log-dir", escapeProxyCommandPath(logDir), "-v"];
	}

	// updateSSHConfig updates the SSH configuration with a wildcard that handles
	// all Coder entries.
	private async updateSSHConfig({
		workspaceClient,
		parts,
		binaryPath,
		logDir,
		cliAuth,
		sessionApp,
		configFile,
		sshPath,
		signal,
	}: SshConfigOptions): Promise<SshProperties> {
		// Taken from the authority, so a legacy host keeps working.
		const { hostPrefix, safeHostname, sshHost } = parts;
		// The user's config gains one shared include.
		const userConfigPath =
			configFile ?? path.join(getSshHomeDir(), ".ssh", "config");
		// The CLI writes its block to the user's config, so read it from there.
		const configSshOptions = parseCoderSshOptions(
			await readSshConfig(userConfigPath),
		);

		const userConfigSsh = vscode.workspace
			.getConfiguration("coder")
			.get<string[]>("sshConfig", []);
		const userConfig = parseSshConfig(userConfigSsh);

		// The editor path writes to this file itself, so only Agents checks it.
		const editorConfigPath = getRemoteSshConfigFile();
		if (editorConfigPath && editorConfigPath !== userConfigPath) {
			await this.checkEditorSshOptions(
				userConfigPath,
				editorConfigPath,
				configSshOptions,
				userConfig,
			);
		}

		let deploymentSshConfig = {};
		try {
			throwIfAborted(signal);
			const deploymentConfig = await workspaceClient.getDeploymentSSHConfig();
			const { options, ignored } = validateDeploymentSshOptions(
				deploymentConfig.ssh_config_options,
			);
			deploymentSshConfig = options;
			if (ignored.length > 0) {
				this.logger.warn("Ignoring deployment SSH options", ignored);
				this.warnIgnoredSshOptions(safeHostname, ignored);
			}
			const forwardAgent = Object.keys(options).find(
				(key) => lowercase(key) === "forwardagent",
			);
			const userSetsForwardAgent = Object.keys({
				...userConfig,
				...configSshOptions,
			}).some((key) => lowercase(key) === "forwardagent");
			if (
				forwardAgent &&
				lowercase(options[forwardAgent]) === "yes" &&
				!userSetsForwardAgent &&
				!(await this.allowDeploymentForwardAgent(safeHostname))
			) {
				delete options[forwardAgent];
			}
		} catch (error) {
			if (!isAxiosError(error)) {
				throw error;
			}
			switch (error.response?.status) {
				case HttpStatusCode.NOT_FOUND: {
					// Deployment does not support overriding ssh config yet. Likely an
					// older version, just use the default.
					break;
				}
				default:
					throw error;
			}
		}

		const pinnedSshValues = {
			ProxyCommand: buildSshProxyCommand({
				pathResolver: this.pathResolver,
				binaryPath,
				cliAuth,
				logArgs: await this.getLogArgs(logDir),
				sessionApp,
				hostPrefix,
			}),
			StrictHostKeyChecking: "no",
			UserKnownHostsFile: "/dev/null",
			PermitLocalCommand: "no",
		};

		// Merge SSH config from three sources (highest to lowest priority):
		// 1. User's VS Code coder.sshConfig setting
		// 2. coder config-ssh --ssh-option flags from the CLI block
		// 3. Deployment SSH config from the coderd API, with the pinned values over it
		// Only 3 is allow listed; 1 and 2 are the user's own options.
		const sshConfigOverrides = mergeSshConfigValues(
			mergeSshConfigValues(
				mergeSshConfigValues(deploymentSshConfig, pinnedSshValues),
				configSshOptions,
			),
			userConfig,
		);

		const sshValues: SshValues = {
			Host: hostPrefix + `*`,
			...pinnedSshValues,
			ConnectTimeout: "0",
			LogLevel: "ERROR",
			ServerAliveInterval: "10",
			ServerAliveCountMax: "3",
			SendEnv: SESSION_TYPE_ENV,
		};

		// One file per (host prefix, deployment). Write it before including it,
		// so the include never dangles.
		throwIfAborted(signal);
		const coderConfigText = await writeCoderSshConfig(
			{
				path: this.pathResolver.getSshConfigPath(
					safeHostname,
					hostEditorId(sshHost),
				),
				permissions: createManagedPermissions(),
			},
			{ values: sshValues, overrides: sshConfigOverrides },
			this.logger,
		);
		const include = { dir: this.pathResolver.getSshConfigDir(), safeHostname };
		const userConfigText = await includeCoderSshConfig(
			userConfigPath,
			include,
			this.logger,
		);
		// Without -F, Git for Windows ssh reads its own home's config. When that
		// is the profile's config, the include is already there: no write.
		const gitConfigPath = getGitForWindowsSshConfigPath();
		if (!configFile && gitConfigPath) {
			try {
				await raceWithAbort(
					includeCoderSshConfig(gitConfigPath, include, this.logger),
					AbortSignal.timeout(GIT_SSH_CONFIG_TIMEOUT_MS),
				);
			} catch (error) {
				this.logger.warn(
					`Failed to include the Coder SSH config in ${gitConfigPath}, so Git for Windows ssh will not find Coder hosts`,
					error,
				);
			}
		}

		try {
			return await resolveSshProperties(sshPath, parts.sshHost, configFile);
		} catch (error) {
			if (error instanceof SshProxyCommandMissingError) {
				this.warnCoderSshConfigNotRead(sshPath, include.dir, error.configFiles);
			}
			this.logger.warn("ssh -G failed, parsing the SSH config instead", error);
			return computeSshProperties(
				parts.sshHost,
				`${coderConfigText}\n${userConfigText}`,
			);
		}
	}

	/**
	 * Both configs include the same generated host file, so writing it with
	 * different CLI options would change the editor's next connection.
	 */
	private async checkEditorSshOptions(
		userConfigPath: string,
		editorConfigPath: string,
		cliOptions: Record<string, string>,
		settings: Record<string, string>,
	): Promise<void> {
		const editorConfig = await readSshConfig(editorConfigPath);
		if (!hasCoderSshInclude(editorConfig)) {
			return;
		}
		if (
			!isDeepStrictEqual(
				effectiveSshOptions(cliOptions, settings),
				effectiveSshOptions(parseCoderSshOptions(editorConfig), settings),
			)
		) {
			throw new Error(
				`"${userConfigPath}" and the editor's "${editorConfigPath}" both include the Coder SSH host but have conflicting "coder config-ssh" options. Match the options, override them in "coder.sshConfig", or remove the Coder Include from "${editorConfigPath}" if you no longer use it.`,
			);
		}
	}

	/** ssh ran but missed the include, so the connection will fail. */
	private warnCoderSshConfigNotRead(
		sshPath: string | undefined,
		includeDir: string,
		configFiles: string[],
	): void {
		const ssh = sshPath ? `The ssh at ${sshPath}` : "The ssh on your PATH";
		const read = configFiles.join(", ") || "no SSH config";
		void vscode.window.showWarningMessage(
			escapeNotificationLinks(
				`${ssh} did not read the Coder SSH config in ${includeDir}, so it cannot reach Coder workspaces. It read ${read}. Check which ssh runs and which home directory it uses.`,
			),
		);
	}

	/** Asks once per deployment before applying its `ForwardAgent yes`. */
	private async allowDeploymentForwardAgent(
		safeHostname: string,
	): Promise<boolean> {
		const memento = this.mementoManager;
		const saved = memento.getForwardAgentConsent(safeHostname);
		if (saved !== undefined) {
			return saved;
		}
		const allow = "Allow";
		const deny = "Don't Allow";
		const choice = await vscode.window.showWarningMessage(
			"The Coder deployment asks to forward your SSH agent to workspaces",
			{
				modal: true,
				detail:
					'Workspaces can use your SSH keys while you are connected. To change this later, set ForwardAgent in the "coder.sshConfig" setting.',
			},
			allow,
			deny,
		);
		if (choice === undefined) {
			return false;
		}
		await memento.setForwardAgentConsent(safeHostname, choice === allow);
		return choice === allow;
	}

	/** Stays hidden while every ignored option was already dismissed. */
	private warnIgnoredSshOptions(safeHostname: string, ignored: string[]): void {
		const memento = this.mementoManager;
		const dismissed = new Set(memento.getDismissedSshOptions(safeHostname));
		const keys = ignored.map(lowercase);
		if (keys.every((key) => dismissed.has(key))) {
			return;
		}
		const dontShow = "Don't Show Again";
		void vscode.window
			.showWarningMessage(
				`Ignored SSH options from the Coder deployment that could expose your machine: ${ignored.join(", ")}. To use them, add them to the "coder.sshConfig" setting.`,
				dontShow,
			)
			.then((choice) =>
				choice === dontShow
					? memento.addDismissedSshOptions(safeHostname, keys)
					: undefined,
			);
	}
}

interface ProxyCommandOptions {
	pathResolver: PathResolver;
	binaryPath: string;
	cliAuth: CliAuth;
	logArgs: string[];
	sessionApp: string;
	hostPrefix: string;
}

/** SSH ProxyCommand using wildcard workspace hosts. */
export function buildSshProxyCommand(options: ProxyCommandOptions): string {
	// Make sure to update the `coder.sshFlags` description if we add more internal flags here!
	const internalFlags = [
		"--stdio",
		`--usage-app=${escapeCommandArg(options.sessionApp)}`,
		"--network-info-dir",
		escapeProxyCommandPath(options.pathResolver.getNetworkInfoPath()),
		...options.logArgs,
		"--ssh-host-prefix",
		options.hostPrefix,
		"%h",
	];
	// User SSH flags are included first; internally-managed flags
	// are appended last so they take precedence.
	const configs = vscode.workspace.getConfiguration();
	const userSshFlags = getSshFlags(configs);
	const globalFlags = getGlobalShellFlags(configs, options.cliAuth);
	return `${escapeProxyCommandPath(options.binaryPath)} ${globalFlags.join(" ")} ssh ${[...userSshFlags, ...internalFlags].join(" ")}`;
}

/**
 * Merged options with lowercase keys. An empty value is a removal, which the
 * merge keeps only for keys it did not see.
 */
function effectiveSshOptions(
	cli: Record<string, string>,
	settings: Record<string, string>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(mergeSshConfigValues(cli, settings))
			.filter(([, value]) => value !== "")
			.map(([key, value]) => [lowercase(key), value]),
	);
}
