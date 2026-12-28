#!/usr/bin/env node

/**
 * Downloads the coder/coder API client into ./site at upstream's paths, so
 * imports stay `coder/site/src/...`, and the types of APIs that only older
 * servers have into folders of their own. Pulling a few files avoids installing
 * the whole repository as a git dependency.
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { retry } from "../../scripts/retry.mjs";

/**
 * What to download from upstream's `site` folder. Each `commit` is a release
 * commit, with its tag alongside. Bump both to resync.
 */
const SOURCES = [
	{
		directory: "site",
		commit: "878c09207fe94e49f9396351e38ce9b0e6a87481", // v2.40.4
		// The modules we import, plus their relative imports.
		files: [
			"src/api/api.ts",
			"src/api/errors.ts",
			"src/api/typesGenerated.ts",
			"src/utils/delay.ts",
			"src/utils/OneWayWebSocket.ts",
		],
	},
	{
		// The last release with the Tasks API, which 2.38 removed. Delete this
		// once servers before 2.35, the only ones with a Tasks panel, are
		// unsupported.
		directory: "tasks-site",
		commit: "db7272997acba4bf171ac426bf8c161dffdcccac", // v2.37.15
		files: ["src/api/typesGenerated.ts"],
	},
];

const downloads = await Promise.all(
	SOURCES.flatMap(({ directory, commit, files }) =>
		files.map((file) => ({ directory, commit, file })),
	).map(async ({ directory, commit, file }) => {
		const url = `https://raw.githubusercontent.com/coder/coder/${commit}/site/${file}`;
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
		return { target: join(import.meta.dirname, directory, file), content };
	}),
);

for (const { directory, commit } of SOURCES) {
	await rm(join(import.meta.dirname, directory), {
		recursive: true,
		force: true,
	});
	console.log(`Syncing ${directory} from coder/coder ${commit}`);
}
for (const { target, content } of downloads) {
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, content);
}
