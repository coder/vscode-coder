import { fs as memfs, vol } from "memfs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { LogFileReader } from "@/connectionFailure/logFileReader";

vi.mock("node:fs/promises", async () => (await import("memfs")).fs.promises);

const LOG_PATH = "/logs/window1/renderer.log";

/** A reader that has skipped the log's existing line. */
async function setup(): Promise<LogFileReader> {
	vol.fromJSON({ [LOG_PATH]: "2026-12-03 10:00:00.000 [info] earlier\n" });
	const reader = new LogFileReader(LOG_PATH);
	expect(await reader.readNewLines()).toEqual([]);
	return reader;
}

describe("LogFileReader", () => {
	beforeEach(() => {
		vol.reset();
		vi.restoreAllMocks();
	});

	it("returns lines once they are complete, across a rotation", async () => {
		const reader = await setup();

		vol.appendFileSync(LOG_PATH, "first\r\nsec");
		expect(await reader.readNewLines()).toEqual(["first"]);
		vol.appendFileSync(LOG_PATH, "ond\n");
		expect(await reader.readNewLines()).toEqual(["second"]);

		vol.renameSync(LOG_PATH, "/logs/window1/renderer.1.log");
		expect(await reader.readNewLines()).toEqual([]);
		vol.writeFileSync(LOG_PATH, "after rotation\n");
		expect(await reader.readNewLines()).toEqual(["after rotation"]);
	});

	it("returns each line once to concurrent reads", async () => {
		const reader = await setup();

		vol.appendFileSync(LOG_PATH, "one\ntwo\n");
		const reads = await Promise.all([
			reader.readNewLines(),
			reader.readNewLines(),
		]);

		expect(reads.flat()).toEqual(["one", "two"]);
	});

	it("keeps its place while the file is locked", async () => {
		const reader = await setup();
		vi.spyOn(memfs.promises, "stat").mockRejectedValueOnce(
			Object.assign(new Error("EBUSY: resource busy or locked"), {
				code: "EBUSY",
			}),
		);

		await expect(reader.readNewLines()).rejects.toThrow("EBUSY");
		vol.appendFileSync(LOG_PATH, "new\n");
		expect(await reader.readNewLines()).toEqual(["new"]);
	});
});
