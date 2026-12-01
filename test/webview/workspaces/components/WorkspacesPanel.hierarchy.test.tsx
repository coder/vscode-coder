import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { agent, resource, workspace } from "@repo/mocks";
import App from "@repo/workspaces/App";

import { renderWithQuery } from "../../render";
import { pushState } from "../ipc";

it("bounds hierarchy work and preserves agent order across resources", async () => {
	const user = userEvent.setup();
	let parentReads = 0;
	const makeAgent = (id: string, parentId: string | null) => ({
		...agent({ id, name: id }),
		get parent_id() {
			parentReads++;
			return parentId;
		},
	});
	const children = Array.from({ length: 24 }, (_, i) =>
		makeAgent(`child-${i}`, "parent"),
	);
	const resources = [
		resource({ agents: [children[0], makeAgent("orphan", "absent")] }),
		resource({ agents: [makeAgent("parent", null), ...children.slice(1)] }),
	];
	const agentCount = children.length + 2;
	renderWithQuery(<App />);
	await pushState({
		capabilities: { authenticated: true, filters: ["mine"] },
		filter: "mine",
		workspaces: [workspace({ name: "mixed", latest_build: { resources } })],
		status: { kind: "ready" },
		metadata: {},
	});

	const collapsedReads = parentReads;
	await user.click(screen.getByRole("treeitem", { name: "mixed" }));
	const roots = screen
		.getAllByRole("treeitem")
		.filter((row) => row.getAttribute("aria-level") === "2");
	expect(roots).toHaveLength(2);
	expect(roots[0]).toHaveAccessibleName("orphan");
	expect(roots[1]).toHaveAccessibleName("parent");
	const childRows = screen.getAllByRole("treeitem", { name: /^child-/ });
	expect(childRows).toHaveLength(children.length);
	children.forEach((child, i) => {
		expect(childRows[i]).toHaveAccessibleName(child.name);
		expect(childRows[i]).toHaveAttribute("aria-level", "3");
	});

	// Allow several passes per agent, but not a scan of all siblings per row.
	expect(collapsedReads).toBeLessThan(agentCount * 8);
	expect(parentReads - collapsedReads).toBeLessThan(agentCount * 8);
});
