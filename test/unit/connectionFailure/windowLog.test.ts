import { describe, expect, it } from "vitest";

import {
	parseWindowLogLine,
	type WindowLogEvent,
} from "@/connectionFailure/windowLog";

import {
	CURSOR_EXTENSION_HOST_NOT_RESTARTED,
	CURSOR_EXTENSION_HOST_RESTARTED,
	CURSOR_INITIAL_CONNECTION_FAILED,
	CURSOR_MANAGEMENT_GAVE_UP,
	EXTENSION_HOST_GAVE_UP,
	EXTENSION_HOST_RESTARTED,
	INITIAL_CONNECTION_FAILED,
	MANAGEMENT_GAVE_UP,
	MANAGEMENT_NO_GRACE_TIME,
	MANAGEMENT_RECONNECTING,
} from "./windowLogLines";

describe("parseWindowLogLine", () => {
	interface WindowLogExcerpt {
		name: string;
		log: string;
		events: WindowLogEvent[];
	}
	it.each<WindowLogExcerpt>([
		{
			name: "a failed initial connection (VS Code)",
			log: INITIAL_CONNECTION_FAILED,
			events: ["initial_connection_failed"],
		},
		{
			name: "a failed initial connection (Cursor)",
			log: CURSOR_INITIAL_CONNECTION_FAILED,
			events: ["initial_connection_failed"],
		},
		{
			name: "a reconnect that gave up (VS Code)",
			log: MANAGEMENT_RECONNECTING + MANAGEMENT_GAVE_UP,
			events: ["management_connection_lost"],
		},
		{
			name: "a reconnect that gave up (Cursor)",
			log: CURSOR_MANAGEMENT_GAVE_UP,
			events: ["management_connection_lost"],
		},
		{
			name: "a zero grace time",
			log: MANAGEMENT_NO_GRACE_TIME,
			events: ["management_connection_lost"],
		},
		{
			name: "an extension host reconnect that gave up",
			log: EXTENSION_HOST_GAVE_UP,
			events: ["extension_host_connection_lost"],
		},
		{
			name: "an extension host restart (VS Code)",
			log: EXTENSION_HOST_RESTARTED,
			events: ["extension_host_restarted"],
		},
		{
			name: "an extension host restart (Cursor)",
			log: CURSOR_EXTENSION_HOST_RESTARTED,
			events: ["extension_host_restarted"],
		},
		{
			name: "a refused extension host restart (Cursor)",
			log: CURSOR_EXTENSION_HOST_NOT_RESTARTED,
			events: [],
		},
		{
			name: "a reconnect in progress",
			log: MANAGEMENT_RECONNECTING,
			events: [],
		},
	])("finds the events in $name", ({ log, events }) => {
		const found = log.split("\n").map(parseWindowLogLine);
		expect(found.filter((event) => event !== undefined)).toEqual(events);
	});
});
