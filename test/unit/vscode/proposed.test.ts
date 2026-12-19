import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { vscodeProposed } from "@/vscode/proposed";

describe("vscodeProposed dialogs", () => {
	beforeEach(() => vi.clearAllMocks());

	it.each([
		"showInformationMessage",
		"showWarningMessage",
		"showErrorMessage",
	] as const)(
		"downgrades only the custom option in %s without Remote SSH",
		async (method) => {
			const options = Object.freeze({
				modal: true,
				detail: "Details",
				useCustom: true,
			});
			const action = { title: "Continue" };
			vi.mocked(vscode.window[method]).mockResolvedValueOnce(action);
			const result = await vscodeProposed.window[method](
				"Confirm",
				options,
				action,
			);
			expect(result).toBe(action);
			expect(vscode.window[method]).toHaveBeenCalledWith(
				"Confirm",
				{ ...options, useCustom: false },
				action,
			);
		},
	);

	it("preserves both action overloads and non-dialog methods", async () => {
		const item = { title: "Continue", useCustom: true };
		await vscodeProposed.window.showWarningMessage("Warning", item);
		await vscodeProposed.window.showWarningMessage("Warning", "Continue");
		expect(vscode.window.showWarningMessage).toHaveBeenNthCalledWith(
			1,
			"Warning",
			item,
		);
		expect(vscode.window.showWarningMessage).toHaveBeenNthCalledWith(
			2,
			"Warning",
			"Continue",
		);
		expect(vscodeProposed.window.withProgress).toBe(vscode.window.withProgress);
	});
});

it("uses the resolver's custom dialogs after initialization", async () => {
	vi.resetModules();
	const proposed = await import("@/vscode/proposed");
	const showErrorMessage = vi.fn().mockResolvedValue("Retry");
	const resolver = {
		...vscode,
		window: { ...vscode.window, showErrorMessage },
	};
	proposed.initVscodeProposed(resolver);
	const options = { modal: true, useCustom: true };
	expect(
		await proposed.vscodeProposed.window.showErrorMessage(
			"Failed",
			options,
			"Retry",
		),
	).toBe("Retry");
	expect(showErrorMessage).toHaveBeenCalledWith("Failed", options, "Retry");
});
