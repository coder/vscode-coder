import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { NotifiableError } from "@/error/notifiableError";

class TestError extends NotifiableError {
	async showNotification(
		title?: string,
		options?: { modal?: boolean },
	): Promise<void> {
		await this.showErrorMessage(title, options, "Action");
	}
}

describe("NotifiableError", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	interface DisplayCase {
		name: string;
		title?: string;
		modal?: boolean;
		message: string;
	}
	it.each<DisplayCase>([
		{ name: "toast with title", title: "Failed", message: "Failed: boom" },
		{ name: "toast without title", message: "boom" },
		{ name: "modal", title: "Failed", modal: true, message: "Failed" },
	])("shows a $name", async ({ title, modal, message }) => {
		await new TestError("boom").showNotification(title, { modal });
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
			message,
			{ modal: modal ?? false, useCustom: modal ?? false, detail: "boom" },
			"Action",
		);
	});
});
