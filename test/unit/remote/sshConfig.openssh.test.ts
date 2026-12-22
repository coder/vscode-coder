import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import {
	getGitForWindowsSshConfigPath,
	includeCoderSshConfig,
	type SshValues,
	writeCoderSshConfig,
} from "@/remote/sshConfig";

import { createMockLogger } from "../../mocks/testHelpers";
import { type HomeEnv, stubHomeEnv } from "../../utils/platform";

const run = promisify(execFile);
const sshAvailable = !spawnSync("ssh", ["-V"]).error;
// Generous for slow CI runners; each ssh -G call is local and fast.
const TEST_TIMEOUT_MS = 30_000;
const SSH_RESOLVE_TIMEOUT_MS = 10_000;

const sshValues = (
	hostname: string,
	proxyCommand: string,
	editor = "vscode",
): SshValues => ({
	Host: `coder-${editor}.${hostname}--*`,
	ProxyCommand: proxyCommand,
	ConnectTimeout: "0",
	StrictHostKeyChecking: "no",
	UserKnownHostsFile: "/dev/null",
	PermitLocalCommand: "no",
	LogLevel: "ERROR",
	ServerAliveInterval: "10",
	ServerAliveCountMax: "3",
	SendEnv: "CODER_SSH_SESSION_TYPE",
});

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) {
		await fs.rm(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

/** Real files and the real ssh binary; only the editor plumbing is absent. */
async function createFixture(includeDirName: string) {
	// Windows tmpdir paths use 8.3 short names ssh cannot glob; the product
	// writes under the home directory anyway.
	const root = process.platform === "win32" ? os.homedir() : os.tmpdir();
	tempDir = await fs.mkdtemp(path.join(root, "coder-ssh-test-"));
	const logger = createMockLogger();
	const includeDir = path.join(tempDir, includeDirName);
	const userConfigPath = path.join(tempDir, "config");

	return {
		includeDir,
		/** What the extension does on connect: write our file, then include it. */
		async connect(hostname: string, proxyCommand: string, editor = "vscode") {
			await writeCoderSshConfig(
				{ path: path.join(includeDir, `${editor}--${hostname}.conf`) },
				{ values: sshValues(hostname, proxyCommand, editor) },
				logger,
			);
			await includeCoderSshConfig(
				userConfigPath,
				{ dir: includeDir, safeHostname: hostname },
				logger,
			);
		},
		async seedUserConfig(contents: string) {
			await fs.writeFile(userConfigPath, contents);
		},
		async appendUserConfig(contents: string) {
			await fs.appendFile(userConfigPath, contents);
		},
		/** The host's effective options according to the real ssh. */
		async resolve(host: string, ssh = "ssh") {
			const { stdout } = await run(ssh, ["-G", "-F", userConfigPath, host], {
				timeout: SSH_RESOLVE_TIMEOUT_MS,
			});
			return stdout;
		},
	};
}

describe.skipIf(!sshAvailable)("include resolution by real OpenSSH", () => {
	it(
		"prefers the included file over a stale block and a later Host *",
		async () => {
			const ssh = await createFixture("Code Dir");
			await ssh.seedUserConfig(
				[
					"# --- START CODER VSCODE dev.coder.com ---",
					"Host coder-vscode.dev.coder.com--*",
					"  ProxyCommand echo stale-wins",
					"# --- END CODER VSCODE dev.coder.com ---",
					"",
				].join("\n"),
			);
			await ssh.connect("dev.coder.com", "echo dev-wins");
			await ssh.connect("eu.coder.com", "echo eu-wins");
			await ssh.connect("dev.coder.com", "echo cursor-wins", "cursor");
			await ssh.appendUserConfig(
				"\nHost *\n  ProxyCommand echo user-wins\n  ConnectTimeout 9\n",
			);

			const resolved = await ssh.resolve(
				"coder-vscode.dev.coder.com--user--ws",
			);
			expect(resolved).toContain("proxycommand echo dev-wins");
			expect(resolved).toContain("connecttimeout 0");
			expect(resolved).not.toContain("stale-wins");
			expect(
				await ssh.resolve("coder-vscode.eu.coder.com--user--ws"),
			).toContain("proxycommand echo eu-wins");
			expect(
				await ssh.resolve("coder-cursor.dev.coder.com--user--ws"),
			).toContain("proxycommand echo cursor-wins");
		},
		TEST_TIMEOUT_MS,
	);

	// Brackets and % are legal in file names on every platform, unlike * and ?.
	// OpenSSH 9.9+ expands %d to the home directory in Include arguments.
	it(
		"honors glob characters and % in the include path",
		async () => {
			const ssh = await createFixture("we[i]rd 50%d [dir]");
			await ssh.connect("dev.coder.com", "echo dev-wins");
			expect(
				await ssh.resolve("coder-vscode.dev.coder.com--user--ws"),
			).toContain("proxycommand echo dev-wins");
		},
		TEST_TIMEOUT_MS,
	);

	// Newer OpenSSH expands ~ from the passwd entry, so a ~/ include relative
	// to this HOME would match nothing there.
	it.skipIf(process.platform === "win32")(
		"reads the include when HOME differs from the passwd home",
		async () => {
			const ssh = await createFixture("Code Dir");
			stubHomeEnv({ HOME: path.dirname(ssh.includeDir) });
			await ssh.connect("dev.coder.com", "echo dev-wins");
			expect(
				await ssh.resolve("coder-vscode.dev.coder.com--user--ws"),
			).toContain("proxycommand echo dev-wins");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"keeps ssh working when the included directory is deleted",
		async () => {
			const ssh = await createFixture("Code Dir");
			await ssh.connect("dev.coder.com", "echo dev-wins");
			await ssh.appendUserConfig("\nHost *\n  ProxyCommand echo user-wins\n");
			await fs.rm(ssh.includeDir, { recursive: true });

			expect(
				await ssh.resolve("coder-vscode.dev.coder.com--user--ws"),
			).toContain("proxycommand echo user-wins");
		},
		TEST_TIMEOUT_MS,
	);
});

const windowsSshBuilds =
	process.platform === "win32"
		? [
				`${process.env.SystemRoot}\\System32\\OpenSSH\\ssh.exe`,
				`${process.env.ProgramFiles}\\Git\\usr\\bin\\ssh.exe`,
			].filter((ssh) => existsSync(ssh))
		: [];
const gitSsh = windowsSshBuilds.find((ssh) => ssh.includes("Git"));

/** `C:\dir` as Windows sets it at logon: `C:` and `\dir`. */
function homeDriveEnv(dir: string): HomeEnv {
	return { HOMEDRIVE: dir.slice(0, 2), HOMEPATH: dir.slice(2) };
}

interface HomeCase {
	sshPath: string;
	name: string;
	env: HomeEnv;
}

// Windows OpenSSH expands ~ from HOME, else the profile. Git for Windows falls
// back to HOMEDRIVE and HOMEPATH, which Windows sets at logon: the profile by
// default, a network drive such as H:\ for a domain home folder.
describe.skipIf(windowsSshBuilds.length === 0)(
	"include resolution by each Windows ssh build",
	() => {
		const elsewhere = path.join(os.tmpdir(), "elsewhere");
		it.each<HomeCase>(
			windowsSshBuilds.flatMap((sshPath) => [
				{ sshPath, name: "nothing", env: {} },
				{
					sshPath,
					name: "HOMEDRIVE and HOMEPATH at the profile",
					env: homeDriveEnv(os.homedir()),
				},
				{ sshPath, name: "HOME at the profile", env: { HOME: os.homedir() } },
				{ sshPath, name: "HOME elsewhere", env: { HOME: elsewhere } },
				{
					sshPath,
					name: "HOMEDRIVE and HOMEPATH elsewhere",
					env: homeDriveEnv(elsewhere),
				},
				{
					sshPath,
					name: "HOME at the profile and HOMEDRIVE elsewhere",
					env: { HOME: os.homedir(), ...homeDriveEnv(elsewhere) },
				},
			]),
		)(
			"$sshPath reads the include with $name",
			async ({ sshPath, env }) => {
				const ssh = await createFixture("Code Dir");
				stubHomeEnv(env);
				await ssh.connect("dev.coder.com", "echo dev-wins");
				expect(
					await ssh.resolve("coder-vscode.dev.coder.com--user--ws", sshPath),
				).toContain("proxycommand echo dev-wins");
			},
			TEST_TIMEOUT_MS,
		);

		it.each(windowsSshBuilds)(
			"%s reads a non-ASCII include path with a non-ASCII HOME",
			async (sshPath) => {
				const ssh = await createFixture("Jörg/Code Dir");
				stubHomeEnv({ HOME: path.dirname(ssh.includeDir) });
				await ssh.connect("dev.coder.com", "echo dev-wins");
				expect(
					await ssh.resolve("coder-vscode.dev.coder.com--user--ws", sshPath),
				).toContain("proxycommand echo dev-wins");
			},
			TEST_TIMEOUT_MS,
		);

		// Windows OpenSSH reads /c/dir as \c\dir on the current drive.
		it.each(windowsSshBuilds)(
			"%s reads only the include directory",
			async (sshPath) => {
				const ssh = await createFixture("Code Dir");
				stubHomeEnv({ HOME: os.homedir() });
				await ssh.connect("dev.coder.com", "echo dev-wins");
				const [drive, rest] = ssh.includeDir.split(":");
				const lookalike = path.resolve(`/${drive.toLowerCase()}${rest}`);
				const created = await fs.mkdir(lookalike, { recursive: true });
				try {
					await fs.writeFile(
						path.join(lookalike, "other.conf"),
						"Host *\n  ProxyCommand echo lookalike\n",
					);
					expect(await ssh.resolve("example.com", sshPath)).not.toContain(
						"proxycommand",
					);
				} finally {
					await fs.rm(created!, { recursive: true });
				}
			},
			TEST_TIMEOUT_MS,
		);

		// Without -F, Remote-SSH's default, Git ssh reads .ssh/config in its own home.
		it.runIf(gitSsh).each<{ name: string; env: (home: string) => HomeEnv }>([
			{ name: "HOME", env: (home) => ({ HOME: home }) },
			{
				name: "HOME in MSYS form",
				env: (home) => ({
					HOME: `/${home[0].toLowerCase()}${home.slice(2).replaceAll("\\", "/")}`,
				}),
			},
			{ name: "HOMEDRIVE and HOMEPATH", env: homeDriveEnv },
		])(
			"Git for Windows ssh reads the include from its home set by $name",
			async ({ env }) => {
				const ssh = await createFixture("Code Dir");
				const home = path.join(path.dirname(ssh.includeDir), "home");
				stubHomeEnv(env(home));
				await ssh.connect("dev.coder.com", "echo dev-wins");
				const configPath = getGitForWindowsSshConfigPath();
				expect(configPath).toBe(path.join(home, ".ssh", "config"));
				await includeCoderSshConfig(
					configPath!,
					{ dir: ssh.includeDir, safeHostname: "dev.coder.com" },
					createMockLogger(),
				);
				const { stdout } = await run(
					gitSsh!,
					["-G", "--", "coder-vscode.dev.coder.com--user--ws"],
					{ timeout: SSH_RESOLVE_TIMEOUT_MS },
				);
				expect(stdout).toContain("proxycommand echo dev-wins");
			},
			TEST_TIMEOUT_MS,
		);
	},
);
