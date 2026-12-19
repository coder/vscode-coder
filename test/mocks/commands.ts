import { vi } from "vitest";

import { WorkspacePicker } from "@/command/workspacePicker";
import { Commands } from "@/commands";
import { WorkspaceOpenTelemetry } from "@/instrumentation/workspaceOpen";

import { createTestCoderApi } from "./coderApi";
import { createTestTelemetryService } from "./telemetry";
import { createMockLogger } from "./testHelpers";

import type { CoderApi } from "@/api/coderApi";
import type { ServiceContainer } from "@/container";
import type { DeploymentManager } from "@/deployment/deploymentManager";

/** Build `Commands`; services left unnamed stand in as empty objects. */
export function createTestCommands(
	options: {
		services?: Record<string, unknown>;
		baseUrl?: string;
		client?: Partial<CoderApi>;
		deploymentManager?: Partial<DeploymentManager>;
	} = {},
): Commands {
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
	const picker = new WorkspacePicker(
		client,
		container.getLogger(),
		new WorkspaceOpenTelemetry(container.getTelemetryService()),
	);
	return new Commands(
		container,
		client,
		(options.deploymentManager ?? {}) as DeploymentManager,
		picker,
	);
}
