import { fullerScope, samplePressure, usagePercent } from "../memory/usage";

import type { MemoryState, MemoryStatus } from "../memory/pressure";
import type { TelemetryReporter } from "../telemetry/reporter";

/** Telemetry for workspace memory monitoring. */
export class MemoryTelemetry {
	public constructor(private readonly telemetry: TelemetryReporter) {}

	/** Emits `memory.state_transitioned` when the memory state changes. */
	public stateTransitioned(from: MemoryState, status: MemoryStatus): void {
		const properties: Record<string, string> = { from, to: status.state };
		const measurements: Record<string, number> = {};
		if (status.state !== "unavailable") {
			const { scope, usage } = fullerScope(status.sample);
			properties.scope = scope;
			measurements.usage_percent = usagePercent(usage);
			const pressure = samplePressure(status.sample);
			if (pressure !== undefined) {
				measurements.pressure_percent = pressure;
			}
		}
		if (status.state === "high") {
			properties.trigger = status.trigger;
		}
		this.telemetry.log("memory.state_transitioned", properties, measurements);
	}
}
