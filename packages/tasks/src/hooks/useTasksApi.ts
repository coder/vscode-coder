import { TasksApi, buildApiHook, type ApiHook } from "@repo/shared";
import { useIpc } from "@repo/webview-shared/react";

export function useTasksApi(): ApiHook<typeof TasksApi> {
	return buildApiHook(TasksApi, useIpc());
}
