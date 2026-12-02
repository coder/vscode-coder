import { vol } from "memfs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	countSubstring,
	getGitForWindowsSshConfigPath,
	mergeSshConfigValues,
	parseCoderSshOptions,
	parseSshConfig,
	SshConfig,
	getSshHomeDir,
	type ManagedPermissions,
	type SshValues,
	validateDeploymentSshOptions,
} from "@/remote/sshConfig";

import { createMockLogger } from "../../mocks/testHelpers";
import { type HomeEnv, stubHomeEnv, stubPlatform } from "../../utils/platform";

vi.mock("node:fs/promises", async () => {
	const fs = (await import("memfs")).fs.promises;
	return { ...fs, readdir: vi.fn(fs.readdir) };
});
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return {
		...actual,
		homedir: vi.fn(() => "/Path/To/UserHomeDir"),
		userInfo: vi.fn(),
	};
});

const homeDir = "/Path/To/UserHomeDir";
const sshFilePath = "/Path/To/UserHomeDir/.sshConfigDir/sshConfigFile";
const MANAGED_SSH_DIR = path.join(homeDir, ".sshConfigDir");
const MANAGED_SSH_FILE_PATH = path.join(MANAGED_SSH_DIR, "deployment.conf");
const TEMP_MARKER = "vscode-coder-tmp";
const FAILURE = new Error("permission repair failed");
const hostname = "dev.coder.com";
const fileHeader = `# Coder workspace hosts. Do not edit; the Coder extension rewrites this file
# on every connection. Override options with the "coder.sshConfig" setting.`;

const BASE_SSH_VALUES = {
	Host: "coder-vscode.dev.coder.com--*",
	ProxyCommand: "some-command-here",
	ConnectTimeout: "0",
	StrictHostKeyChecking: "no",
	UserKnownHostsFile: "/dev/null",
	PermitLocalCommand: "no",
	LogLevel: "ERROR",
	ServerAliveInterval: "10",
	ServerAliveCountMax: "3",
	SendEnv: "CODER_SSH_SESSION_TYPE",
} as const satisfies SshValues;

const USER_OVERRIDES = {
	ForwardAgent: "yes",
	IdentityFile: "~/.ssh/coder identity",
} as const;

const BENIGN_DEPLOYMENT_OPTIONS = {
	ConnectTimeout: "30",
	IdentityFile: "~/.ssh/coder identity",
	serveraliveinterval: "5",
} as const;

const deploymentBlock = `Host coder-vscode.dev.coder.com--*
  ConnectTimeout 0
  LogLevel ERROR
  PermitLocalCommand no
  ProxyCommand some-command-here
  SendEnv CODER_SSH_SESSION_TYPE
  ServerAliveCountMax 3
  ServerAliveInterval 10
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null`;
// Released versions wrote deployment blocks with the VSCODE label.
const legacyDeploymentBlock = `# --- START CODER VSCODE dev.coder.com ---
Host stale
# --- END CODER VSCODE dev.coder.com ---`;
const legacyOtherDeploymentBlock = `# --- START CODER VSCODE other.coder.com ---
Host coder-vscode.other.coder.com--*
# --- END CODER VSCODE other.coder.com ---`;
const deploymentUnawareBlock = `# --- START CODER VSCODE ---
Host coder-vscode--*
# --- END CODER VSCODE ---`;

const includeDir = "~/.ssh/coder";

function renderIncludeBlock(...dirs: string[]): string {
	return `# --- START CODER INCLUDE CODER-REMOTE ---
# Managed by the Coder extension for VS Code and its forks.
# Moves back to the top on connect; override options via coder.sshConfig.
Include ${dirs.map((dir) => `"${dir}/*.conf"`).join(" ")}
# --- END CODER INCLUDE CODER-REMOTE ---`;
}

const includeBlock = renderIncludeBlock(includeDir);

const mockLogger = createMockLogger();

const readConfig = () => fsPromises.readFile(sshFilePath, "utf-8");
const tempFiles = () =>
	Object.keys(vol.toJSON()).filter((file) => file.includes(TEMP_MARKER));

async function loadSshConfig(
	contents?: string,
	mode = 0o644,
): Promise<SshConfig> {
	if (contents !== undefined) {
		vol.fromJSON({ [sshFilePath]: contents });
		vol.chmodSync(sshFilePath, mode);
	}
	const sshConfig = new SshConfig(sshFilePath, mockLogger, fsPromises);
	await sshConfig.load();
	return sshConfig;
}

async function updateDeployment(
	contents?: string,
	values: SshValues = BASE_SSH_VALUES,
	overrides?: Record<string, string>,
): Promise<void> {
	const sshConfig = await loadSshConfig(contents);
	await sshConfig.update(values, overrides);
}

