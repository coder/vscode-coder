import { describe, expect, it } from "vitest";

import { labelFormatterAuthority } from "@/remote/labelFormatter";

describe("labelFormatterAuthority", () => {
	interface AuthorityCase {
		name: string;
		authority: string;
		expected: string;
	}
	it.each<AuthorityCase>([
		{
			name: "brackets an IPv6 SSH host inside braces",
			authority: "ssh-remote+coder-vscode.https_[::1]_8080--foo--bar",
			expected: "{ssh-remote+coder-vscode.https_[[]::1[]]_8080--foo--bar}",
		},
		{
			name: "keeps a nested dev container authority",
			authority:
				"dev-container+7b7d@ssh-remote+coder-vscode.dev.coder.com--foo--bar",
			expected:
				"dev-container+7b7d@ssh-remote+coder-vscode.dev.coder.com--foo--bar",
		},
	])("$name", ({ authority, expected }) => {
		expect(labelFormatterAuthority(authority)).toBe(expected);
	});
});
