import { vscodeProposed } from "../vscode/proposed";

/** An error that shows itself to the user, with its own actions. */
export abstract class NotifiableError extends Error {
	/** Human-friendly text for display. */
	get detail(): string {
		return this.message;
	}

	/** Show the error; a toast unless `modal` is set. */
	abstract showNotification(
		title?: string,
		options?: { modal?: boolean },
	): Promise<void>;

	protected showErrorMessage<T extends string>(
		title?: string,
		options?: { modal?: boolean },
		...items: T[]
	): Thenable<T | undefined> {
		const modal = options?.modal ?? false;
		const message =
			!modal && title ? `${title}: ${this.detail}` : title || this.detail;
		return vscodeProposed.window.showErrorMessage(
			message,
			{ modal, useCustom: modal, detail: this.detail },
			...items,
		);
	}
}
