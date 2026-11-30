import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const WORKFLOW_PATH = path.resolve(
	import.meta.dirname,
	"../../.github/workflows/release.yaml",
);
const STEP_QUERIES = {
	request: '.jobs.validate.steps[] | select(.name == "Check the request").run',
	tag: '.jobs.approve.steps[] | select(.id == "check").run',
};
// Keeps the developer's Git config, such as commit signing, out of the scratch repository.
const ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: os.devNull,
	GIT_CONFIG_NOSYSTEM: "1",
};

interface Release {
	version: string;
	commit: string;
	prerelease: boolean;
}

/** Reads a value from the release workflow with yq v4. */
function readWorkflow(query: string): string {
	return execFileSync("yq", ["-er", query, WORKFLOW_PATH], {
		encoding: "utf8",
	}).trim();
}

/** The message the release workflow gives a tag it creates. */
function tagMessage({ version, prerelease }: Omit<Release, "commit">): string {
	return `Release ${version} (prerelease=${prerelease})`;
}

// The steps are Bash written for the Ubuntu runner; they also need Git, jq and yq.
describe.skipIf(process.platform === "win32")("release workflow", () => {
	let dir: string;
	let older: Release;
	let stable: Release;
	let preview: Release;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-workflow-"));
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Release test");
		git("config", "user.email", "release@example.invalid");
		older = commitRelease("v1.0.1", true);
		stable = commitRelease("v1.0.2", false);
		preview = commitRelease("v1.0.3", true);
		git("update-ref", "refs/remotes/origin/main", stable.commit);
		git("update-ref", "refs/remotes/origin/preview", preview.commit);
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function git(...args: string[]): string {
		return execFileSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: ENV,
		}).trim();
	}

	/**
	 * Commits a package.json at the version. The commit message is the tag
	 * message, so only its object type tells a lightweight tag on it apart.
	 */
	function commitRelease(version: string, prerelease: boolean): Release {
		fs.writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ version: version.slice(1) }),
		);
		git("add", "package.json");
		git("commit", "-qm", tagMessage({ version, prerelease }));
		return { version, prerelease, commit: git("rev-parse", "HEAD") };
	}

	/** Tags the release as the workflow does, or with an older message. */
	function tag(release: Release, message = tagMessage(release)): void {
		git("tag", "-am", message, release.version, release.commit);
	}

	/** Runs a workflow step for the release, as a dispatch on main would. */
	function run(step: keyof typeof STEP_QUERIES, release: Release) {
		const outputPath = path.join(dir, "github-output");
		fs.writeFileSync(outputPath, "");
		const result = spawnSync("bash", ["-c", readWorkflow(STEP_QUERIES[step])], {
			cwd: dir,
			encoding: "utf8",
			env: {
				...ENV,
				VERSION: release.version,
				COMMIT: release.commit,
				PRERELEASE: String(release.prerelease),
				GITHUB_REF: "refs/heads/main",
				GITHUB_SHA: stable.commit,
				GITHUB_OUTPUT: outputPath,
				GITHUB_REPOSITORY: "coder/vscode-coder",
			},
		});
		return {
			status: result.status,
			log: result.stdout + result.stderr,
			outputs: fs.readFileSync(outputPath, "utf8").trim(),
		};
	}

	describe("request", () => {
		it("accepts a stable release on main", () => {
			expect(run("request", stable)).toMatchObject({ status: 0 });
		});

		it("accepts a pre-release on main or on another branch", () => {
			expect(run("request", older)).toMatchObject({ status: 0 });
			expect(run("request", preview)).toMatchObject({ status: 0 });
		});

		it("rejects a stable release off main", () => {
			expect(run("request", { ...preview, prerelease: false })).toMatchObject({
				status: 1,
				log: expect.stringMatching(/not on main/),
			});
		});

		it("rejects a pre-release that is on no branch", () => {
			git("update-ref", "-d", "refs/remotes/origin/preview");
			expect(run("request", preview)).toMatchObject({
				status: 1,
				log: expect.stringMatching(/not on a branch/),
			});
		});

		it("rejects a version that differs from package.json", () => {
			expect(run("request", { ...stable, version: "v1.0.4" })).toMatchObject({
				status: 1,
				log: expect.stringMatching(/does not match package\.json/),
			});
		});
	});

	describe("tag", () => {
		it("allocates tags in one queue across all versions", () => {
			expect(readWorkflow(".jobs.approve.concurrency.group")).toBe(
				"release-tag-allocation",
			);
			expect(readWorkflow(".jobs.approve.concurrency.queue")).toBe("max");
		});

		it("records the channel in a new tag", () => {
			expect(run("tag", stable)).toMatchObject({
				status: 0,
				outputs: `message=${tagMessage(stable)}`,
			});
			expect(run("tag", preview)).toMatchObject({
				status: 0,
				outputs: `message=${tagMessage(preview)}`,
			});
		});

		it("lets a retry reuse its tag", () => {
			tag(stable);
			expect(run("tag", stable)).toMatchObject({ status: 0, outputs: "" });
		});

		it("rejects a retry on the other channel", () => {
			tag(stable);
			expect(run("tag", { ...stable, prerelease: true })).toMatchObject({
				status: 1,
				log: expect.stringMatching(/channel/),
			});
		});

		it("rejects a version tagged at another commit", () => {
			tag(stable);
			expect(run("tag", { ...stable, commit: older.commit })).toMatchObject({
				status: 1,
				log: expect.stringMatching(/already exists/),
			});
		});

		it("rejects a commit that was already released", () => {
			tag(stable);
			expect(run("tag", { ...stable, version: "v1.0.4" })).toMatchObject({
				status: 1,
				log: expect.stringMatching(/already released/),
			});
		});

		it("rejects a version that is not newer than the latest", () => {
			tag(stable);
			expect(run("tag", older)).toMatchObject({
				status: 1,
				log: expect.stringMatching(/not newer/),
			});
		});

		it("rejects a lightweight tag", () => {
			git("tag", stable.version, stable.commit);
			expect(run("tag", stable)).toMatchObject({
				status: 1,
				log: expect.stringMatching(/channel/),
			});
		});

		it("rejects a tag that does not record its channel", () => {
			tag(stable, `Release ${stable.version}`);
			expect(run("tag", stable)).toMatchObject({
				status: 1,
				log: expect.stringMatching(/channel/),
			});
		});
	});
});
