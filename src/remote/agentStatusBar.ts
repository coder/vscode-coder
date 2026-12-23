import * as vscode from "vscode";

import {
	formatEventLabel,
	getEventValue,
	type AgentMetadataEvent,
} from "../api/agentMetadata";
import {
	formatUsage,
	fullerScope,
	samplePressure,
	usagePercent,
	type MemoryUsage,
} from "../memory/usage";

import type { MemoryStatus } from "../memory/pressure";

const SHOW_TOP_PROCESSES_COMMAND = "coder.workspace.showTopProcesses";
const RESTART_COMMAND = "coder.workspace.restart";
const WARNING_ACTIONS = `[$(list-flat) Top processes](command:${SHOW_TOP_PROCESSES_COMMAND} "Open top. Its memory summary covers the whole machine.") · [$(debug-restart) Restart](command:${RESTART_COMMAND} "Restart the workspace")`;

/** The template's agent metadata, empty when it has none. */
export type AgentMetadataState =
	| { readonly kind: "values"; readonly events: readonly AgentMetadataEvent[] }
	| { readonly kind: "error"; readonly message: string };

/**
 * The agent status bar item combines server-supplied agent metadata with
 * memory measured by the extension. Memory joins the text only when it needs
 * attention or there is no metadata; the background color is reserved for
 * memory, so color always means the user should act.
 */
export class AgentStatusBar implements vscode.Disposable {
	private metadata: AgentMetadataState = { kind: "values", events: [] };
	private memory: MemoryStatus = { state: "unavailable" };

	public constructor(private readonly item: vscode.StatusBarItem) {}

	public setMetadata(metadata: AgentMetadataState): void {
		this.metadata = metadata;
		this.render();
	}

	public setMemory(memory: MemoryStatus): void {
		this.memory = memory;
		this.render();
	}

	public dispose(): void {
		this.item.dispose();
	}

	private render(): void {
		const high = this.memory.state === "high";
		const parts: string[] = [];
		if (this.metadata.kind === "error") {
			parts.push("$(warning) Agent Status Unavailable");
		} else if (this.metadata.events.length > 0) {
			parts.push(`$(dashboard) ${getEventValue(this.metadata.events[0])}`);
		}
		if (this.memory.state !== "unavailable" && (high || parts.length === 0)) {
			const { usage } = fullerScope(this.memory.sample);
			const icon = high ? "$(warning)" : "$(dashboard)";
			parts.push(`${icon} Memory ${usagePercent(usage)}%`);
		}
		if (parts.length === 0) {
			this.item.hide();
			return;
		}
		this.item.text = parts.join(" · ");
		this.item.tooltip = renderTooltip(this.metadata, this.memory);
		this.item.backgroundColor = high
			? new vscode.ThemeColor("statusBarItem.warningBackground")
			: undefined;
		this.item.command = high ? SHOW_TOP_PROCESSES_COMMAND : undefined;
		this.item.show();
	}
}

function renderTooltip(
	metadata: AgentMetadataState,
	memory: MemoryStatus,
): vscode.MarkdownString {
	const md = new vscode.MarkdownString();
	md.isTrusted = {
		enabledCommands: [SHOW_TOP_PROCESSES_COMMAND, RESTART_COMMAND],
	};
	md.supportThemeIcons = true;

	const metadataLines =
		metadata.kind === "error"
			? [metadata.message]
			: metadata.events.map(formatEventLabel);
	if (metadataLines.length > 0) {
		md.appendMarkdown("**Agent metadata**");
		// Template-defined values are untrusted, so they go in as plain text.
		for (const line of metadataLines) {
			md.appendMarkdown("  \n").appendText(line);
		}
	}
	if (memory.state === "unavailable") {
		return md;
	}

	if (metadataLines.length > 0) {
		md.appendMarkdown("\n\n");
	}
	// A fixed order, so the lines don't swap when the fuller one changes.
	const { container, host } = memory.sample;
	const lines = ["**Workspace usage**"];
	if (container) {
		const label = container.throttles
			? "Workspace throttle limit"
			: "Workspace limit";
		lines.push(usageLine(label, container));
	}
	lines.push(usageLine("Machine memory", host));
	const pressure = samplePressure(memory.sample);
	if (pressure !== undefined) {
		lines.push(`Pressure: ${pressure}% of time stalled`);
	}
	md.appendMarkdown(lines.join("  \n"));
	if (memory.state === "high") {
		const warning = [...warningLines(memory), WARNING_ACTIONS];
		md.appendMarkdown(`\n\n${warning.join("  \n")}`);
	}
	return md;
}

function usageLine(label: string, usage: MemoryUsage): string {
	return `${label}: ${formatUsage(usage)} (${usagePercent(usage)}%)`;
}

function warningLines({
	sample,
	trigger,
}: Extract<MemoryStatus, { state: "high" }>): string[] {
	if (trigger === "pressure") {
		return [
			"$(warning) **Memory pressure is high.**",
			"Processes are waiting for memory. The cause can be outside this workspace.",
		];
	}
	return [
		"$(warning) **Memory is running low.**",
		fullerScope(sample).usage.throttles
			? "The workspace slows down as it nears its throttle limit."
			: "Processes may be killed soon.",
	];
}
