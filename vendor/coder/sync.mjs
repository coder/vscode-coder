#!/usr/bin/env node

/**
 * Downloads the coder/coder API client into ./site at upstream's paths, so
 * imports stay `coder/site/src/...`. Pulling a few files avoids installing
 * the whole repository as a git dependency.
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { retry } from "../../scripts/retry.mjs";

/** A release commit, with its tag alongside. Bump both to resync. */
const CODER_COMMIT = "db7272997acba4bf171ac426bf8c161dffdcccac"; // v2.37.15

/** The modules we import, plus their relative imports. */
const FILES = [
	"site/src/api/api.ts",
	"site/src/api/errors.ts",
	"site/src/api/typesGenerated.ts",
	"site/src/utils/delay.ts",
	"site/src/utils/OneWayWebSocket.ts",
];

const contents = await Promise.all(
	FILES.map(async (file) => {
		const url = `https://raw.githubusercontent.com/coder/coder/${CODER_COMMIT}/${file}`;
		const content = await retry(async () => {
			const response = await fetch(url);
			// Retrying can't fix a wrong commit or path.
			if (response.status === 404) {
				return undefined;
			}
			if (!response.ok) {
				throw new Error(`Failed to download ${url}: ${response.status}`);
			}
			return response.text();
		});
		if (content === undefined) {
			throw new Error(`Not found: ${url}`);
		}
		return content;
	}),
);

await rm(join(import.meta.dirname, "site"), { recursive: true, force: true });
for (const [i, file] of FILES.entries()) {
	const target = join(import.meta.dirname, file);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, contents[i]);
}
console.log(`Synced coder/coder ${CODER_COMMIT}`);
