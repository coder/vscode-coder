import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryPressureTracker } from "@/memory/pressure";

import type { MemorySample, MemoryUsage } from "@/memory/usage";

const usage = (percent: number, pressure?: number): MemoryUsage => ({
	usedBytes: percent,
	totalBytes: 100,
	pressure,
});

/** A container `percent` full, on a host that is fine. */
const s = (percent: number, pressure?: number): MemorySample => ({
	host: usage(10, 0),
	container: usage(percent, pressure),
});

const twice = (sample: MemorySample) => [sample, sample];

describe("MemoryPressureTracker", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	/** The state after each sample, with the trigger of a warning. */
	function track(samples: MemorySample[], threshold = 80, gapMs = 10_000) {
		const tracker = new MemoryPressureTracker();
		return samples.map((sample) => {
			vi.advanceTimersByTime(gapMs);
			const status = tracker.update(sample, threshold);
			return status.state === "high" ? status.trigger : status.state;
		});
	}

	it.each([
		{
			name: "ignores a single usage spike",
			samples: [s(50), s(95), s(50), s(50)],
			states: ["normal", "normal", "normal", "normal"],
		},
		{
			// A neighbour's reclaim burst on a shared host, at 1% usage.
			name: "ignores a single pressure spike",
			samples: [s(1, 0.2), s(1, 38), s(1, 5), s(1, 3)],
			states: ["normal", "normal", "normal", "normal"],
		},
		{
			name: "warns on usage in 2 of 3 samples, until it is more than 5 points under for 10s",
			samples: [s(80), s(70), s(80), s(75), s(75), s(74), s(74)],
			states: [
				"normal",
				"normal",
				"usage",
				"usage",
				"usage",
				"usage",
				"normal",
			],
		},
		{
			name: "warns on pressure in 2 of 3 samples, until it is under 10% for 10s",
			samples: [s(40, 20), s(40, 5), s(40, 20), s(40, 10), s(40, 9), s(40, 9)],
			states: [
				"normal",
				"normal",
				"pressure",
				"pressure",
				"pressure",
				"normal",
			],
		},
		{
			name: "warns on the host when it is fuller than the container",
			samples: twice({ host: usage(90), container: usage(10) }),
			states: ["normal", "usage"],
		},
		{
			name: "ignores the host's pressure under a container limit, even without container PSI",
			samples: twice({ host: usage(10, 50), container: usage(10) }),
			states: ["normal", "normal"],
		},
		{
			name: "warns on the host's pressure without a container",
			samples: twice({ host: usage(10, 30) }),
			states: ["normal", "pressure"],
		},
	])("$name", ({ samples, states }) => {
		expect(track(samples)).toEqual(states);
	});

	it("keeps a warning while calm samples arrive close together", () => {
		expect(track([s(90), s(90), s(50), s(50)], 80, 500)).toEqual([
			"normal",
			"usage",
			"usage",
			"usage",
		]);
	});

	it("never warns with a threshold of 0", () => {
		expect(track([s(99, 90), s(99, 90)], 0)).toEqual(["normal", "normal"]);
	});

	it("forgets earlier samples once warnings are turned off", () => {
		const tracker = new MemoryPressureTracker();
		tracker.update(s(40, 30), 80);
		tracker.update(s(40, 30), 80);
		tracker.update(s(40, 0), 0);
		expect(tracker.update(s(40, 0), 80).state).toBe("normal");
	});
});
