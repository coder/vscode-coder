import * as vscode from "vscode";

import {
	isRemoteAuthorityCompatible,
	sshHostOf,
	toLegacyAuthority,
	toRemoteAuthority,
} from "../remote/authority";

import type { WorkspaceAgent } from "coder/site/src/api/typesGenerated";

import type { Logger } from "../logging/logger";

import type { WorkspaceSelection } from "./workspacePicker";

/** One entry from the private `_workbench.getRecentlyOpened` command. */
interface RecentlyOpened {
	folderUri?: vscode.Uri;
	workspace?: { configPath?: vscode.Uri };
}

export interface FolderOptions {
	folderPath?: string;
	openRecent?: boolean;
	/** When false, an absent folderPath opens a bare remote window instead of
	 *  falling back to the agent's expanded_directory. Defaults to true. */
	useDefaultDirectory?: boolean;
}

type FolderChoice =
	| { readonly status: "chosen"; readonly folderPath: string | undefined }
	| { readonly status: "cancelled" };

/** Recently opened folders, and every entry including workspace files. */
export async function recentlyOpened(logger: Logger): Promise<{
	folders: vscode.Uri[];
	entries: vscode.Uri[];
}> {
	let recents: RecentlyOpened[] = [];
	try {
		// Private command; without it there is just no history to reuse.
		const output: { workspaces?: RecentlyOpened[] } =
			await vscode.commands.executeCommand("_workbench.getRecentlyOpened");
		recents = output?.workspaces ?? [];
	} catch (error) {
		logger.warn("Failed to read recently opened folders", error);
	}
	return {
		folders: recents.flatMap((recent) => recent.folderUri ?? []),
		entries: recents.flatMap(
			(recent) => recent.folderUri ?? recent.workspace?.configPath ?? [],
		),
	};
}

/**
 * The host this workspace was last opened on, or this editor's own. Only the
 * host carries over, never a recent entry's authority itself: that can name
 * another devcontainer of the same workspace.
 */
export function reusableAuthority(
	recents: readonly vscode.Uri[],
	target: string,
): string {
	const legacyAuthority = toLegacyAuthority(target);
	const legacyHost = sshHostOf(legacyAuthority);
	const currentHost = sshHostOf(target);
	const lastUsed = recents
		.map((uri) => sshHostOf(uri.authority))
		.find((host) => host === currentHost || host === legacyHost);
	return lastUsed === legacyHost ? legacyAuthority : target;
}

/**
 * The folder to open on the agent: `folderPath`, else the template's default
 * directory, else a recently opened folder on this workspace.
 */
export async function chooseFolder(
	remoteAuthority: string,
	agent: WorkspaceAgent,
	{ folderPath, openRecent = false, useDefaultDirectory = true }: FolderOptions,
	folders: readonly vscode.Uri[],
): Promise<FolderChoice> {
	const preferred =
		folderPath || (useDefaultDirectory ? agent.expanded_directory : undefined);
	if (preferred && !openRecent) {
		return { status: "chosen", folderPath: preferred };
	}

	// The same path can appear once per host.
	const paths = [
		...new Set(
			folders
				.filter((uri) =>
					isRemoteAuthorityCompatible(uri.authority, remoteAuthority),
				)
				.map((uri) => uri.path),
		),
	];
	if (openRecent || paths.length < 2) {
		return { status: "chosen", folderPath: paths[0] ?? preferred };
	}
	const picked = await vscode.window.showQuickPick(paths, {
		title: "Select a recently opened folder",
	});
	return picked
		? { status: "chosen", folderPath: picked }
		: { status: "cancelled" };
}

export function workspaceAuthority(
	baseUrl: string,
	{ workspace, agent }: WorkspaceSelection,
): string {
	return toRemoteAuthority(baseUrl, {
		owner: workspace.owner_name,
		workspace: workspace.name,
		agent: agent.name,
	});
}

export function remoteFolderUri(authority: string, path: string): vscode.Uri {
	return vscode.Uri.from({ scheme: "vscode-remote", authority, path });
}
