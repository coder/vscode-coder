import * as os from "node:os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PathResolver } from "@/storage/pathResolver";

import { MockConfigurationProvider, useEditor } from "../../mocks/testHelpers";
import { expectPathsEqual } from "../../utils/platform";

describe("PathResolver", () => {
	const basePath =
		"/home/user/.vscode-server/data/User/globalStorage/coder.coder-remote";
	const codeLogPath = "/home/user/.vscode-server/data/logs/coder.coder-remote";
	let pathResolver: PathResolver;
	let mockConfig: MockConfigurationProvider;

	beforeEach(() => {
		vi.unstubAllEnvs();
		pathResolver = new PathResolver(basePath, codeLogPath);
		mockConfig = new MockConfigurationProvider();
	});

	describe("getGlobalConfigDir", () => {
		it("uses the per-deployment global storage directory", () => {
			expectPathsEqual(
				pathResolver.getGlobalConfigDir("deployment"),
				path.join(basePath, "deployment"),
			);
		});

		it("ignores coder.globalConfig and CODER_CONFIG_DIR (override lives in globalFlags)", () => {
			vi.stubEnv("CODER_CONFIG_DIR", "/env/coderv2");
			mockConfig.set("coder.globalConfig", "/custom/coderv2");

			expectPathsEqual(
				pathResolver.getGlobalConfigDir("deployment"),
				path.join(basePath, "deployment"),
			);
		});
	});

	describe("getSshConfigDir", () => {
		const realPlatform = process.platform;
		afterEach(() => {
			Object.defineProperty(process, "platform", { value: realPlatform });
		});

		interface SharedDirCase {
			name: string;
			platform: NodeJS.Platform;
			env: Record<string, string>;
			expected: string;
		}
		it.each<SharedDirCase>([
			{
				name: "XDG_DATA_HOME on Linux",
				platform: "linux",
				env: { XDG_DATA_HOME: "/xdg/data" },
				expected: path.join("/xdg/data", "coder.coder-remote", "ssh"),
			},
			{
				name: "the XDG default on Linux",
				platform: "linux",
				env: { XDG_DATA_HOME: "" },
				expected: path.join(
					os.homedir(),
					".local",
					"share",
					"coder.coder-remote",
					"ssh",
				),
			},
			{
				name: "Application Support on macOS",
				platform: "darwin",
				env: {},
				expected: path.join(
					os.homedir(),
					"Library",
					"Application Support",
					"coder.coder-remote",
					"ssh",
				),
			},
			{
				name: "APPDATA on Windows",
				platform: "win32",
				env: {
					APPDATA: path.join("C:", "Users", "jane", "AppData", "Roaming"),
				},
				expected: path.join(
					"C:",
					"Users",
					"jane",
					"AppData",
					"Roaming",
					"coder.coder-remote",
					"ssh",
				),
			},
			{
				name: "the profile default on Windows",
				platform: "win32",
				env: { APPDATA: "" },
				expected: path.join(
					os.homedir(),
					"AppData",
					"Roaming",
					"coder.coder-remote",
					"ssh",
				),
			},
			...[
				String.raw`\\fs01\profiles\jane`,
				"//fs01/profiles/jane",
				String.raw`\\?\UNC\fs01\profiles\jane`,
			].map((appData): SharedDirCase => ({
				name: `LOCALAPPDATA when APPDATA is ${appData}`,
				platform: "win32",
				env: { APPDATA: appData, LOCALAPPDATA: "C:\\Local" },
				expected: path.join("C:\\Local", "coder.coder-remote", "ssh"),
			})),
			...["H:\\Roaming", String.raw`\\?\C:\Roaming`].map(
				(appData): SharedDirCase => ({
					name: `APPDATA when it is the local path ${appData}`,
					platform: "win32",
					env: { APPDATA: appData, LOCALAPPDATA: "C:\\Local" },
					expected: path.join(appData, "coder.coder-remote", "ssh"),
				}),
			),
		])("uses $name", ({ platform, env, expected }) => {
			Object.defineProperty(process, "platform", { value: platform });
			for (const [key, value] of Object.entries(env)) {
				vi.stubEnv(key, value);
			}
			expectPathsEqual(pathResolver.getSshConfigDir(), expected);
		});

		it("nests under coder.sshConfigDirectory, then CODER_SSH_CONFIG_DIR", () => {
			const nested = (dir: string) =>
				path.join(path.resolve(dir), "coder.coder-remote", "ssh");
			vi.stubEnv("CODER_SSH_CONFIG_DIR", path.resolve("/env"));
			expectPathsEqual(pathResolver.getSshConfigDir(), nested("/env"));

			mockConfig.set("coder.sshConfigDirectory", path.resolve("/setting"));
			expectPathsEqual(pathResolver.getSshConfigDir(), nested("/setting"));
		});

		it("ignores a relative override", () => {
			const fallback = pathResolver.getSshConfigDir();
			mockConfig.set("coder.sshConfigDirectory", "relative/dir");
			expectPathsEqual(pathResolver.getSshConfigDir(), fallback);
		});
	});

	describe("getSshConfigPath", () => {
		it("names the file after the editor and deployment", () => {
			expectPathsEqual(
				pathResolver.getSshConfigPath("dev.coder.com"),
				path.join(pathResolver.getSshConfigDir(), "vscode--dev.coder.com.conf"),
			);
		});

		it("names a legacy host's file after VS Code, whichever editor asks", () => {
			useEditor("cursor");
			expectPathsEqual(
				pathResolver.getSshConfigPath("dev.coder.com", "vscode"),
				path.join(pathResolver.getSshConfigDir(), "vscode--dev.coder.com.conf"),
			);
		});

		it("parses the hostname only from the named editor's files", () => {
			expect(
				pathResolver.parseSshConfigFile("vscode--dev.coder.com.conf"),
			).toBe("dev.coder.com");
			expect(
				pathResolver.parseSshConfigFile("cursor--dev.coder.com.conf", "cursor"),
			).toBe("dev.coder.com");
			expect(
				pathResolver.parseSshConfigFile("cursor--dev.coder.com.conf"),
			).toBeUndefined();
			expect(
				pathResolver.parseSshConfigFile("vscode--notes.txt"),
			).toBeUndefined();
		});
	});

	describe("getProxyLogPath", () => {
		const defaultLogPath = path.join(basePath, "log");

		it.each([
			{ setting: "/custom/log/dir", expected: "/custom/log/dir" },
			{ setting: "", expected: defaultLogPath },
			{ setting: "   ", expected: defaultLogPath },
			{ setting: undefined, expected: defaultLogPath },
		])(
			"should return $expected when setting is '$setting'",
			({ setting, expected }) => {
				if (setting !== undefined) {
					mockConfig.set("coder.proxyLogDirectory", setting);
				}
				expectPathsEqual(pathResolver.getProxyLogPath(), expected);
			},
		);

		it("should expand tilde and ${userHome} in configured path", () => {
			mockConfig.set("coder.proxyLogDirectory", "~/logs");
			expect(pathResolver.getProxyLogPath()).not.toContain("~");

			mockConfig.set("coder.proxyLogDirectory", "${userHome}/logs");
			expect(pathResolver.getProxyLogPath()).not.toContain("${userHome}");
		});

		it("should normalize configured path", () => {
			mockConfig.set("coder.proxyLogDirectory", "/custom/../log/./dir");
			expectPathsEqual(pathResolver.getProxyLogPath(), "/log/dir");
		});

		it("should use CODER_SSH_LOG_DIR environment variable with proper precedence", () => {
			// Use the global storage when the environment variable and setting are unset/blank
			vi.stubEnv("CODER_SSH_LOG_DIR", "");
			mockConfig.set("coder.proxyLogDirectory", "");
			expectPathsEqual(pathResolver.getProxyLogPath(), defaultLogPath);

			// Test environment variable takes precedence over global storage
			vi.stubEnv("CODER_SSH_LOG_DIR", "   /env/log/path   ");
			expectPathsEqual(pathResolver.getProxyLogPath(), "/env/log/path");

			// Test setting takes precedence over environment variable
			mockConfig.set("coder.proxyLogDirectory", "  /setting/log/path  ");
			expectPathsEqual(pathResolver.getProxyLogPath(), "/setting/log/path");
		});

		it("should expand tilde in CODER_SSH_LOG_DIR", () => {
			vi.stubEnv("CODER_SSH_LOG_DIR", "~/logs");
			const result = pathResolver.getProxyLogPath();
			expect(result).not.toContain("~");
			expect(result).toContain("logs");
		});
	});

	describe("getBinaryCachePath", () => {
		it("should use custom binary destination when configured", () => {
			mockConfig.set("coder.binaryDestination", "/custom/binary/path");
			expectPathsEqual(
				pathResolver.getBinaryCachePath("deployment"),
				"/custom/binary/path",
			);
		});

		it("should use default path when custom destination is empty or whitespace", () => {
			vi.stubEnv("CODER_BINARY_DESTINATION", "   ");
			mockConfig.set("coder.binaryDestination", "   ");
			expectPathsEqual(
				pathResolver.getBinaryCachePath("deployment"),
				path.join(basePath, "deployment", "bin"),
			);
		});

		it("should normalize custom paths", () => {
			mockConfig.set("coder.binaryDestination", "/custom/../binary/./path");
			expectPathsEqual(
				pathResolver.getBinaryCachePath("deployment"),
				"/binary/path",
			);
		});

		it("should expand tilde in configured path", () => {
			mockConfig.set("coder.binaryDestination", "~/bin");
			const result = pathResolver.getBinaryCachePath("deployment");
			expect(result).not.toContain("~");
			expect(result).toContain("bin");
		});

		it("should expand tilde in CODER_BINARY_DESTINATION", () => {
			vi.stubEnv("CODER_BINARY_DESTINATION", "~/bin");
			const result = pathResolver.getBinaryCachePath("deployment");
			expect(result).not.toContain("~");
			expect(result).toContain("bin");
		});

		it("should use CODER_BINARY_DESTINATION environment variable with proper precedence", () => {
			// Use the global storage when the environment variable and setting are unset/blank
			vi.stubEnv("CODER_BINARY_DESTINATION", "");
			mockConfig.set("coder.binaryDestination", "");
			expectPathsEqual(
				pathResolver.getBinaryCachePath("deployment"),
				path.join(basePath, "deployment", "bin"),
			);

			// Test environment variable takes precedence over global storage
			vi.stubEnv("CODER_BINARY_DESTINATION", "   /env/binary/path   ");
			expectPathsEqual(
				pathResolver.getBinaryCachePath("deployment"),
				"/env/binary/path",
			);

			// Test setting takes precedence over environment variable
			mockConfig.set("coder.binaryDestination", "  /setting/path  ");
			expectPathsEqual(
				pathResolver.getBinaryCachePath("deployment"),
				"/setting/path",
			);
		});
	});
});
