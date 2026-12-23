import { vi } from "vitest";

// enum-like helpers
const E = <T extends Record<string, number>>(o: T) => Object.freeze(o);

export const ProgressLocation = E({
	SourceControl: 1,
	Window: 10,
	Notification: 15,
});
export const ViewColumn = E({
	Active: -1,
	Beside: -2,
	One: 1,
	Two: 2,
	Three: 3,
});
export const ConfigurationTarget = E({
	Global: 1,
	Workspace: 2,
	WorkspaceFolder: 3,
});
export const TreeItemCollapsibleState = E({
	None: 0,
	Collapsed: 1,
	Expanded: 2,
});
export const StatusBarAlignment = E({ Left: 1, Right: 2 });
export const ColorThemeKind = E({
	Light: 1,
	Dark: 2,
	HighContrast: 3,
	HighContrastLight: 4,
});
export const ExtensionMode = E({ Production: 1, Development: 2, Test: 3 });
export const LogLevel = E({
	Off: 0,
	Trace: 1,
	Debug: 2,
	Info: 3,
	Warning: 4,
	Error: 5,
});
export const UIKind = E({ Desktop: 1, Web: 2 });
export const FileType = E({
	Unknown: 0,
	File: 1,
	Directory: 2,
	SymbolicLink: 64,
});
export const InputBoxValidationSeverity = E({
	Info: 1,
	Warning: 2,
	Error: 3,
});

export class MarkdownString {
	value: string;
	isTrusted: boolean | { readonly enabledCommands: readonly string[] } = false;
	supportThemeIcons = false;

	constructor(value = "") {
		this.value = value;
	}

	/** Mirrors VS Code's `MarkdownString.appendText` escaping. */
	appendText(value: string): this {
		const text = this.supportThemeIcons
			? value.replace(/(\\)?\$\([\w-]+(?:~[\w-]+)?\)/g, (match, escaped) =>
					escaped ? match : `\\${match}`,
				)
			: value;
		this.value += text
			.replace(/[\\`*_{}[\]()#+!~]/g, "\\$&")
			.replace(/^([ \t]*)-/gm, "$1\\-")
			.replace(/([ \t]+)/g, (_match, g1: string) => "&nbsp;".repeat(g1.length))
			.replace(/>/gm, "\\>")
			.replace(/\n/g, "\n\n");
		return this;
	}

	appendMarkdown(value: string): this {
		this.value += value;
		return this;
	}
}

export class ThemeColor {
	id: string;
	constructor(id: string) {
		this.id = id;
	}
}

export class TreeItem {
	id?: string;
	label?: string;
	description?: string;
	tooltip?: string;
	contextValue?: string;
	command?: unknown;
	iconPath?: unknown;

	constructor(
		label: string,
		public collapsibleState?: number,
	) {
		this.label = label;
	}
}

export class Uri {
	constructor(
		public scheme: string,
		public path: string,
		public authority = "",
		public query = "",
		public fragment = "",
	) {}
	get fsPath(): string {
		return this.path;
	}
	static file(p: string) {
		return new Uri("file", p);
	}
	static from(components: {
		scheme: string;
		path?: string;
		authority?: string;
		query?: string;
		fragment?: string;
	}) {
		return new Uri(
			components.scheme,
			components.path ?? "",
			components.authority ?? "",
			components.query ?? "",
			components.fragment ?? "",
		);
	}
	with(change: {
		scheme?: string;
		path?: string;
		authority?: string;
		query?: string;
		fragment?: string;
	}) {
		return new Uri(
			change.scheme ?? this.scheme,
			change.path ?? this.path,
			change.authority ?? this.authority,
			change.query ?? this.query,
			change.fragment ?? this.fragment,
		);
	}
	static parse(value: string) {
		if (value.startsWith("file://")) {
			return Uri.file(value.slice("file://".length));
		}
		const [scheme, ...rest] = value.split(":");
		return new Uri(scheme, rest.join(":"));
	}
	toString() {
		if (!this.authority && !this.query && !this.fragment) {
			return this.scheme === "file"
				? `file://${this.path}`
				: `${this.scheme}:${this.path}`;
		}
		const authority = this.authority ? `//${this.authority}` : "";
		const query = this.query ? `?${this.query}` : "";
		const fragment = this.fragment ? `#${this.fragment}` : "";
		return `${this.scheme}:${authority}${this.path}${query}${fragment}`;
	}
	static joinPath(base: Uri, ...paths: string[]) {
		const head = base.path.replace(/\/+$/, "");
		const tail = paths
			.map((p) => p.replace(/^\/+|\/+$/g, ""))
			.filter(Boolean)
			.join("/");
		return base.with({ path: tail ? `${head}/${tail}` : head });
	}
}

/**
 * Mock EventEmitter that matches vscode.EventEmitter interface.
 */
export class EventEmitter<T> {
	private readonly listeners = new Set<(e: T) => void>();

	event = (listener: (e: T) => void) => {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	};

	fire(data: T): void {
		this.listeners.forEach((l) => l(data));
	}

