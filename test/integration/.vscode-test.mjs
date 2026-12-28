import { defineConfig } from "@vscode/test-cli";

// VS Code to Electron/Node version mapping:
//   VS Code 1.105 (Sept 2025) -> Electron 37, Node 22 - Minimum supported
//   VS Code stable             -> Latest
//   VS Code insiders           -> Upcoming, tested nightly
// See https://github.com/ewanharris/vscode-versions for version mapping
const versions = ["1.105.0", "stable", "insiders"];

// Paths resolve against this file's directory.
const baseConfig = {
	files: "../../out/test/integration/**/*.test.js",
	extensionDevelopmentPath: ["../..", "../fixtures/terminal-env-extension"],
	launchArgs: ["--enable-proposed-api", "coder.coder-remote", "--disable-gpu"],
	mocha: {
		ui: "tdd",
		require: ["../../out/test/integration/setup.js"],
		timeout: 20000,
	},
};

export default defineConfig(
	versions.map((version) => ({
		...baseConfig,
		version,
		label: `VS Code ${version}`,
	})),
);
