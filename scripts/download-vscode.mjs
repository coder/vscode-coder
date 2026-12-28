// Downloads VS Code for the integration tests, which then reuse it. They can
// download it themselves, but never retry the request for VS Code's versions.
// Don't use it for Insiders: that skips this request, and reusing a download
// adds another one that is never retried.
//
// Usage: node scripts/download-vscode.mjs <version>
import { downloadAndUnzipVSCode } from "@vscode/test-electron";

import { retry } from "./retry.mjs";

const version = process.argv[2];
if (!version) {
	throw new Error("Usage: node scripts/download-vscode.mjs <version>");
}

await retry(() => downloadAndUnzipVSCode(version));