	dispose(): void {
		this.listeners.clear();
	}
}

/** Mock CancellationTokenSource that matches the vscode API. */
export class CancellationTokenSource {
	private readonly emitter = new EventEmitter<void>();

	readonly token = {
		isCancellationRequested: false,
		onCancellationRequested: this.emitter.event,
	};

	cancel(): void {
		if (this.token.isCancellationRequested) {
			return;
		}
		this.token.isCancellationRequested = true;
		this.emitter.fire();
	}

	dispose(): void {
		this.emitter.dispose();
	}
}

const onDidChangeConfiguration = new EventEmitter<unknown>();
const onDidChangeWorkspaceFolders = new EventEmitter<unknown>();
const onDidChangeActiveColorTheme = new EventEmitter<unknown>();
const onDidOpenTerminal = new EventEmitter<unknown>();
const onDidCloseTerminal = new EventEmitter<unknown>();

export const window = {
	activeColorTheme: { kind: ColorThemeKind.Dark },
	onDidChangeActiveColorTheme: onDidChangeActiveColorTheme.event,
	__setActiveColorThemeKind: (kind: number) => {
		window.activeColorTheme = { kind };
		onDidChangeActiveColorTheme.fire({ kind });
	},
	// The real API always returns a Thenable, so callers may chain .then().
	showInformationMessage: vi.fn(() => Promise.resolve(undefined)),
	showWarningMessage: vi.fn(() => Promise.resolve(undefined)),
	showErrorMessage: vi.fn(() => Promise.resolve(undefined)),
	showQuickPick: vi.fn(),
	showInputBox: vi.fn(),
	showSaveDialog: vi.fn(),
	showTextDocument: vi.fn(),
	withProgress: vi.fn(),
	createOutputChannel: vi.fn(() => ({
		appendLine: vi.fn(),
		append: vi.fn(),
		show: vi.fn(),
		hide: vi.fn(),
		dispose: vi.fn(),
		clear: vi.fn(),
	})),
	createInputBox: vi.fn(),
	createQuickPick: vi.fn(),
	createStatusBarItem: vi.fn(),
	createTerminal: vi.fn(),
	terminals: [] as unknown[],
	onDidOpenTerminal: onDidOpenTerminal.event,
	onDidCloseTerminal: onDidCloseTerminal.event,
	__openTerminal: (terminal: unknown) => {
		window.terminals = [...window.terminals, terminal];
		onDidOpenTerminal.fire(terminal);
	},
	__closeTerminal: (terminal: unknown) => {
		window.terminals = window.terminals.filter((t) => t !== terminal);
		onDidCloseTerminal.fire(terminal);
	},
	createWebviewPanel: vi.fn(),
	registerUriHandler: vi.fn(() => ({ dispose: vi.fn() })),
};

export const commands = {
	registerCommand: vi.fn(() => ({ dispose: vi.fn() })),
	executeCommand: vi.fn(),
};

export const workspace = {
	getConfiguration: vi.fn(), // your helpers override this
	workspaceFolders: [] as unknown[],
	textDocuments: [] as unknown[],
	workspaceFile: undefined as Uri | undefined,
	fs: {
		readFile: vi.fn(),
		writeFile: vi.fn(),
		stat: vi.fn(),
		readDirectory: vi.fn(),
	},
	openTextDocument: vi.fn(),
	registerTextDocumentContentProvider: vi.fn(() => ({ dispose: vi.fn() })),
	onDidChangeConfiguration: onDidChangeConfiguration.event,
	onDidChangeWorkspaceFolders: onDidChangeWorkspaceFolders.event,

	// test-only triggers:
	__fireDidChangeConfiguration: (e: unknown) =>
		onDidChangeConfiguration.fire(e),
	__fireDidChangeWorkspaceFolders: (e: unknown) =>
		onDidChangeWorkspaceFolders.fire(e),
};

let uriScheme = "vscode";

export const env = {
	appName: "Visual Studio Code",
	appRoot: "/app",
	language: "en",
	machineId: "test-machine-id",
	sessionId: "test-session-id",
	remoteName: undefined as string | undefined,
	shell: "/bin/bash",
	get logLevel(): number {
		return LogLevel.Info;
	},
	get uriScheme(): string {
		return uriScheme;
	},
	openExternal: vi.fn(),

	// test-only trigger, returning the scheme it replaced:
	__setUriScheme: (scheme: string): string => {
		const previous = uriScheme;
		uriScheme = scheme;
		return previous;
	},
};

export const extensions = {
	getExtension: vi.fn(),
	all: [] as unknown[],
};

export const version = "1.106.0-test";

const vscode = {
	ProgressLocation,
	ViewColumn,
	ConfigurationTarget,
	TreeItemCollapsibleState,
	StatusBarAlignment,
	ColorThemeKind,
	ExtensionMode,
	UIKind,
	InputBoxValidationSeverity,
	Uri,
	EventEmitter,
	CancellationTokenSource,
	MarkdownString,
	ThemeColor,
	TreeItem,
	window,
	commands,
	workspace,
	env,
	extensions,
	version,
};

export default vscode;
