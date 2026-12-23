import { createTestTelemetryService } from "./telemetry";
import { createMockLogger } from "./testHelpers";

import type { CliManager } from "@/cli/cliManager";
import type { ServiceContainer } from "@/container";
import type { Logger } from "@/logging/logger";
import type { LoginCoordinator } from "@/login/loginCoordinator";
import type { MementoManager } from "@/storage/mementoManager";
import type { PathResolver } from "@/storage/pathResolver";
import type { SecretsManager } from "@/storage/secretsManager";
import type { TelemetryService } from "@/telemetry/service";
import type { ContextManager } from "@/vscode/contextManager";
import type { WorkspaceUpdatePanelFactory } from "@/webviews/workspaceUpdate/workspaceUpdatePanelFactory";

/**
 * Minimal `ServiceContainer` stub for tests. Pass only the services the unit
 * under test reads; unset services throw on access so a missing dependency
 * surfaces as a clear error rather than a downstream `undefined` deref.
 */
export function createMockServiceContainer(
	overrides: {
		telemetry?: TelemetryService;
		logger?: Logger;
		secretsManager?: SecretsManager;
		mementoManager?: MementoManager;
		cliManager?: CliManager;
		pathResolver?: PathResolver;
		contextManager?: ContextManagerLike;
		loginCoordinator?: LoginCoordinatorLike;
		workspaceUpdatePanelFactory?: WorkspaceUpdatePanelFactory;
	} = {},
): ServiceContainer {
	const telemetry = overrides.telemetry ?? createTestTelemetryService();
	const logger = overrides.logger ?? createMockLogger();
	const required = <T>(name: string, value: T | undefined): T => {
		if (value === undefined) {
			throw new Error(`createMockServiceContainer: '${name}' was not provided`);
		}
		return value;
	};
	return {
		getTelemetryService: () => telemetry,
		getLogger: () => logger,
		getSecretsManager: () =>
			required("secretsManager", overrides.secretsManager),
		getMementoManager: () =>
			required("mementoManager", overrides.mementoManager),
		getCliManager: () => required("cliManager", overrides.cliManager),
		getPathResolver: () => required("pathResolver", overrides.pathResolver),
		getContextManager: () =>
			required("contextManager", overrides.contextManager) as ContextManager,
		getLoginCoordinator: () =>
			required(
				"loginCoordinator",
				overrides.loginCoordinator,
			) as LoginCoordinator,
		getWorkspaceUpdatePanelFactory: () =>
			required(
				"workspaceUpdatePanelFactory",
				overrides.workspaceUpdatePanelFactory,
			),
	} as ServiceContainer;
}

/**
 * Subset of `ContextManager`'s public API that mocks (e.g. `MockContextManager`)
 * implement. Used by `createMockServiceContainer` so tests can pass either the
 * real class or a mock without resorting to `unknown`.
 */
interface ContextManagerLike {
	set(key: string, value: boolean): void;
	get(key: string): boolean;
	dispose(): void;
}

interface LoginCoordinatorLike {
	ensureLoggedInWithDialog: LoginCoordinator["ensureLoggedInWithDialog"];
}
