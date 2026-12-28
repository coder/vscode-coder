import * as jsonc from "jsonc-parser";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CONFIG_PATH = path.join(REPO_ROOT, ".oxlintrc.jsonc");

interface Override {
	files: string[];
	jsPlugins?: Array<string | { name: string; specifier: string }>;
	rules?: Record<string, unknown>;
}

const { overrides = [] } = jsonc.parse(
	fs.readFileSync(CONFIG_PATH, "utf8"),
) as {
	overrides?: Override[];
};

const specifier = (plugin: string | { name: string; specifier: string }) =>
	typeof plugin === "string" ? plugin : plugin.specifier;

describe("oxlint config", () => {
	it("has no extglob alternatives in override patterns", () => {
		// oxlint's glob matcher silently drops patterns with `@(a|b)`
		// (oxc-project/oxc#21525); they never match anything.
		const offenders = overrides.flatMap((override, index) =>
			override.files
				.filter((pattern) => /@\([^)]*\|/.test(pattern))
				.map((pattern) => `overrides[${index}] ${pattern}`),
		);
		expect(offenders).toEqual([]);
	});

	it("bans React.FC and requires explicit return types in packages", () => {
		// The React component typing convention (packages/AGENTS.md) is only
		// enforced by these two rules; dropping either, narrowing its scope,
		// or weakening its options silently reopens drift.
		const restricted = overrides.flatMap((override) => {
			const rule = override.rules?.["typescript/no-restricted-types"];
			return Array.isArray(rule) && rule[0] === "error" ? [override] : [];
		});
		expect(restricted).toHaveLength(1);
		expect(restricted[0]?.files).toEqual([
			"**/*.ts",
			"**/*.tsx",
			"**/*.mts",
			"**/*.cts",
		]);
		const types = (
			restricted[0]?.rules?.["typescript/no-restricted-types"] as
				| [unknown, { types?: Record<string, unknown> }]
				| undefined
		)?.[1]?.types;
		for (const banned of ["React.FC", "FC", "React.FunctionComponent"]) {
			expect(types?.[banned]).toBeTruthy();
		}

		const boundary = overrides.flatMap((override) => {
			const rule =
				override.rules?.["typescript/explicit-module-boundary-types"];
			return Array.isArray(rule) && rule[0] === "error" ? [override] : [];
		});
		expect(boundary).toHaveLength(1);
		expect(boundary[0]?.files).toEqual(["packages/**/*.{ts,tsx}"]);
		const options = (
			boundary[0]?.rules?.["typescript/explicit-module-boundary-types"] as
				| [unknown, { allowOverloadFunctions?: boolean }]
				| undefined
		)?.[1];
		expect(options?.allowOverloadFunctions).toBe(true);
	});

	it("applies the storybook override to story files", () => {
		// Storybook rules only fire where the override applies, and its generated
		// `**/*.stories.@(ts|tsx)` pattern silently matched nothing.
		const storybookIndexes = overrides.flatMap((override, index) =>
			(override.jsPlugins ?? []).some((p) =>
				specifier(p).includes("eslint-plugin-storybook"),
			)
				? [index]
				: [],
		);
		expect(storybookIndexes.length).toBeGreaterThan(0);

		const story = "packages/tasks/src/components/CreateTaskSection.stories.tsx";
		// Not process.execPath: tests run in Electron, where oxlint refuses to
		// load JS plugins.
		const output = execFileSync(
			"node",
			[
				path.join(REPO_ROOT, "node_modules/oxlint/bin/oxlint"),
				"--config",
				CONFIG_PATH,
				"--print-config",
				path.join(REPO_ROOT, story),
			],
			{ cwd: REPO_ROOT, encoding: "utf8" },
		);
		const applied = new Set(
			((jsonc.parse(output) as { overrides?: unknown[] }).overrides ?? []).map(
				(_, index) => index,
			),
		);
		expect(
			storybookIndexes.some((index) => applied.has(index)),
			`storybook override should apply to ${story}`,
		).toBe(true);
	});
});
