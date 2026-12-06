/** `renderer.log` excerpts, written the way VS Code and Cursor log them. */

const MANAGEMENT = "[remote-connection][Management   ][a1b2c…][reconnect]";
const EXTENSION_HOST = "[remote-connection][ExtensionHost][d3e4f…][reconnect]";

/** Timestamps each entry; continuation lines like stack frames have none. */
function logEntries(...entries: string[]): string {
	return entries.map((entry) => `2026-12-03 10:00:00.000 ${entry}\n`).join("");
}

export const MANAGEMENT_RECONNECTING = logEntries(
	`[info] ${MANAGEMENT} starting reconnecting loop. You can get more information with the trace log level.`,
	`[info] ${MANAGEMENT} starting reconnection with grace time: 10800000ms (10800s)`,
	`[info] ${MANAGEMENT} resolving connection...`,
	`[info] ${MANAGEMENT} connecting to 127.0.0.1:4100...`,
	`[info] ${MANAGEMENT} A network error occurred while trying to reconnect, will try again...`,
);

export const MANAGEMENT_GAVE_UP = logEntries(
	`[error] ${MANAGEMENT} A permanent error occurred in the reconnecting loop! Will give up now! Error:`,
	"[error] Error: Connection error: Unknown reconnection token (seen before)\n    at RemoteSocketFactoryService.connect (file:///app/out/main.js:1:2)",
);

export const MANAGEMENT_NO_GRACE_TIME = logEntries(
	`[info] ${MANAGEMENT} starting reconnection with grace time: 0ms (0s)`,
	`[error] ${MANAGEMENT} reconnection grace time is set to 0ms, will not attempt to reconnect.`,
);

export const CURSOR_MANAGEMENT_GAVE_UP = logEntries(
	`[error] ${MANAGEMENT} A RemoteAuthorityResolverError occurred while trying to reconnect. Will give up now! Error: Connection to Cursor server failed`,
);

export const EXTENSION_HOST_GAVE_UP = logEntries(
	`[error] ${EXTENSION_HOST} An unknown error occurred while trying to reconnect, since this is an unknown case, it will be treated as a permanent error! Will give up now! Error:`,
	"[error] Error: read ECONNRESET",
);

export const EXTENSION_HOST_RESTARTED = logEntries(
	"[error] Extension host (Remote) terminated unexpectedly. No extensions were activated.",
	"[info] Automatically restarting the remote extension host.",
);

export const CURSOR_EXTENSION_HOST_RESTARTED = logEntries(
	"[info] Remote extension host connection was lost without a crash on record. Quietly restarting the remote extension host.",
);

export const CURSOR_EXTENSION_HOST_NOT_RESTARTED = logEntries(
	"[error] Remote extension host connection was lost repeatedly without a crash on record. Not restarting the remote extension host again.",
);

export const INITIAL_CONNECTION_FAILED = logEntries(
	"[error] [remote-connection][attempt 1] An error occurred in initial connection! Will retry... Error:",
	"[error] [remote-connection][attempt 5]  An error occurred in initial connection! It will be treated as a permanent error. Error:",
);

export const CURSOR_INITIAL_CONNECTION_FAILED = logEntries(
	"[error] [remote-connection][attempt 5] An error occurred in initial connection! It will be treated as a permanent error. Error: timed out",
);
