import * as vscode from "vscode";

import { vscodeProposed } from "../vscode/proposed";

import type { CoderApi } from "../api/coderApi";
import type { Logger } from "../logging/logger";
import type { MementoManager } from "../storage/mementoManager";
import type { SupportBundleKind } from "../supportBundle/command";

export interface ConnectionFailurePromptOptions {
	readonly safeHostname: string;
	readonly remoteAuthority: string;
	readonly workspaceName: string;
	readonly client: Pick<CoderApi, "getBuildInfo">;
	readonly mementoManager: MementoManager;
	readonly logger: Logger;
}

/**
 * Offers a support bundle after a connection failure. The failure stays
 * stored until a bundle is saved or the user dismisses the offer, so the
 * next successful connection offers it again.
 */
export class ConnectionFailurePrompt {
	public constructor(
		private readonly options: ConnectionFailurePromptOptions,
	) {}

	/**
	 * Offers a bundle for a failure stored by an earlier window, once VS Code
	 * connects to the remote. Never throws.
	 */
	public async offerForPreviousFailure(): Promise<void> {
		const { mementoManager, safeHostname, remoteAuthority, workspaceName } =
			this.options;
		if (mementoManager.getConnectionFailure(safeHostname) !== remoteAuthority) {
			return;
		}
		try {
			await this.waitForConnection();
		} catch (error) {
			this.options.logger.debug(
				"Not offering a support bundle for the previous failure; the connection failed",
				error,
			);
			return;
		}
		this.showPrompt(
			`The previous connection to ${workspaceName} failed. Create a support bundle to capture diagnostics?`,
		);
	}

	/**
	 * Stores the failure, then offers a support bundle if the deployment is
	 * reachable, since the bundle needs it. Never throws.
	 */
	public async offerForFailure(): Promise<void> {
		const {
			client,
			mementoManager,
			safeHostname,
			remoteAuthority,
			workspaceName,
			logger,
		} = this.options;
		try {
			await mementoManager.setConnectionFailure(safeHostname, remoteAuthority);
		} catch (error) {
			logger.warn("Could not store the connection failure", error);
		}
		try {
			await client.getBuildInfo();
		} catch (error) {
			logger.info(
				"Deployment is unreachable; offering a support bundle on the next connection",
				error,
			);
			return;
		}
		this.showPrompt(
			`The connection to ${workspaceName} failed. Create a support bundle to capture diagnostics?`,
		);
	}

	/**
	 * Shows the notification without awaiting it: it can close without
	 * resolving, which keeps the failure stored for the next connection.
	 */
	private showPrompt(message: string): void {
		void vscodeProposed.window
			.showErrorMessage(message, "Create Support Bundle")
			.then(
				(choice) => this.handleChoice(choice),
				(error: unknown) =>
					this.options.logger.warn(
						"Could not show the support bundle prompt",
						error,
					),
			);
	}

	/** Keeps the failure stored unless a deployment bundle was saved or the offer was dismissed. */
	private async handleChoice(choice: string | undefined): Promise<void> {
		const { mementoManager, safeHostname, logger } = this.options;
		try {
			if (choice === "Create Support Bundle") {
				const kind = await vscodeProposed.commands.executeCommand<
					SupportBundleKind | undefined
				>("coder.supportBundle");
				if (kind !== "deployment") {
					return;
				}
			}
			await mementoManager.clearConnectionFailure(safeHostname);
		} catch (error) {
			logger.warn("Could not create the support bundle", error);
		}
	}

	/**
	 * Resolves once VS Code is connected, and rejects if it cannot connect.
	 * VS Code registers the remote file system after its first request over
	 * the connection, and holds file system calls until then:
	 * https://github.com/microsoft/vscode/blob/e54c42b3917fa85e6f8e7c1eef3853f4db66cef6/src/vs/workbench/services/remote/common/remoteFileSystemProviderClient.ts#L20-L49
	 */
	private async waitForConnection(): Promise<void> {
		await vscode.workspace.fs.stat(
			vscode.Uri.from({
				scheme: "vscode-remote",
				authority: this.options.remoteAuthority,
				path: "/",
			}),
		);
	}
}
