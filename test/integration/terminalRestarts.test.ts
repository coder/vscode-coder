import * as assert from "assert";
import * as vscode from "vscode";

import { preventTerminalRestarts } from "../../src/remote/terminalRestarts";

test("VS Code restarts only unprotected terminals when variables change", async function () {
	// VS Code answers a query that Windows sends in every new local terminal,
	// so it counts them all as written to and never restarts them.
	if (process.platform === "win32") {
		this.skip();
	}
	this.timeout(60_000);
	const variables = await vscode.extensions
		.getExtension<vscode.EnvironmentVariableCollection>(
			"coder-test.terminal-env",
		)
		?.activate();
	assert.ok(variables);
	const guarded = await openTerminal();
	const unguarded = await openTerminal();
	const guardedPid = await guarded.processId;
	preventTerminalRestarts([guarded]);

	// Reconnecting sets the variables, then removes them.
	await restartOf(unguarded, () => variables.replace("CODER_TEST", "1"));
	await restartOf(unguarded, () => variables.delete("CODER_TEST"));

	assert.strictEqual(await guarded.processId, guardedPid);
});

/** Opens a terminal as a user would: VS Code never restarts an extension's own. */
async function openTerminal(): Promise<vscode.Terminal> {
	const opened = new Promise<vscode.Terminal>((resolve) => {
		vscode.window.onDidOpenTerminal(resolve);
	});
	await vscode.commands.executeCommand("workbench.action.terminal.new");
	return opened;
}

async function restartOf(terminal: vscode.Terminal, change: () => void) {
	const pid = await terminal.processId;
	change();
	while ((await terminal.processId) === pid) {
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}
