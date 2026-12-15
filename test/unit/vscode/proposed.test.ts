import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { vscodeProposed } from "@/vscode/proposed";

describe("vscodeProposed without Remote SSH", () => {
	beforeEach(() => vi.clearAllMocks());

	it.each([
		"showInformationMessage",
		"showWarningMessage",
		"showErrorMessage",
	] as const)("drops useCustom from %s options", async (method) => {
		const options = Object.freeze({ modal: true, useCustom: true });
		vi.mocked(vscode.window[method]).mockResolvedValueOnce(undefined);
		await vscodeProposed.window[method]("Confirm", options, "Continue");
		expect(vscode.window[method]).toHaveBeenCalledWith(
			"Confirm",
			{ modal: true, useCustom: false },
			"Continue",
		);
	});

	it("passes string items and other window members through", async () => {
		await vscodeProposed.window.showWarningMessage("Warning", "Continue");
		expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
			"Warning",
			"Continue",
		);
		expect(vscodeProposed.window.withProgress).toBe(vscode.window.withProgress);
	});
});

it("keeps useCustom once the resolver's API is initialized", async () => {
	vi.resetModules();
	const proposed = await import("@/vscode/proposed");
	const showErrorMessage = vi.fn();
	proposed.initVscodeProposed({
		...vscode,
		window: { ...vscode.window, showErrorMessage },
	});
	const options = { modal: true, useCustom: true };
	await proposed.vscodeProposed.window.showErrorMessage("Failed", options);
	expect(showErrorMessage).toHaveBeenCalledWith("Failed", options);
});
