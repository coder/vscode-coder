/** A remote connection event that VS Code writes to the window log. */
export type WindowLogEvent =
	| "initial_connection_failed"
	| "management_connection_lost"
	| "extension_host_connection_lost"
	| "extension_host_restarted";

const WINDOW_LOG_PATTERNS: ReadonlyArray<{
	readonly event: WindowLogEvent;
	readonly pattern: RegExp;
}> = [
	// Every initial attempt failed. Cursor logs one space after `]`, not two.
	// https://github.com/microsoft/vscode/blob/e54c42b3917fa85e6f8e7c1eef3853f4db66cef6/src/vs/platform/remote/common/remoteAgentConnection.ts#L451
	{
		event: "initial_connection_failed",
		pattern:
			/\[remote-connection\]\[attempt \d+\]\s+An error occurred in initial connection! It will be treated as a permanent error/,
	},
	// The reconnect loop gave up, or the grace time is zero. Cursor appends
	// the error to the line.
	// https://github.com/microsoft/vscode/blob/e54c42b3917fa85e6f8e7c1eef3853f4db66cef6/src/vs/platform/remote/common/remoteAgentConnection.ts#L664-L741
	{
		event: "management_connection_lost",
		pattern:
			/\[remote-connection\]\[Management\s*\].*(?:Will give up now!|will not attempt to reconnect)/,
	},
	{
		event: "extension_host_connection_lost",
		pattern:
			/\[remote-connection\]\[ExtensionHost\s*\].*(?:Will give up now!|will not attempt to reconnect)/,
	},
	// Logged at info level. Cursor says "Quietly".
	// https://github.com/microsoft/vscode/blob/e54c42b3917fa85e6f8e7c1eef3853f4db66cef6/src/vs/workbench/services/extensions/common/abstractExtensionService.ts#L925
	{
		event: "extension_host_restarted",
		pattern: /(?:Automatically|Quietly) restarting the remote extension host\./,
	},
];

export function parseWindowLogLine(line: string): WindowLogEvent | undefined {
	return WINDOW_LOG_PATTERNS.find(({ pattern }) => pattern.test(line))?.event;
}
