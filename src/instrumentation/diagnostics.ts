import {
	overallNetcheckSeverity,
	type NetcheckReport,
	type SpeedtestResult,
} from "@repo/shared";

import { recordAborted, recordError } from "./outcomes";

import type {
	LocalOnlyReason,
	SupportBundleKind,
} from "../supportBundle/command";
import type { ExportResult } from "../telemetry/export/pipeline";
import type { ExportFormat } from "../telemetry/export/writers/types";
import type { TelemetryReporter } from "../telemetry/reporter";
import type { Span } from "../telemetry/span";

import type { WorkspacePickerErrorCategory } from "./workspaceOpen";

export type DiagnosticCommand =
	| "speed_test"
	| "netcheck"
	| "support_bundle"
	| "export_telemetry";
export type DiagnosticErrorCategory =
	| WorkspacePickerErrorCategory
	| "parse_error"
	| "error";
export type DiagnosticAbortStage =
	| "workspace_picker"
	| "unavailable"
	| "input"
	| "prompt"
	| "save_dialog"
	| "progress";

export interface DiagnosticTrace {
	abort(stage: DiagnosticAbortStage): void;
	error(category?: DiagnosticErrorCategory): void;
	setRequestedDuration(seconds: number): void;
	succeedSpeedtest(result: SpeedtestResult): void;
	succeedExport(format: ExportFormat, result: ExportResult): void;
	succeedNetcheck(report: NetcheckReport): void;
	succeedSupportBundle(kind: "deployment"): void;
	succeedSupportBundle(kind: "local_only", reason: LocalOnlyReason): void;
}

/** Emits `command.diagnostic.completed` around each diagnostic command. */
export class DiagnosticTelemetry {
	public constructor(private readonly telemetry: TelemetryReporter) {}

	public trace<T>(
		command: DiagnosticCommand,
		fn: (trace: DiagnosticTrace) => Promise<T>,
	): Promise<T> {
		return this.telemetry.trace(
			"command.diagnostic.completed",
			(span) => fn(new SpanDiagnosticTrace(span)),
			{ command },
		);
	}
}

class SpanDiagnosticTrace implements DiagnosticTrace {
	public constructor(private readonly span: Span) {}

	public abort(stage: DiagnosticAbortStage): void {
		recordAborted(this.span, stage);
	}

	public error(category: DiagnosticErrorCategory = "error"): void {
		recordError(this.span, category);
	}

	public setRequestedDuration(seconds: number): void {
		this.span.setMeasurement("requested_duration_seconds", seconds);
	}

	public succeedSpeedtest(result: SpeedtestResult): void {
		this.span.setMeasurement("interval.count", result.intervals.length);
		this.span.setMeasurement(
			"throughput_mbits",
			result.overall.throughput_mbits,
		);
	}

	public succeedExport(format: ExportFormat, result: ExportResult): void {
		this.span.setProperty("format", format);
		this.span.setMeasurement("event.count", result.eventCount);
		if (result.skippedFileCount > 0) {
			this.span.setMeasurement("file.skipped_count", result.skippedFileCount);
		}
	}

	public succeedNetcheck(report: NetcheckReport): void {
		this.span.setProperty("severity", overallNetcheckSeverity(report));
		this.span.setMeasurement(
			"region.count",
			Object.keys(report.derp.regions).length,
		);
		this.span.setMeasurement(
			"warning.count",
			report.derp.warnings.length + report.interfaces.warnings.length,
		);
	}

	public succeedSupportBundle(
		kind: SupportBundleKind,
		reason?: LocalOnlyReason,
	): void {
		this.span.setProperty("outcome", kind);
		if (reason) {
			this.span.setProperty("local_only_reason", reason);
		}
	}
}