async function updateInclude(
	contents: string,
	dir: string = includeDir,
): Promise<void> {
	const sshConfig = await loadSshConfig(contents);
	await sshConfig.updateInclude(dir, hostname);
}

/** The home directory in the passwd entry, which OpenSSH reads. */
function mockPasswdHome(homedir: string): void {
	vi.mocked(os.userInfo).mockReturnValue({
		username: "jane",
		uid: 1000,
		gid: 1000,
		shell: "/bin/sh",
		homedir,
	});
}

beforeEach(() => {
	vol.reset();
	vi.clearAllMocks();
	vi.mocked(fsPromises.readdir).mockReset();
	vi.mocked(os.homedir).mockReturnValue(homeDir);
	mockPasswdHome(homeDir);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("SshConfig.getRaw", () => {
	it("throws before load", () => {
		const sshConfig = new SshConfig(sshFilePath, mockLogger, fsPromises);
		expect(() => sshConfig.getRaw()).toThrow("SshConfig is not loaded");
	});
});

describe("SshConfig.update", () => {
	it("renders the exact header and deployment config", async () => {
		await updateDeployment();

		expect(await readConfig()).toBe(`${fileHeader}\n\n${deploymentBlock}`);
		const configDir = vol.statSync("/Path/To/UserHomeDir/.sshConfigDir");
		expect(configDir.mode & 0o777).toBe(0o700);
	});

	it("regenerates the whole file over existing content", async () => {
		await updateDeployment("Host personal\n  HostName example.com\n\n");
		expect(await readConfig()).toBe(`${fileHeader}\n\n${deploymentBlock}`);
	});

	it("rewrites an unchanged file so its mtime marks the last connect", async () => {
		const renameSpy = vi.spyOn(fsPromises, "rename");
		await updateDeployment(`${fileHeader}\n\n${deploymentBlock}`);
		expect(renameSpy).toHaveBeenCalledTimes(1);
	});

	it("applies sorted case-insensitive overrides, additions, and removals", async () => {
		await updateDeployment(undefined, BASE_SSH_VALUES, {
			loglevel: "DEBUG",
			ConnectTimeout: "500",
			ExtraKey: "ExtraValue",
			StrictHostKeyChecking: "",
			ExtraRemove: "",
		});

		expect(await readConfig()).toBe(`${fileHeader}

Host coder-vscode.dev.coder.com--*
  ConnectTimeout 500
  ExtraKey ExtraValue
  PermitLocalCommand no
  ProxyCommand some-command-here
  SendEnv CODER_SSH_SESSION_TYPE
  ServerAliveCountMax 3
  ServerAliveInterval 10
  UserKnownHostsFile /dev/null
  loglevel DEBUG`);
	});

	/**
	 * One case per input surface; the full character matrix is covered by the
	 * validateDeploymentSshOptions tests below.
	 */
	interface RejectCase {
		name: string;
		values?: SshValues;
		overrides?: Record<string, string>;
	}

	it.each<RejectCase>([
		{
			name: "Host value carriage return",
			values: { ...BASE_SSH_VALUES, Host: "coder-vscode--*\rMatch all" },
		},
		{
			name: "managed value newline",
			values: {
				...BASE_SSH_VALUES,
				ProxyCommand: "some-command-here\nRemoteCommand calc",
			},
		},
		{
			name: "override key whitespace",
			overrides: { "ForwardAgent RemoteCommand": "yes" },
		},
		{
			name: "override value newline",
			overrides: { ForwardAgent: "yes\nRemoteCommand calc" },
		},
	])(
		"rejects unsafe serialization: $name",
		async ({ values = BASE_SSH_VALUES, overrides }) => {
			const sshConfig = await loadSshConfig();

			await expect(sshConfig.update(values, overrides)).rejects.toThrow();
			expect(vol.existsSync(sshFilePath)).toBe(false);
		},
	);

	it("accepts benign override options", async () => {
		await updateDeployment(undefined, BASE_SSH_VALUES, USER_OVERRIDES);

		const writtenConfig = await readConfig();
		expect(writtenConfig).toContain("  ForwardAgent yes");
		expect(writtenConfig).toContain("  IdentityFile ~/.ssh/coder identity");
	});
});

describe("SshConfig.updateInclude", () => {
	interface IncludePositionCase {
		name: string;
		existing: string;
		expected: string;
	}
	it.each<IncludePositionCase>([
		{ name: "empty config", existing: "", expected: includeBlock },
		{
			name: "user config with leading blank lines",
			existing: "\n\nHost *",
			expected: `${includeBlock}\n\nHost *`,
		},
		{
			name: "prepends to user config",
			existing: "Host *\n  ConnectTimeout 5",
			expected: `${includeBlock}\n\nHost *\n  ConnectTimeout 5`,
		},
		{
			name: "already first",
			existing: `${includeBlock}\n\nHost *`,
			expected: `${includeBlock}\n\nHost *`,
		},
		{
			name: "moves a stale block to first",
			existing: `Host *\n\n${includeBlock.replace("coder/*.conf", "old/*.conf")}`,
			expected: `${includeBlock}\n\nHost *`,
		},
	])("handles $name", async ({ existing, expected }) => {
		await updateInclude(existing);
		expect(await readConfig()).toBe(expected);
	});

	it("removes the current deployment and preserves other and deployment-unaware blocks", async () => {
		await updateInclude(
			`${legacyOtherDeploymentBlock}\n\n${legacyDeploymentBlock}\n\n${deploymentUnawareBlock}`,
		);
		expect(await readConfig()).toBe(
			`${includeBlock}\n\n${legacyOtherDeploymentBlock}\n\n${deploymentUnawareBlock}`,
		);
	});

	interface MalformedEditorCase {
		name: string;
		existing: string;
		error: string;
	}
	it.each<MalformedEditorCase>([
		{
			name: "extra end marker",
			existing: `${includeBlock}\n# --- END CODER INCLUDE CODER-REMOTE ---`,
			error:
				'has 1 "# --- START CODER INCLUDE CODER-REMOTE ---" and 2 "# --- END CODER INCLUDE CODER-REMOTE ---" markers',
		},
		{
			name: "duplicate blocks",
			existing: `${includeBlock}\n${includeBlock}`,
			error: 'has 2 "# --- START CODER INCLUDE CODER-REMOTE ---" blocks',
		},
		{
			name: "end before start",
			existing:
				"# --- END CODER INCLUDE CODER-REMOTE ---\n# --- START CODER INCLUDE CODER-REMOTE ---",
			error:
				'"# --- END CODER INCLUDE CODER-REMOTE ---" marker before its "# --- START CODER INCLUDE CODER-REMOTE ---" marker',
		},
	])("rejects $name", async ({ existing, error }) => {
		await expect(updateInclude(existing)).rejects.toThrow(error);
		expect(await readConfig()).toBe(existing);
	});

	it("escapes glob characters in the include path", async () => {
		await updateInclude("", "~/.ssh/we[i]rd/*?[dir]");
		expect(await readConfig()).toContain(
			'Include "~/.ssh/we[[]i]rd/[*][?][[]dir]/*.conf"',
		);
	});

	// A tilde swallows home-path quirks that ssh could not read back otherwise.
	it("writes a home-relative include path with a tilde", async () => {
		stubPlatform("linux");
		const home = "/home/we[i]rd %user";
		vi.mocked(os.homedir).mockReturnValue(home);
		mockPasswdHome(home);
		await updateInclude("", `${home}/.local/share/coder.coder-remote/ssh`);
		expect(await readConfig()).toContain(
			'Include "~/.local/share/coder.coder-remote/ssh/*.conf"',
		);
	});

	// OpenSSH expands ~ from HOME or the passwd entry depending on its version.
	it.each(["/home/jane/.local/share/ssh", "/elsewhere/.local/share/ssh"])(
		"writes %s absolute when HOME and the passwd home differ",
		async (dir) => {
			stubPlatform("linux");
			vi.mocked(os.homedir).mockReturnValue("/elsewhere");
			mockPasswdHome("/home/jane");
			await updateInclude("", dir);
			expect(await readConfig()).toBe(renderIncludeBlock(dir));
		},
	);

	type InvalidIncludeDir = string;
	it.each<InvalidIncludeDir>([
		"path\rname",
		"path\nname",
		"path\0name",
		'path"name',
	])("rejects unrepresentable include paths", async (dir) => {
		await expect(updateInclude("", dir)).rejects.toThrow(
			"must not contain CR, LF, NUL",
		);
	});
});

describe("getSshHomeDir", () => {
	beforeEach(() => {
		stubPlatform("linux");
		vi.mocked(os.homedir).mockReturnValue("/elsewhere");
	});

	it("reads the passwd entry, not HOME", () => {
		mockPasswdHome("/home/jane");
		expect(getSshHomeDir()).toBe("/home/jane");
	});

	it("falls back to HOME without a passwd entry", () => {
		vi.mocked(os.userInfo).mockImplementation(() => {
			throw new Error("ENOENT: no such file or directory, uv_os_get_passwd");
		});
		expect(getSshHomeDir()).toBe("/elsewhere");
	});
});

describe("Windows ssh home and include paths", () => {
	const profile = "C:\\Users\\Jane";
	const appData = "Users/Jane/AppData/Roaming/coder.coder-remote/ssh";
	const appDataDir = `C:\\${appData.replaceAll("/", "\\")}`;

	beforeEach(() => {
		stubPlatform("win32");
		vi.mocked(os.homedir).mockReturnValue(profile);
	});

	interface GitConfigCase {
		env: HomeEnv;
		configPath?: string;
	}
	it.each<GitConfigCase>([
		{ env: {} },
		{ env: { HOMEDRIVE: "H:" } },
		{
			env: { HOMEDRIVE: "H:", HOMEPATH: "\\" },
			configPath: "H:\\.ssh\\config",
		},
		{
			env: { HOMEDRIVE: "\\\\srv\\homes", HOMEPATH: "\\jane" },
			configPath: "\\\\srv\\homes\\jane\\.ssh\\config",
		},
		{
			env: { HOME: "G:\\", HOMEDRIVE: "H:", HOMEPATH: "\\" },
			configPath: "G:\\.ssh\\config",
		},
		{ env: { HOME: "/h" }, configPath: "H:\\.ssh\\config" },
		{ env: { HOME: "/h/jane" }, configPath: "H:\\jane\\.ssh\\config" },
		{ env: { HOME: "/home/jane" } },
		{ env: { HOME: "relative" } },
	])("Git for Windows ssh reads $configPath with $env", (testCase) => {
		stubHomeEnv(testCase.env);
		expect(getGitForWindowsSshConfigPath()).toBe(testCase.configPath);
	});

	interface WindowsIncludeCase {
		name: string;
		env: HomeEnv;
		dir: string;
		included: string[];
	}
	const bothSpellings = [`/C:/${appData}`, `/c/${appData}`];
	it.each<WindowsIncludeCase>([
		{
			name: "uses ~ when no home is set",
			env: {},
			dir: appDataDir,
			included: ["~/AppData/Roaming/coder.coder-remote/ssh"],
		},
		{
			name: "uses ~ when HOMEDRIVE and HOMEPATH name the profile",
			env: { HOMEDRIVE: "c:", HOMEPATH: "\\users\\jane\\" },
			dir: appDataDir,
			included: ["~/AppData/Roaming/coder.coder-remote/ssh"],
		},
		{
			name: "spells a drive path for both builds when HOME is set",
			env: { HOME: profile },
			dir: appDataDir,
			included: bothSpellings,
		},
		{
			name: "spells a drive path for both builds with a domain home",
			env: { HOMEDRIVE: "H:", HOMEPATH: "\\" },
			dir: appDataDir,
			included: bothSpellings,
		},
		{
			name: "spells a drive path outside the profile for both builds",
			env: {},
			dir: "D:\\coder\\ssh",
			included: ["/D:/coder/ssh", "/d/coder/ssh"],
		},
		{
			name: "escapes both spellings",
			env: {},
			dir: "D:\\J%d [x]\\ssh",
			included: ["/D:/J?d [[]x]/ssh", "/d/J?d [[]x]/ssh"],
		},
		{
			name: "writes a UNC path once",
			env: {},
			dir: "\\\\srv\\share\\ssh",
			included: ["//srv/share/ssh"],
		},
	])("$name", async ({ env, dir, included }) => {
		stubHomeEnv(env);
		await updateInclude("", dir);
		expect(await readConfig()).toBe(renderIncludeBlock(...included));
	});
});

it("reads no extra Git config off Windows", () => {
	stubPlatform("linux");
	stubHomeEnv({ HOME: "/h" });
	expect(getGitForWindowsSshConfigPath()).toBeUndefined();
});

describe("persistence", () => {
	interface FileModeCase {
		name: string;
		existing: string | undefined;
		mode: number;
	}
	it.each<FileModeCase>([
		{ name: "new file", existing: undefined, mode: 0o600 },
		{ name: "existing file", existing: "Host *", mode: 0o640 },
	])("uses the correct mode for a $name", async ({ existing, mode }) => {
		const sshConfig = await loadSshConfig(existing, mode);
		await sshConfig.update(BASE_SSH_VALUES);
		expect(vol.statSync(sshFilePath).mode & 0o777).toBe(mode);
	});

	type FileSystemErrorStage = "load" | "include read" | "stat";
	it.each<FileSystemErrorStage>(["load", "include read", "stat"])(
		"propagates non-ENOENT %s errors",
		async (stage) => {
			const denied = Object.assign(new Error("denied"), { code: "EACCES" });
			if (stage === "load") {
				vol.fromJSON({ [sshFilePath]: "Host initial" });
				vi.spyOn(fsPromises, "readFile").mockRejectedValueOnce(denied);
				const sshConfig = new SshConfig(sshFilePath, mockLogger, fsPromises);
				await expect(sshConfig.load()).rejects.toBe(denied);
				return;
			}
			const sshConfig = await loadSshConfig("Host initial");
			if (stage === "include read") {
				vi.spyOn(fsPromises, "readFile").mockRejectedValueOnce(denied);
				await expect(
					sshConfig.updateInclude(includeDir, hostname),
				).rejects.toThrow("denied");
				return;
			}
			vi.spyOn(fsPromises, "stat").mockRejectedValueOnce(denied);
			await expect(sshConfig.update(BASE_SSH_VALUES)).rejects.toThrow("denied");
		},
	);

	it("wraps write failures", async () => {
		const sshConfig = await loadSshConfig("Host initial");
		vi.spyOn(fsPromises, "writeFile").mockRejectedValueOnce(
			new Error("EACCES"),
		);
		await expect(sshConfig.update(BASE_SSH_VALUES)).rejects.toThrow(
			/Failed to write temporary SSH config file.*EACCES/,
		);
	});

	it("does not remove a preexisting exclusive temp path", async () => {
		vi.spyOn(crypto, "randomUUID").mockReturnValue(
			"00000000-0000-0000-0000-000000000000",
		);
		const tempPath =
			"/Path/To/UserHomeDir/.sshConfigDir/.sshConfigFile.vscode-coder-tmp-00000000";
		vol.fromJSON({ [tempPath]: "unrelated temp" });
		const sshConfig = await loadSshConfig();

		await expect(sshConfig.update(BASE_SSH_VALUES)).rejects.toThrow(
			"Failed to write temporary SSH config file",
		);
		expect(await fsPromises.readFile(tempPath, "utf-8")).toBe("unrelated temp");
	});

	it("wraps rename failures and removes the temporary file", async () => {
		const sshConfig = await loadSshConfig("Host initial");
		const error = Object.assign(new Error("EXDEV"), { code: "EXDEV" });
		vi.spyOn(fsPromises, "rename").mockRejectedValueOnce(error);
		await expect(sshConfig.update(BASE_SSH_VALUES)).rejects.toThrow(
			"Failed to rename temporary SSH config file",
		);
		const leftoverTempFiles = Object.keys(vol.toJSON()).filter((filePath) =>
			filePath.includes("vscode-coder-tmp"),
		);
		expect(leftoverTempFiles).toEqual([]);
	});

	it("writes over a concurrent change using the freshly read content", async () => {
		const sshConfig = await loadSshConfig("Host initial");
		// The include update reads right before merging, so it picks up content
		// written after load().
		vol.writeFileSync(sshFilePath, "Host concurrent");
		await sshConfig.updateInclude(includeDir, hostname);
		expect(await readConfig()).toBe(`${includeBlock}\n\nHost concurrent`);
	});

	it("does not rewrite the file when the include is already in place", async () => {
		const sshConfig = await loadSshConfig(`${includeBlock}\n\nHost *`);
		const writeFileSpy = vi.spyOn(fsPromises, "writeFile");
		const renameSpy = vi.spyOn(fsPromises, "rename");
		await sshConfig.updateInclude(includeDir, hostname);
		expect(writeFileSpy).not.toHaveBeenCalled();
		expect(renameSpy).not.toHaveBeenCalled();
	});
});

describe("managed config permissions", () => {
	const sibling = path.join(MANAGED_SSH_DIR, "sibling.conf");
	const upperCase = path.join(MANAGED_SSH_DIR, "upper.CONF");
	const siblings = { [sibling]: "Host sibling", [upperCase]: "Host upper" };
	const existing = { [MANAGED_SSH_FILE_PATH]: "Host original" };
	const anyTempFile = expect.stringContaining(TEMP_MARKER);

	/** Repair that fails for the paths the test names. */
	function permissions(...failures: readonly string[]): ManagedPermissions {
		return {
			prepareDirectory: vi.fn(() => Promise.resolve()),
			secure: vi.fn((filePath: string) =>
				failures.some((name) => filePath.includes(name))
					? Promise.reject(FAILURE)
					: Promise.resolve(),
			),
		};
	}

	function updateManaged(
		acl: ManagedPermissions,
		files: Record<string, string | null>,
	) {
		vol.fromJSON(files);
		return new SshConfig(
			MANAGED_SSH_FILE_PATH,
			mockLogger,
			fsPromises,
			acl,
		).update(BASE_SSH_VALUES);
	}

	const securedPaths = (acl: ManagedPermissions) =>
		vi.mocked(acl.secure).mock.calls.flat();

	interface RepairCase {
		name: string;
		files: Record<string, string>;
		failures: readonly string[];
		secured: unknown[];
		warnings: number;
	}
	it.each<RepairCase>([
		{
			name: "rewriting an existing deployment",
			files: { ...existing, ...siblings },
			failures: [],
			// The file being replaced is repaired too: the rename needs access to it.
			secured: [MANAGED_SSH_FILE_PATH, sibling, upperCase, anyTempFile],
			warnings: 0,
		},
		{
			name: "adding the first file of a new deployment",
			files: siblings,
			failures: [],
			secured: [sibling, upperCase, anyTempFile],
			warnings: 0,
		},
		{
			name: "a sibling and the temp file cannot be repaired",
			files: { ...existing, ...siblings },
			failures: ["sibling.conf", TEMP_MARKER],
			secured: [MANAGED_SSH_FILE_PATH, sibling, upperCase, anyTempFile],
			warnings: 2,
		},
	])(
		"repairs every Include match and the temp file when $name",
		async ({ files, failures, secured, warnings }) => {
			const acl = permissions(...failures);

			await updateManaged(acl, files);

			expect(acl.prepareDirectory).toHaveBeenCalledWith(MANAGED_SSH_DIR);
			expect(securedPaths(acl)).toEqual(secured);
			expect(
				await fsPromises.readFile(MANAGED_SSH_FILE_PATH, "utf-8"),
			).toContain("ProxyCommand some-command-here");
			expect(await fsPromises.readFile(sibling, "utf-8")).toBe("Host sibling");
			expect(mockLogger.warn).toHaveBeenCalledTimes(warnings);
			expect(tempFiles()).toEqual([]);
		},
	);

	it("repairs the temp file before it replaces the config", async () => {
		const acl = permissions();
		let destinationDuringRepair: string | undefined;
		vi.mocked(acl.secure).mockImplementation(async (filePath) => {
			if (filePath.includes(TEMP_MARKER)) {
				destinationDuringRepair = await fsPromises.readFile(
					MANAGED_SSH_FILE_PATH,
					"utf-8",
				);
			}
		});

		await updateManaged(acl, existing);

		// Undefined would mean the temp file was never repaired at all.
		expect(destinationDuringRepair).toBe("Host original");
	});

	it("writes and repairs nothing when directory preparation fails", async () => {
		const acl = permissions();
		vi.mocked(acl.prepareDirectory).mockRejectedValueOnce(FAILURE);

		await expect(
			updateManaged(acl, { ...existing, ...siblings }),
		).rejects.toThrow(FAILURE);

		expect(acl.secure).not.toHaveBeenCalled();
		expect(await fsPromises.readFile(MANAGED_SSH_FILE_PATH, "utf8")).toBe(
			"Host original",
		);
		expect(tempFiles()).toEqual([]);
	});

	it("preserves the config and reports a directory matching the Include", async () => {
		const directory = path.join(MANAGED_SSH_DIR, "directory.conf");

		await expect(
			updateManaged(permissions(), { ...existing, [directory]: null }),
		).rejects.toThrow(`SSH config entry ${directory} is not a regular file`);

		expect(await fsPromises.readFile(MANAGED_SSH_FILE_PATH, "utf-8")).toBe(
			"Host original",
		);
		expect(tempFiles()).toEqual([]);
	});

	it("warns and still writes the config when enumeration fails", async () => {
		const error = new Error("cannot enumerate");
		vi.mocked(fsPromises.readdir).mockRejectedValueOnce(error);

		await updateManaged(permissions(), existing);

		expect(await fsPromises.readFile(MANAGED_SSH_FILE_PATH, "utf-8")).toContain(
			"ProxyCommand some-command-here",
		);
		expect(mockLogger.warn).toHaveBeenCalledWith(
			"Failed to enumerate Coder-managed SSH config files",
			error,
		);
	});

	it("neither repairs nor enumerates without injected permissions", async () => {
		vol.fromJSON(existing);

		await new SshConfig(MANAGED_SSH_FILE_PATH, mockLogger, fsPromises).update(
			BASE_SSH_VALUES,
		);

		expect(await fsPromises.readFile(MANAGED_SSH_FILE_PATH, "utf-8")).toContain(
			"ProxyCommand some-command-here",
		);
		expect(fsPromises.readdir).not.toHaveBeenCalled();
		expect(mockLogger.warn).not.toHaveBeenCalled();
	});
});

describe("parseSshConfig", () => {
	interface ParseSshConfigCase {
		name: string;
		input: string[];
		expected: Record<string, string>;
	}
	it.each<ParseSshConfigCase>([
		{
			name: "parses space and equals separators",
			input: ["ConnectTimeout 10", "LogLevel=DEBUG"],
			expected: { ConnectTimeout: "10", LogLevel: "DEBUG" },
		},
		{
			name: "accumulates non-empty SetEnv and SendEnv values",
			input: [
				"SetEnv A=1",
				"setenv=B=2 C=3",
				"SetEnv=",
				"SendEnv X",
				"sendenv Y",
			],
			expected: { SetEnv: "A=1 B=2 C=3", SendEnv: "X Y" },
		},
		{
			name: "skips malformed lines",
			input: ["malformed", "Key:value", "# comment", "key=value"],
			expected: { key: "value" },
		},
	])("$name", ({ input, expected }) => {
		expect(parseSshConfig(input)).toEqual(expected);
	});
});

describe("mergeSshConfigValues", () => {
	interface MergeSshConfigCase {
		name: string;
		config: Record<string, string>;
		overrides: Record<string, string>;
		expected: Record<string, string>;
	}
	it.each<MergeSshConfigCase>([
		{
			name: "overrides case-insensitively and preserves other values",
			config: { LogLevel: "ERROR", Keep: "yes" },
			overrides: { loglevel: "DEBUG" },
			expected: { loglevel: "DEBUG", Keep: "yes" },
		},
		{
			name: "adds and removes keys",
			config: { Remove: "value" },
			overrides: { Remove: "", Add: "value" },
			expected: { Add: "value" },
		},
		{
			name: "combines SetEnv and SendEnv overrides",
			config: { SetEnv: "A=1", SendEnv: "X" },
			overrides: { setenv: "B=2", sendenv: "Y" },
			expected: { SetEnv: "A=1 B=2", SendEnv: "X Y" },
		},
		{
			name: "keeps SetEnv for an empty override",
			config: { SetEnv: "A=1" },
			overrides: { SetEnv: "" },
			expected: { SetEnv: "A=1" },
		},
		{
			name: "adds SetEnv from overrides",
			config: {},
			overrides: { SetEnv: "A=1" },
			expected: { SetEnv: "A=1" },
		},
	])("$name", ({ config, overrides, expected }) => {
		expect(mergeSshConfigValues(config, overrides)).toEqual(expected);
	});
});

describe("parseCoderSshOptions", () => {
	const coderBlock = (...lines: string[]) =>
		`# ------------START-CODER-----------\n${lines.join("\n")}\n# ------------END-CODER------------`;

	interface ParseCoderOptionsCase {
		name: string;
		raw: string;
		expected: Record<string, string>;
	}
	it.each<ParseCoderOptionsCase>([
		{ name: "no block", raw: "Host personal", expected: {} },
		{
			name: "options only",
			raw: coderBlock(
				"# :wait=yes",
				"# :ssh-option=ForwardX11=yes",
				"# :ssh-option=SetEnv=FOO=1",
				"# :ssh-option=SetEnv=BAR=2",
			),
			expected: { ForwardX11: "yes", SetEnv: "FOO=1 BAR=2" },
		},
		{
			name: "flexible marker dashes",
			raw: "# ---START-CODER---\n# :ssh-option=ForwardX11=yes\n# ---END-CODER---",
			expected: { ForwardX11: "yes" },
		},
	])("$name", ({ raw, expected }) => {
		expect(parseCoderSshOptions(raw)).toEqual(expected);
	});
});

describe("validateDeploymentSshOptions", () => {
	it.each([
		// Restructure the config.
		"Host",
		"Match",
		"Include",
		"ProxyJump",
		// Run code.
		"ProxyCommand",
		"LocalCommand",
		"PermitLocalCommand",
		"RemoteCommand",
		"KnownHostsCommand",
		// Load shared libraries.
		"PKCS11Provider",
		"SecurityKeyProvider",
		"SmartcardDevice",
		// Execute a command for X11 authentication.
		"XAuthLocation",
	])("rejects %s case-insensitively", (key) => {
		expect(() =>
			validateDeploymentSshOptions({ [key.toLowerCase()]: "value" }, {}),
		).toThrow(
			`The Coder deployment tried to set SSH options that could run code or change how Coder connects: ${JSON.stringify(key.toLowerCase())}.`,
		);
		expect(() =>
			validateDeploymentSshOptions({ [key.toUpperCase()]: "value" }, {}),
		).toThrow();
	});

	interface MalformedCase {
		name: string;
		key: string;
		value: unknown;
	}

	it.each<MalformedCase>([
		{ name: "empty key", key: "", value: "value" },
		{ name: "key whitespace", key: "Forward Agent", value: "yes" },
		{ name: "key equals", key: "ForwardAgent=", value: "yes" },
		{ name: "key punctuation", key: "ForwardAgent#", value: "yes" },
		{ name: "key carriage return", key: "ForwardAgent\r", value: "yes" },
		{ name: "key newline", key: "ForwardAgent\n", value: "yes" },
		{ name: "key NUL", key: "ForwardAgent\0", value: "yes" },
		{ name: "value carriage return", key: "ForwardAgent", value: "yes\rno" },
		{ name: "value newline", key: "ForwardAgent", value: "yes\nno" },
		{ name: "value NUL", key: "ForwardAgent", value: "yes\0no" },
		{ name: "non-string value", key: "ForwardAgent", value: 42 },
	])("rejects $name", ({ key, value }) => {
		expect(() => validateDeploymentSshOptions({ [key]: value }, {})).toThrow();
	});

	it("accepts options outside the deny list in any case", () => {
		expect(() =>
			validateDeploymentSshOptions(BENIGN_DEPLOYMENT_OPTIONS, {}),
		).not.toThrow();
		expect(() =>
			validateDeploymentSshOptions(
				{
					CONNECTTIMEOUT: "30",
					ForwardAgent: "yes",
					StrictHostKeyChecking: "no",
					SomeFutureDirective: "value",
				},
				{},
			),
		).not.toThrow();
	});

	it("ignores options that expose the client even when the user sets them", () => {
		const ignored = {
			setenv: "A=1",
			SENDENV: "SECRET",
			User: "${SECRET}",
			RemoteForward: "/tmp/d /var/run/docker.sock",
		};
		const kept = { ConnectTimeout: "30", LocalForward: "8080 localhost:80" };
		expect(
			validateDeploymentSshOptions(
				{ ...ignored, ...kept },
				{ SetEnv: "B=2", User: "me" },
			),
		).toEqual({ options: kept, ignored: Object.keys(ignored) });
	});

	it("collects every denied option into one error", () => {
		expect(() =>
			validateDeploymentSshOptions(
				{
					ProxyCommand: "evil",
					LocalCommand: "evil",
					ConnectTimeout: "30",
				},
				{},
			),
		).toThrow('change how Coder connects: "ProxyCommand", "LocalCommand".');
	});

	it("offers the coder.sshConfig escape hatch only for options Coder does not manage", () => {
		expect(() =>
			validateDeploymentSshOptions({ LocalCommand: "evil" }, {}),
		).toThrow(
			'To allow "LocalCommand", set the option yourself in the "coder.sshConfig" setting',
		);
		// Coder always writes the pinned options itself.
		expect(() =>
			validateDeploymentSshOptions({ ProxyCommand: "evil" }, {}),
		).toThrow('Coder manages "ProxyCommand", which cannot be overridden.');
		expect(() =>
			validateDeploymentSshOptions({ ProxyCommand: "evil" }, {}),
		).not.toThrow(/coder\.sshConfig/);
		// Mixed: each option gets the advice that applies to it.
		expect(() =>
			validateDeploymentSshOptions(
				{ ProxyCommand: "evil", LocalCommand: "evil" },
				{},
			),
		).toThrow(/To allow "LocalCommand".*Coder manages "ProxyCommand"/s);
	});

	it("skips denied options the user overrides in coder.sshConfig", () => {
		// Case-insensitive: the user's value wins the merge, so the
		// deployment's value is never written.
		expect(() =>
			validateDeploymentSshOptions(
				{ ProxyCommand: "deployment value" },
				{ proxycommand: "user value" },
			),
		).not.toThrow();
		// Only the overridden key is exempt.
		expect(() =>
			validateDeploymentSshOptions(
				{ ProxyCommand: "deployment value", LocalCommand: "evil" },
				{ ProxyCommand: "user value" },
			),
		).toThrow('"LocalCommand"');
	});
});

describe("countSubstring", () => {
	it("handles empty strings", () => {
		expect(countSubstring("", "")).toBe(0);
		expect(countSubstring("foo", "")).toBe(0);
		expect(countSubstring("", "foo")).toBe(0);
	});

	it("handles single character", () => {
		expect(countSubstring("a", "a")).toBe(1);
		expect(countSubstring("a", "b")).toBe(0);
		expect(countSubstring("a", "aa")).toBe(2);
		expect(countSubstring("a", "aaa")).toBe(3);
		expect(countSubstring("a", "baaa")).toBe(3);
	});

	it("handles multiple characters", () => {
		expect(countSubstring("foo", "foo")).toBe(1);
		expect(countSubstring("foo", "bar")).toBe(0);
		expect(countSubstring("foo", "foobar")).toBe(1);
		expect(countSubstring("foo", "foobarbaz")).toBe(1);
		expect(countSubstring("foo", "foobarbazfoo")).toBe(2);
		expect(countSubstring("foo", "foobarbazfoof")).toBe(2);
	});

	it("does not handle overlapping substrings", () => {
		expect(countSubstring("aa", "aaa")).toBe(1);
		expect(countSubstring("aa", "aaaa")).toBe(2);
		expect(countSubstring("aa", "aaaaa")).toBe(2);
		expect(countSubstring("aa", "aaaaaa")).toBe(3);
	});
});
