import * as vscode from "vscode";
import { z } from "zod";

import { removeTrailingSlashes } from "../common/url";

import type { CoderApi } from "../api/coderApi";
import type { SessionState } from "../deployment/sessionStore";
import type { Logger } from "../logging/logger";

type DiscoveryClient = Pick<CoderApi, "getExperiments" | "getAxiosInstance">;

const MCP_SERVER_PROVIDER_ID = "coder";
const MCP_ENDPOINT = "/api/experimental/mcp/http";
const ENABLED_SETTING = "coder.mcpServer.enabled";

const httpUrl = z.url({ protocol: /^https?$/ });
const resourceMetadata = z.object({
	resource: httpUrl,
	authorization_servers: z.array(httpUrl).min(1),
});

/**
 * Registers the Coder MCP server provider. Returns undefined when the editor
 * lacks the MCP API, as some VS Code forks do.
 */
export function registerMcpServerProvider(
	client: DiscoveryClient,
	sessionState: SessionState,
	logger: Logger,
): vscode.Disposable | undefined {
	const provider = new McpServerProvider(client, sessionState, logger);
	try {
		const registration = vscode.lm.registerMcpServerDefinitionProvider(
			MCP_SERVER_PROVIDER_ID,
			provider,
		);
		return {
			dispose: () => {
				registration.dispose();
				provider.dispose();
			},
		};
	} catch (error) {
		provider.dispose();
		logger.info("This editor does not support MCP server definitions", error);
		return undefined;
	}
}

/**
 * Offers the deployment's hosted MCP server, when it serves one, to VS Code
 * chat and the Agents window. VS Code signs in to it with its own OAuth flow,
 * so the definition carries no credentials.
 */
export class McpServerProvider
	implements vscode.McpServerDefinitionProvider, vscode.Disposable
{
	readonly #onDidChange = new vscode.EventEmitter<void>();
	readonly #disposables: vscode.Disposable[] = [];
	#serverUrl: string | undefined;
	#generation = 0;

	public readonly onDidChangeMcpServerDefinitions = this.#onDidChange.event;

	public constructor(
		private readonly client: DiscoveryClient,
		private readonly sessionState: SessionState,
		private readonly logger: Logger,
	) {
		this.#disposables.push(
			this.sessionState.onDidChange(() => void this.refresh()),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration(ENABLED_SETTING)) {
					void this.refresh();
				}
			}),
		);
		void this.refresh();
	}

	public provideMcpServerDefinitions(): vscode.McpHttpServerDefinition[] {
		if (!this.#serverUrl) {
			return [];
		}
		return [
			new vscode.McpHttpServerDefinition(
				"Coder",
				vscode.Uri.parse(this.#serverUrl),
			),
		];
	}

	public dispose(): void {
		this.#generation++;
		for (const disposable of this.#disposables) {
			disposable.dispose();
		}
		this.#onDidChange.dispose();
	}

	private async refresh(): Promise<void> {
		const session = this.sessionState.current;
		// Toggling the setting supersedes pending checks even within one session.
		const generation = ++this.#generation;
		const enabled = vscode.workspace
			.getConfiguration()
			.get<boolean>(ENABLED_SETTING, true);
		if (!enabled || session.kind !== "signedIn") {
			this.setServerUrl(undefined);
			return;
		}
		const serverUrl = `${removeTrailingSlashes(session.deployment.url)}${MCP_ENDPOINT}`;
		if (this.#serverUrl !== serverUrl) {
			this.setServerUrl(undefined);
		}
		const available = await this.isServerAvailable(generation);
		if (generation === this.#generation) {
			this.setServerUrl(available ? serverUrl : undefined);
		}
	}

	/**
	 * The endpoint authenticates before checking its gates, so an
	 * unauthenticated probe returns 401 even when disabled. Check the gates
	 * directly: the `mcp-server-http` experiment and the OAuth2 provider, whose
	 * resource metadata VS Code needs to sign in.
	 */
	private async isServerAvailable(generation: number): Promise<boolean> {
		try {
			const experiments = await this.client.getExperiments();
			if (generation !== this.#generation) {
				return false;
			}
			if (!experiments.includes("mcp-server-http")) {
				this.logger.debug("Coder MCP server unavailable: experiment disabled");
				return false;
			}
			const { status, data } = await this.client
				.getAxiosInstance()
				.get<unknown>(`/.well-known/oauth-protected-resource${MCP_ENDPOINT}`, {
					// A metadata 401 must not trigger the shared client's session recovery.
					validateStatus: () => true,
				});
			return status === 200 && resourceMetadata.safeParse(data).success;
		} catch {
			this.logger.debug("Coder MCP server unavailable");
			return false;
		}
	}

	private setServerUrl(url: string | undefined): void {
		if (this.#serverUrl === url) {
			return;
		}
		this.#serverUrl = url;
		this.#onDidChange.fire();
	}
}
