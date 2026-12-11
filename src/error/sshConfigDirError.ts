import * as vscode from "vscode";

import { NotifiableError } from "./notifiableError";

/** VS Code's error when a UNC host is not allowed. */
const UNC_BLOCKED_REGEX = /UNC host .* access is not allowed/i;

/** The generated SSH config could not be written to its directory. */
export class SshConfigDirError extends NotifiableError {
	constructor(directory: string, cause: unknown) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		const unc = UNC_BLOCKED_REGEX.test(reason)
			? ' Or allow its host in "security.allowedUNCHosts".'
			: "";
		super(
			`Could not write the Coder SSH config to ${directory}: ${reason}. Set "coder.sshConfigDirectory" or CODER_SSH_CONFIG_DIR to a folder you can write to, then reconnect.${unc}`,
			{ cause },
		);
		this.name = "SshConfigDirError";
	}

	async showNotification(
		title?: string,
		options?: { modal?: boolean },
	): Promise<void> {
		const openSetting = "Open Setting";
		const action = await this.showErrorMessage(title, options, openSetting);
		if (action === openSetting) {
			await vscode.commands.executeCommand(
				"workbench.action.openSettings",
				"coder.sshConfigDirectory",
			);
		}
	}
}
