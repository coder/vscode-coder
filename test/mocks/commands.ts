import { vi } from "vitest";

import { EditorWorkspaceOpen } from "@/command/editorWorkspaceOpen";
import { WorkspacePicker } from "@/command/workspacePicker";
import { Commands } from "@/commands";
import { WorkspaceOpenTelemetry } from "@/instrumentation/workspaceOpen";

import { createTestCoderApi } from "./coderApi";
import { createTestTelemetryService } from "./telemetry";
import { createMockLogger } from "./testHelpers";

import type { CoderApi } from "@/api/coderApi";
import type { ServiceContainer } from "@/container";
import type { DeploymentManager } from "@/deployment/deploymentManager";

interface CommandOptions {
	services?: Record<string, unknown>;
	baseUrl?: string;
	client?: Partial<CoderApi>;
}

/** Services left unnamed stand in as empty objects. */
export function createTestCommandContext(options: CommandOptions) {
	const services: Record<string, unknown> = {
		getTelemetryService: createTestTelemetryService(),
		getLogger: createMockLogger(),
		getMementoManager: { setStartupMode: vi.fn() },
		getDuplicateWorkspaceIpc: {
			sendPing: vi.fn().mockResolvedValue(undefined),
		},
		...options.services,
	};
	const container = new Proxy({} as ServiceContainer, {
		get: (_, name: string) => () => services[name] ?? {},
	});
	const client = createTestCoderApi({
		baseUrl: options.baseUrl,
		overrides: options.client,
	});
	const telemetry = new WorkspaceOpenTelemetry(container.getTelemetryService());
	const picker = new WorkspacePicker(client, container.getLogger(), telemetry);
	return { container, client, picker, telemetry };
}

export function createTestCommands(
	options: CommandOptions & {
		deploymentManager?: Partial<DeploymentManager>;
	} = {},
): Commands {
	const { container, client, picker } = createTestCommandContext(options);
	return new Commands(
		container,
		client,
		(options.deploymentManager ?? {}) as DeploymentManager,
		picker,
	);
}

export function createTestEditor(options: CommandOptions): EditorWorkspaceOpen {
	const { container, client, picker, telemetry } =
		createTestCommandContext(options);
	return new EditorWorkspaceOpen(container, client, picker, telemetry);
}
