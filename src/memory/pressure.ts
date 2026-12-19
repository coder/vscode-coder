import {
	usagePercent,
	type MemorySample,
	type MemoryScope,
	type MemoryUsage,
} from "./usage";

/** PSI `some avg10` at or above this enters High. */
const PRESSURE_HIGH_PERCENT = 20;
/** PSI must be below this to leave High. */
const PRESSURE_CALM_PERCENT = 10;
/** Usage must drop this many points under the threshold to leave High. */
const EXIT_GAP_PERCENT = 5;
/**
 * High usage or pressure needs this many of the last `WINDOW` samples, so a
 * single burst (such as reclaim caused by a neighbour on the host) does not
 * warn.
 */
const HITS = 2;
const WINDOW = 3;
/**
 * How long samples must stay calm to return to Normal. Time-based so polls
 * close together cannot clear a warning the user has not seen yet.
 */
const CALM_MS = 10_000;

export type MemoryState = "unavailable" | "normal" | "high";

/** What put memory in its current non-normal state. */
export type MemoryTrigger = "usage" | "pressure";

/** A state computed from a successful read. */
export interface MemoryReading {
	readonly state: Exclude<MemoryState, "unavailable">;
	readonly sample: MemorySample;
	/** The scope with the higher share used, which `percent` is of. */
	readonly scope: MemoryScope;
	readonly percent: number;
	/**
	 * PSI of the container when there is one, else of the host. A shared
	 * host's PSI mostly reflects other tenants.
	 */
	readonly pressure?: number;
	readonly trigger?: MemoryTrigger;
}

export type MemoryStatus = { readonly state: "unavailable" } | MemoryReading;

/**
 * Turns memory samples into a state with hysteresis, so a single spike does
 * not warn and usage hovering at the threshold does not flap.
 */
export class MemoryPressureTracker {
	private status: MemoryStatus = { state: "unavailable" };
	private recentUsage: boolean[] = [];
	private recentPressure: boolean[] = [];
	private calmSince: number | undefined;
	private threshold: number | undefined;

	public constructor(private readonly now: () => number = Date.now) {}

	/** `threshold` is a percent of the limit; `0` turns warnings off. */
	public update(
		sample: MemorySample | undefined,
		threshold: number,
	): MemoryStatus {
		this.status = this.nextStatus(sample, threshold);
		return this.status;
	}

	private nextStatus(
		sample: MemorySample | undefined,
		threshold: number,
	): MemoryStatus {
		const higher = sample && higherShare(sample);
		if (!sample || !higher || higher.usage.totalBytes <= 0) {
			this.recentUsage = [];
			this.recentPressure = [];
			this.calmSince = undefined;
			return { state: "unavailable" };
		}
		if (threshold !== this.threshold) {
			this.threshold = threshold;
			this.recentUsage = [];
		}

		const percent = usagePercent(higher.usage);
		const base = {
			sample,
			scope: higher.scope,
			percent,
			pressure: (sample.container ?? sample.host).pressure,
		};
		if (threshold <= 0) {
			return { ...base, state: "normal" };
		}

		// Unknown pressure counts as none.
		const pressure = base.pressure ?? 0;
		this.recentUsage = [...this.recentUsage, percent >= threshold].slice(
			-WINDOW,
		);
		this.recentPressure = [
			...this.recentPressure,
			pressure >= PRESSURE_HIGH_PERCENT,
		].slice(-WINDOW);
		const calm =
			percent < threshold - EXIT_GAP_PERCENT &&
			pressure < PRESSURE_CALM_PERCENT;
		this.calmSince = calm ? (this.calmSince ?? this.now()) : undefined;

		const previous = this.status;
		if (isWarning(previous)) {
			return this.calmSince !== undefined &&
				this.now() - this.calmSince >= CALM_MS
				? { ...base, state: "normal" }
				: { ...base, state: previous.state, trigger: previous.trigger };
		}
		if (this.recentUsage.filter(Boolean).length >= HITS) {
			return { ...base, state: "high", trigger: "usage" };
		}
		if (this.recentPressure.filter(Boolean).length >= HITS) {
			return { ...base, state: "high", trigger: "pressure" };
		}
		return { ...base, state: "normal" };
	}
}

/** The container wins a tie. */
function higherShare({ host, container }: MemorySample): {
	scope: MemoryScope;
	usage: MemoryUsage;
} {
	const share = (u: MemoryUsage) =>
		u.totalBytes > 0 ? u.usedBytes / u.totalBytes : -1;
	if (container && share(container) >= share(host)) {
		return { scope: "container", usage: container };
	}
	return { scope: "host", usage: host };
}

export function isWarning(
	status: MemoryStatus,
): status is MemoryReading & { state: "high" } {
	return status.state === "high";
}
