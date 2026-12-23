import type * as vscode from "vscode";

/**
 * When extension variables change, VS Code restarts terminals that were never
 * written to, killing what they run. An empty write prevents that without
 * reaching the shell. Undocumented, so an integration test guards it.
 */
export function preventTerminalRestarts(
	terminals: readonly vscode.Terminal[],
): void {
	for (const terminal of terminals) {
		if (terminal.state.isInteractedWith || "pty" in terminal.creationOptions) {
			continue;
		}
		try {
			terminal.sendText("", false);
		} catch {
			// Already closed.
		}
	}
}
