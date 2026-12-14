import { throwIfAborted } from "../error/abort";
import { watchWorkspaceChanges } from "../workspace/workspaceMonitor";

import { parseRemoteAuthority } from "./authority";
import { type ConnectionSetup, resolveReadyAgent } from "./connectionSetup";

import type {
	Workspace,
	WorkspaceAgent,
} from "coder/site/src/api/typesGenerated";

import type { CoderApi } from "../api/coderApi";
import type { ServiceContainer } from "../container";
import type { ConnectionTrace } from "../instrumentation/remoteSetup";

interface AgentsWindowConnectionOptions {
	client: CoderApi;
	baseUrl: string;
	workspace: Workspace;
	remoteAuthority: string;
	connectionSetup: ConnectionSetup;
	serviceContainer: ServiceContainer;
	trace: ConnectionTrace;
	signal: AbortSignal;
}

/**
 * Start the workspace if needed and write the SSH config the Agents window
 * connects with. The Agents window has no Remote-SSH and runs plain `ssh`
 * against `~/.ssh/config`, so the config goes there.
 *
 * Returns the workspace and agent once the agent is ready.
 */
export async function prepareAgentsWindowConnection(
	options: AgentsWindowConnectionOptions,
): Promise<{ workspace: Workspace; agent: WorkspaceAgent }> {
	const { baseUrl, client, connectionSetup, serviceContainer, trace, signal } =
		options;
	const parts = parseRemoteAuthority(options.remoteAuthority);
	if (!parts) {
		throw new Error(`Not a Coder remote authority: ${options.remoteAuthority}`);
	}

	const connection = await connectionSetup.prepareConnection(
		client,
		baseUrl,
		parts,
		trace,
		signal,
	);
	await trace.phase("cli_configure", () => {
		// The extension client is rebound on sign-in. Never pair its next token with this URL.
		throwIfAborted(signal);
		return serviceContainer
			.getCliManager()
			.configure(baseUrl, client.getSessionToken() ?? "");
	});

	throwIfAborted(signal);
	const monitor = await trace.phase("workspace_monitor_setup", () =>
		watchWorkspaceChanges(
			options.workspace,
			client,
			serviceContainer.getLogger(),
		),
	);
	const ready = await trace
		.phase("workspace_ready", () =>
			connectionSetup.waitForWorkspaceReady(
				connection,
				options.workspace,
				monitor.onChange.event,
				"none",
			),
		)
		.finally(() => monitor.dispose());
	throwIfAborted(signal);
	const agent = resolveReadyAgent(ready);

	await trace.phase("ssh_config_write", () =>
		connectionSetup.writeSshConfig({
			...connection,
			logDir: serviceContainer.getPathResolver().getProxyLogPath(),
			configFile: undefined,
			sshPath: undefined,
		}),
	);
	return { workspace: ready.workspace, agent };
}
