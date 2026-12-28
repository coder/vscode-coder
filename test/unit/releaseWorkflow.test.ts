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
	verify: '.jobs.verify.steps[] | select(.id == "verify").run',
};
// Made up, so upgrading the tools never touches this test.
const LOCKED_VERSIONS = { vsce: "1.2.3", ovsx: "4.5.6" };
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

// The steps are Bash written for the Ubuntu runner; they also need Git, jq, yq and zip.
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
		git("update-ref", "refs/remotes/origin/release/preview", preview.commit);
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

	/**
	 * Runs a workflow step for the release, as a dispatch on main would.
	 * `env` overrides the runner's variables.
	 */
	function run(
		step: keyof typeof STEP_QUERIES,
		release: Release,
		env: Record<string, string> = {},
	) {
		const outputPath = path.join(dir, "github-output");
		const summaryPath = path.join(dir, "step-summary");
		fs.writeFileSync(outputPath, "");
		fs.writeFileSync(summaryPath, "");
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
				GITHUB_STEP_SUMMARY: summaryPath,
				GITHUB_SERVER_URL: "https://github.com",
				GITHUB_REPOSITORY: "coder/vscode-coder",
				RUNNER_TEMP: path.join(dir, "runner-temp"),
				...env,
			},
		});
		return {
			status: result.status,
			log: result.stdout + result.stderr,
			outputs: fs.readFileSync(outputPath, "utf8").trim(),
			summary: fs.readFileSync(summaryPath, "utf8"),
		};
	}

	it("runs one release at a time", () => {
		expect(readWorkflow(".concurrency.group")).toBe("${{ github.workflow }}");
		expect(readWorkflow(".concurrency.queue")).toBe("max");
	});

	describe("request", () => {
		it("links the commit to approve and its channel in the summary", () => {
			expect(run("request", preview)).toMatchObject({
				status: 0,
				summary: expect.stringContaining(
					`/commit/${preview.commit}) as v1.0.3 (prerelease=true)`,
				),
			});
		});

		it("rejects a run that is not on main", () => {
			expect(
				run("request", stable, { GITHUB_REF: "refs/heads/other" }),
			).toMatchObject({
				status: 1,
				log: expect.stringMatching(/only runs on main/),
			});
		});

		it("rejects a version with leading zeros", () => {
			expect(run("request", { ...stable, version: "v1.00.2" })).toMatchObject({
				status: 1,
				log: expect.stringMatching(/must look like v1\.2\.3/),
			});
		});

		it("rejects a SHA that is not a commit", () => {
			const tree = git("rev-parse", `${stable.commit}^{tree}`);
			expect(run("request", { ...stable, commit: tree })).toMatchObject({
				status: 1,
				log: expect.stringMatching(/is not a commit/),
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
		it("creates the tag only when the check asks for one", () => {
			const conditions = readWorkflow(
				'.jobs.approve.steps[] | select(.name == "Generate release App token" or .name == "Create the tag") | .if',
			);
			expect(conditions.split("\n")).toEqual([
				"steps.check.outputs.message != ''",
				"steps.check.outputs.message != ''",
			]);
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

		it("rejects a stable release off main", () => {
			expect(run("tag", { ...preview, prerelease: false })).toMatchObject({
				status: 1,
				log: expect.stringMatching(/not on main/),
			});
		});

		it("allows a pre-release from main", () => {
			expect(run("tag", { ...stable, prerelease: true })).toMatchObject({
				status: 0,
			});
		});

		interface NonReleaseBranch {
			kind: string;
			branch: string;
		}

		// Rulesets protect release/*, whose * does not match /.
		it.each<NonReleaseBranch>([
			{ kind: "another branch", branch: "feature" },
			{ kind: "a nested release branch", branch: "release/preview/nested" },
		])("rejects a pre-release only on $kind", ({ branch }) => {
			git("update-ref", "-d", "refs/remotes/origin/release/preview");
			git("update-ref", `refs/remotes/origin/${branch}`, preview.commit);
			expect(run("tag", preview)).toMatchObject({
				status: 1,
				log: expect.stringMatching(/not on main or a release\/\* branch/),
			});
		});

		it("rejects a stable release older than the latest release on main", () => {
			tag(stable);
			expect(
				run("tag", { ...older, version: "v1.0.4", prerelease: false }),
			).toMatchObject({
				status: 1,
				log: expect.stringMatching(/older than v1\.0\.2/),
			});
		});

		it("allows a stable release after a pre-release from a branch", () => {
			tag(preview);
			expect(run("tag", { ...stable, version: "v1.0.4" })).toMatchObject({
				status: 0,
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
	});

	describe("verify", () => {
		beforeEach(() => {
			fs.writeFileSync(
				path.join(dir, "package.json"),
				JSON.stringify({ publisher: "coder", name: "coder-remote" }),
			);
			// pnpm locks itself in a document before the dependencies.
			fs.writeFileSync(
				path.join(dir, "pnpm-lock.yaml"),
				`---
lockfileVersion: '9.0'
---
importers:
  .:
    devDependencies:
      '@vscode/vsce':
        specifier: ^${LOCKED_VERSIONS.vsce}
        version: ${LOCKED_VERSIONS.vsce}(supports-color@8.1.1)
      ovsx:
        specifier: ^${LOCKED_VERSIONS.ovsx}
        version: ${LOCKED_VERSIONS.ovsx}(supports-color@8.1.1)
`,
			);
		});

		/** An extension.vsixmanifest like vsce writes, with `PreRelease` if given. */
		function vsixManifest(identity: string, preRelease?: string): string {
			const property = preRelease
				? `<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="${preRelease}" />`
				: "";
			return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
	<Metadata>
		<Identity Language="en-US" Id="coder-remote" Publisher="coder" ${identity} />
		<Properties>
			<Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.95.0" />
			${property}
		</Properties>
	</Metadata>
</PackageManifest>`;
		}

		/** Packs the VSIX vsce would build for the release, with `files` replaced. */
		function packVsix(release: Release, files: Record<string, string> = {}) {
			const version = release.version.slice(1);
			const entries = {
				"extension/package.json": JSON.stringify({
					publisher: "coder",
					name: "coder-remote",
					version,
				}),
				"extension.vsixmanifest": vsixManifest(
					`Version="${version}"`,
					release.prerelease ? "true" : undefined,
				),
				...files,
			};
			const source = path.join(dir, "vsix-source");
			for (const [name, content] of Object.entries(entries)) {
				fs.mkdirSync(path.join(source, path.dirname(name)), {
					recursive: true,
				});
				fs.writeFileSync(path.join(source, name), content);
			}
			const vsix = path.join(
				dir,
				"runner-temp",
				"vsix",
				`coder-remote-${version}.vsix`,
			);
			fs.mkdirSync(path.dirname(vsix), { recursive: true });
			execFileSync("zip", ["-q", vsix, ...Object.keys(entries)], {
				cwd: source,
			});
		}

		it("passes main's tool versions on for a matching VSIX", () => {
			packVsix(stable);
			expect(run("verify", stable)).toMatchObject({
				status: 0,
				outputs: [
					"vsix=coder-remote-1.0.2.vsix",
					`vsce-version=${LOCKED_VERSIONS.vsce}`,
					`ovsx-version=${LOCKED_VERSIONS.ovsx}`,
				].join("\n"),
			});
		});

		it("passes a pre-release VSIX", () => {
			packVsix(preview);
			expect(run("verify", preview)).toMatchObject({ status: 0 });
		});

		interface AlteredVsix {
			change: string;
			file: string;
			content: string;
		}

		it.each<AlteredVsix>([
			{
				change: "package.json version",
				file: "extension/package.json",
				content:
					'{"publisher":"coder","name":"coder-remote","version":"9.9.9"}',
			},
			{
				change: "vsixmanifest version",
				file: "extension.vsixmanifest",
				content: vsixManifest('Version="9.9.9"'),
			},
			{
				change: "target platform",
				file: "extension.vsixmanifest",
				content: vsixManifest('Version="1.0.2" TargetPlatform="linux-x64"'),
			},
			{
				change: "pre-release channel",
				file: "extension.vsixmanifest",
				content: vsixManifest('Version="1.0.2"', "true"),
			},
			{
				change: "duplicate manifest",
				file: "Extension.vsixmanifest",
				content: "<PackageManifest/>",
			},
		])("rejects a VSIX with a $change", ({ file, content }) => {
			packVsix(stable, { [file]: content });
			expect(run("verify", stable)).toMatchObject({
				status: 1,
				log: expect.stringMatching(/::error::.*coder-remote-1\.0\.2\.vsix/),
			});
		});

		it.each([undefined, "false"])(
			"rejects a pre-release VSIX with PreRelease %s",
			(preRelease) => {
				packVsix(preview, {
					"extension.vsixmanifest": vsixManifest('Version="1.0.3"', preRelease),
				});
				expect(run("verify", preview)).toMatchObject({
					status: 1,
					log: expect.stringMatching(/vsixmanifest .* declares/),
				});
			},
		);
	});
});
