import { describe, expect, it } from "vitest";
import * as vscode from "vscode";

import { workspace as createWorkspace } from "@repo/mocks";

import { createTestCommands } from "../mocks/commands";
import { MockConfigurationProvider } from "../mocks/testHelpers";

const BASE_URL = "https://dev.coder.com";

describe("openWorkspaceInDashboard", () => {
	it.each([
		["workspace", ""],
		["settings", "/settings"],
		["sharing", "/settings/sharing"],
	] as const)("opens the %s page", async (page, path) => {
		new MockConfigurationProvider();
		const commands = createTestCommands({ baseUrl: BASE_URL });

		await commands.openWorkspaceInDashboard(
			createWorkspace({ owner_name: "foo", name: "bar" }),
			page,
		);

		expect(vscode.env.openExternal).toHaveBeenCalledWith(
			vscode.Uri.parse(`${BASE_URL}/@foo/bar${path}`),
		);
	});
});
