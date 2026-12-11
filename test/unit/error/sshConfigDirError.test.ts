import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { SshConfigDirError } from "@/error/sshConfigDirError";

describe("SshConfigDirError", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	interface ChoiceCase {
		choice: string | undefined;
		opens: boolean;
	}
	it.each<ChoiceCase>([
		{ choice: "Open Setting", opens: true },
		{ choice: undefined, opens: false },
	])("opens the setting: $opens", async ({ choice, opens }) => {
		vi.mocked(vscode.window.showErrorMessage).mockResolvedValueOnce(
			choice as unknown as vscode.MessageItem,
		);
		await new SshConfigDirError("/dir", new Error("x")).showNotification(
			"Failed to open workspace",
		);
		expect(vi.mocked(vscode.commands.executeCommand).mock.calls).toEqual(
			opens
				? [["workbench.action.openSettings", "coder.sshConfigDirectory"]]
				: [],
		);
	});
});
