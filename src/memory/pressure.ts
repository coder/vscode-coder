import {
	fullerScope,
	samplePressure,
	usagePercent,
	type MemorySample,
} from "./usage";

/** PSI `some avg10` at or above this enters High. */
const PRESSURE_HIGH_PERCENT = 20;
/** PSI must be below this to leave High. */
const PRESSURE_CALM_PERCENT = 10;
/** Usage must drop more than this many points under the threshold to leave High. */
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

/** What started a warning. */
export type MemoryTrigger = "usage" | "pressure";

export type MemoryStatus =
	| { readonly state: "unavailable" }
	| { readonly state: "normal"; readonly sample: MemorySample }
	| {
			readonly state: "high";
			readonly sample: MemorySample;
			readonly trigger: MemoryTrigger;
	  };

export type MemoryState = MemoryStatus["state"];

/**
 * Turns memory samples into a state with hysteresis, so a single spike does
 * not warn and usage hovering at the threshold does not flap.
 */
export class MemoryPressureTracker {
	private threshold: number | undefined;
	private recentUsage: boolean[] = [];
	private recentPressure: boolean[] = [];
	private calmSince: number | undefined;
	/** Set while warning. */
	private trigger: MemoryTrigger | undefined;

	/** `threshold` is a percent of the total; `0` turns warnings off. */
	public update(
		sample: MemorySample | undefined,
		threshold: number,
	): MemoryStatus {
		if (threshold !== this.threshold) {
			this.threshold = threshold;
			this.recentUsage = [];
		}
		if (!sample || threshold <= 0) {
			this.recentUsage = [];
			this.recentPressure = [];
			this.calmSince = undefined;
			this.trigger = undefined;
			return sample ? { state: "normal", sample } : { state: "unavailable" };
		}

		const percent = usagePercent(fullerScope(sample).usage);
		// Without PSI only usage can warn.
		const pressure = samplePressure(sample) ?? 0;
		this.recentUsage = pushRecent(this.recentUsage, percent >= threshold);
		this.recentPressure = pushRecent(
			this.recentPressure,
			pressure >= PRESSURE_HIGH_PERCENT,
		);
		const calm =
			percent < threshold - EXIT_GAP_PERCENT &&
			pressure < PRESSURE_CALM_PERCENT;
		this.calmSince = calm ? (this.calmSince ?? Date.now()) : undefined;

		if (this.trigger) {
			if (
				this.calmSince !== undefined &&
				Date.now() - this.calmSince >= CALM_MS
			) {
				this.trigger = undefined;
			}
		} else if (isHeld(this.recentUsage)) {
			this.trigger = "usage";
		} else if (isHeld(this.recentPressure)) {
			this.trigger = "pressure";
		}
		return this.trigger
			? { state: "high", sample, trigger: this.trigger }
			: { state: "normal", sample };
	}
}

function pushRecent(recent: readonly boolean[], hit: boolean): boolean[] {
	return [...recent, hit].slice(-WINDOW);
}

function isHeld(recent: readonly boolean[]): boolean {
	return recent.filter(Boolean).length >= HITS;
}
