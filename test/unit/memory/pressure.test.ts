import { describe, expect, it } from "vitest";

import { MemoryPressureTracker } from "@/memory/pressure";

import type { MemorySample } from "@/memory/usage";

/** `percent` of the container used; `p` is its PSI. */
function s(percent: number, p?: number): MemorySample {
	return {
		host: { usedBytes: 10, totalBytes: 100, pressure: 0 },
		container: { usedBytes: percent, totalBytes: 100, pressure: p },
	};
}

describe("MemoryPressureTracker", () => {
	it.each([
		{
			name: "ignores a single spike",
			samples: [s(50), s(95), s(50), s(50)],
			states: ["normal", "normal", "normal", "normal"],
		},
		{
			name: "enters High when 2 of the last 3 samples reach the threshold",
			samples: [s(85), s(70), s(80)],
			states: ["normal", "normal", "high"],
		},
		{
			name: "stays High just under the threshold, leaves after 2 samples 5 points under",
			samples: [s(85), s(85), s(78), s(74), s(70)],
			states: ["normal", "high", "high", "high", "normal"],
		},
		{
			name: "enters High on pressure and leaves once it calms",
			samples: [s(40, 30), s(40, 12), s(40, 5), s(40, 5)],
			states: ["high", "high", "high", "normal"],
		},
		{
			name: "keeps a warning while calm samples arrive close together",
			gapMs: 500,
			samples: [s(90), s(90), s(50), s(50)],
			states: ["normal", "high", "high", "high"],
		},
		{
			name: "never warns with a threshold of 0",
			threshold: 0,
			samples: [s(99, 90), s(99, 90)],
			states: ["normal", "normal"],
		},
	])("$name", ({ samples, states, threshold = 80, gapMs = 10_000 }) => {
		let now = 0;
		const tracker = new MemoryPressureTracker(() => now);
		const actual = samples.map((x) => {
			now += gapMs;
			return tracker.update(x, threshold).state;
		});
		expect(actual).toEqual(states);
	});

	it("reports percent and trigger", () => {
		const tracker = new MemoryPressureTracker();
		expect(tracker.update(s(40, 25), 80)).toMatchObject({
			state: "high",
			trigger: "pressure",
			percent: 40,
			scope: "container",
		});
	});

	it("reads the scope with the higher share, and the container's PSI when there is one", () => {
		const tracker = new MemoryPressureTracker();
		const host = { usedBytes: 90, totalBytes: 100, pressure: 50 };
		const container = { usedBytes: 10, totalBytes: 64, pressure: 1 };
		expect(tracker.update({ host, container }, 80)).toMatchObject({
			scope: "host",
			usage: host,
			percent: 90,
			pressure: 1,
		});
	});

	it("uses the host's PSI without a container", () => {
		const tracker = new MemoryPressureTracker();
		const host = { usedBytes: 10, totalBytes: 100, pressure: 30 };
		expect(tracker.update({ host }, 80)).toMatchObject({
			state: "high",
			trigger: "pressure",
			scope: "host",
			pressure: 30,
		});
	});
});
