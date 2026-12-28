import axios, { type AxiosAdapter } from "axios";
import { describe, expect, it, vi } from "vitest";

import { TasksClient } from "@/api/tasksClient";

function setup(data?: unknown) {
	const adapter = vi.fn<AxiosAdapter>((config) =>
		Promise.resolve({
			data,
			status: 200,
			statusText: "OK",
			headers: {},
			config,
		}),
	);
	const instance = axios.create({ adapter });
	return {
		tasks: new TasksClient({ getAxiosInstance: () => instance }),
		adapter,
	};
}

describe("TasksClient", () => {
	interface RequestCase {
		name: string;
		call: (tasks: TasksClient) => Promise<unknown>;
		method: string;
		url: string;
		body?: unknown;
	}

	it.each<RequestCase>([
		{
			name: "getTask",
			call: (tasks) => tasks.getTask("me", "a/b"),
			method: "get",
			url: "/api/v2/tasks/me/a%2Fb",
		},
		{
			name: "getTaskLogs",
			call: (tasks) => tasks.getTaskLogs("me", "task-1"),
			method: "get",
			url: "/api/v2/tasks/me/task-1/logs",
		},
		{
			name: "createTask",
			call: (tasks) =>
				tasks.createTask("me", { template_version_id: "v1", input: "hi" }),
			method: "post",
			url: "/api/v2/tasks/me",
			body: { template_version_id: "v1", input: "hi" },
		},
		{
			name: "deleteTask",
			call: (tasks) => tasks.deleteTask("me", "task-1"),
			method: "delete",
			url: "/api/v2/tasks/me/task-1",
		},
		{
			name: "pauseTask",
			call: (tasks) => tasks.pauseTask("me", "task-1"),
			method: "post",
			url: "/api/v2/tasks/me/task-1/pause",
		},
		{
			name: "resumeTask",
			call: (tasks) => tasks.resumeTask("me", "task-1"),
			method: "post",
			url: "/api/v2/tasks/me/task-1/resume",
		},
		{
			name: "sendTaskInput",
			call: (tasks) => tasks.sendTaskInput("me", "task-1", "hi"),
			method: "post",
			url: "/api/v2/tasks/me/task-1/send",
			body: { input: "hi" },
		},
	])("$name sends $method $url", async ({ call, method, url, body }) => {
		const { tasks, adapter } = setup();
		await call(tasks);
		expect(adapter).toHaveBeenCalledOnce();
		const [config] = adapter.mock.calls[0];
		expect(config).toMatchObject({ method, url });
		expect(config.data).toEqual(body && JSON.stringify(body));
	});

	it("lists an owner's tasks", async () => {
		const { tasks, adapter } = setup({ tasks: [{ id: "task-1" }], count: 1 });
		await expect(tasks.getTasks("me")).resolves.toEqual([{ id: "task-1" }]);
		expect(adapter.mock.calls[0][0]).toMatchObject({
			method: "get",
			url: "/api/v2/tasks",
			params: { q: "owner:me" },
		});
	});
});
