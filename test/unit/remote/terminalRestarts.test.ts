import { expect, it } from "vitest";

import { preventTerminalRestarts } from "@/remote/terminalRestarts";

import { MockTerminal } from "../../mocks/testHelpers";

import type * as vscode from "vscode";

it("writes nothing to terminals VS Code may restart, even after one fails", () => {
	const closed = new MockTerminal();
	closed.sendText.mockImplementation(() => {
		throw new Error("Terminal has already been disposed");
	});
	const used = Object.assign(new MockTerminal(), {
		state: { isInteractedWith: true, shell: undefined },
	});
	const custom = new MockTerminal({
		name: "custom",
		pty: {} as vscode.Pseudoterminal,
	});
	const untouched = new MockTerminal();

	preventTerminalRestarts([closed, used, custom, untouched]);

	expect(untouched.sendText.mock.calls).toEqual([["", false]]);
	expect(used.sendText).not.toHaveBeenCalled();
	expect(custom.sendText).not.toHaveBeenCalled();
});
