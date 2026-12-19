/** Cancellation by the user or an AbortSignal; callers treat it as a quiet stop. */
export class AbortError extends Error {
	constructor(message = "Aborted") {
		super(message);
		this.name = "AbortError";
	}
}

/** Check whether an unknown thrown value is an AbortError (signal cancellation). */
export function isAbortError(error: unknown): error is Error {
	return error instanceof Error && error.name === "AbortError";
}

/**
 * Like AbortSignal.throwIfAborted() but coerces non-Error reasons (e.g. the
 * default DOMException) to a named AbortError so isAbortError matches them.
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
	if (!signal?.aborted) return;
	throw toAbortError(signal.reason);
}

/** The error every abort point throws for `reason`: the reason itself, or an AbortError. */
export function toAbortError(reason: unknown): Error {
	return reason instanceof Error ? reason : new AbortError();
}

/**
 * Await `promise`, rejecting with an AbortError as soon as `signal` aborts.
 * The underlying work is abandoned, not stopped; use for operations that
 * cannot take a signal themselves.
 */
export async function raceWithAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	throwIfAborted(signal);
	let onAbort!: () => void;
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => reject(toAbortError(signal.reason));
	});
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
