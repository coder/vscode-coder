import { encodePathSegment } from "coder/site/src/api/api";

import type {
	CreateTaskRequest,
	PauseTaskResponse,
	ResumeTaskResponse,
	Task,
	TaskLogsResponse,
	TaskSendRequest,
	TasksListResponse,
} from "coder/tasks-site/src/api/typesGenerated";

import type { CoderApi } from "./coderApi";

function taskPath(user: string, id: string): string {
	return `/api/v2/tasks/${encodePathSegment(user)}/${encodePathSegment(id)}`;
}

/** The Tasks API, which the Coder client dropped but servers before 2.38 have. */
export class TasksClient {
	constructor(private readonly client: Pick<CoderApi, "getAxiosInstance">) {}

	async getTasks(owner: string): Promise<readonly Task[]> {
		const { data } = await this.axios.get<TasksListResponse>("/api/v2/tasks", {
			params: { q: `owner:${owner}` },
		});
		return data.tasks;
	}

	async getTask(user: string, id: string): Promise<Task> {
		const { data } = await this.axios.get<Task>(taskPath(user, id));
		return data;
	}

	async getTaskLogs(user: string, id: string): Promise<TaskLogsResponse> {
		const { data } = await this.axios.get<TaskLogsResponse>(
			`${taskPath(user, id)}/logs`,
		);
		return data;
	}

	async createTask(user: string, request: CreateTaskRequest): Promise<Task> {
		const { data } = await this.axios.post<Task>(
			`/api/v2/tasks/${encodePathSegment(user)}`,
			request,
		);
		return data;
	}

	async deleteTask(user: string, id: string): Promise<void> {
		await this.axios.delete(taskPath(user, id));
	}

	async pauseTask(user: string, id: string): Promise<PauseTaskResponse> {
		const { data } = await this.axios.post<PauseTaskResponse>(
			`${taskPath(user, id)}/pause`,
		);
		return data;
	}

	async resumeTask(user: string, id: string): Promise<ResumeTaskResponse> {
		const { data } = await this.axios.post<ResumeTaskResponse>(
			`${taskPath(user, id)}/resume`,
		);
		return data;
	}

	async sendTaskInput(user: string, id: string, input: string): Promise<void> {
		await this.axios.post(`${taskPath(user, id)}/send`, {
			input,
		} satisfies TaskSendRequest);
	}

	private get axios() {
		return this.client.getAxiosInstance();
	}
}
