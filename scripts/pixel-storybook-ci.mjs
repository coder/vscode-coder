// pixel-storybook 0.3.0 exits 0 even after reporting a failed build, so mirror
// the status of its final PATCH /api/build into the exit code, as coder/coder's
// site/scripts/pixelStorybookCi.mjs does. The export map hides these modules.
import { configure } from "../node_modules/@coder/pixel-storybook/build/config.js";
import { run } from "../node_modules/@coder/pixel-storybook/build/runner.js";
import { chromium } from "playwright-core";

// Pull request Storybooks render here next to PIXEL_KEY, so keep Chromium's
// sandbox on; Playwright turns it off by default. pixel-storybook launches this
// same chromium instance.
const launch = chromium.launch.bind(chromium);
chromium.launch = (options) => launch({ ...options, chromiumSandbox: true });

let buildStatus;
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
	if (
		init?.method === "PATCH" &&
		typeof url === "string" &&
		url.endsWith("/api/build") &&
		typeof init.body === "string"
	) {
		buildStatus = JSON.parse(init.body).status;
	}
	return realFetch(url, init);
};

const config = await configure();
// Snapshot a Storybook built elsewhere, as pixel-snapshot.yaml does for PRs.
if (process.env.PIXEL_STORYBOOK_DIR) {
	config.storybook.buildCommand = "true";
	config.storybook.outputDirectory = process.env.PIXEL_STORYBOOK_DIR;
}
await run();
if (buildStatus !== "complete") {
	console.error(
		`pixel: build finished with status ${buildStatus ?? "unknown"}`,
	);
	process.exitCode = 1;
}
