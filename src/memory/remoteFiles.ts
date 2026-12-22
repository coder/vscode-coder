// A port of coder/clistat's memory reading (`coder stat mem`) at
// https://github.com/coder/clistat/tree/3a2651d6a78ed5b70332fb50bc99d1e553a28e15
// with these differences, which clistat is planned to adopt:
// - Used leaves out all page cache and reclaimable slab, not only
//   `inactive_file`, and comes from one `memory.stat` read.
// - The container is the level with the highest share used, not the least room
//   in bytes, and `memory.high` counts as a limit.
// - It reads PSI.
// - Cgroups are found through `/proc/self/mountinfo`, and cgroup v1 is read at
//   every level like v2, instead of at fixed paths.

import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";

import { vscodeProposed } from "../vscode/proposed";

import {
	usedShare,
	type MemorySample,
	type MemoryUsage,
	type MemoryUsageSource,
} from "./usage";

const PROC_SELF_CGROUP = "/proc/self/cgroup";
const PROC_SELF_MOUNTINFO = "/proc/self/mountinfo";
const MEMINFO = "/proc/meminfo";
const HOST_PRESSURE = "/proc/pressure/memory";
const PROC_FILES = [
	PROC_SELF_CGROUP,
	PROC_SELF_MOUNTINFO,
	MEMINFO,
	HOST_PRESSURE,
] as const;
const CGROUP_V2_FILES = [
	"memory.max",
	"memory.high",
	"memory.current",
	"memory.stat",
	"memory.pressure",
] as const;
const CGROUP_V1_FILES = [
	"memory.limit_in_bytes",
	"memory.usage_in_bytes",
	"memory.stat",
] as const;

/**
 * The `memory.stat` keys that make up `memory.current`. Summing them avoids
 * mixing in the exact `memory.current`, which jumps by gigabytes during fast
 * I/O while `memory.stat` lags. `hugetlb` shows up only when cgroup2 is
 * mounted with `memory_hugetlb_accounting`, which charges it to the limit.
 */
const CGROUP_V2_CHARGED = ["anon", "file", "kernel", "sock", "hugetlb"];
/**
 * `memory.stat` keys the kernel reclaims before an OOM kill: the file LRU
 * lists and reclaimable slab. tmpfs and shared memory sit on the anon lists,
 * so they stay counted.
 */
const CGROUP_V2_RECLAIMABLE = [
	"active_file",
	"inactive_file",
	"slab_reclaimable",
];
const CGROUP_V1_RECLAIMABLE = ["total_active_file", "total_inactive_file"];
// Docker writes 2^63 - 1 rounded to a page for "no limit"; anything this
// large cannot be a real limit, and Number cannot represent it exactly.
const CGROUP_V1_UNLIMITED = 2 ** 62;

/** File contents by path; undefined when a file is missing or unreadable. */
type Files = ReadonlyMap<string, string | undefined>;

/** The process's memory cgroup directories, each from its own up to the mount. */
interface Cgroups {
	readonly v2: readonly string[];
	readonly v1: readonly string[];
}

/** What one cgroup level says; a field is undefined when unset or unreadable. */
type Level = Partial<MemoryUsage>;

/**
 * Memory read from the cgroup and `/proc` files of the machine the window is
 * connected to. A poll reads every file it may need in one parallel batch,
 * which is one round trip to the remote, then parses them.
 */
export function createRemoteFileUsage(): MemoryUsageSource {
	let cgroups: Cgroups = { v2: [], v1: [] };
	return async () => {
		let files = await readFiles(cgroups);
		// The batch read the cgroup files of the last poll's cgroups. When the
		// server is in others (first poll, or it moved), read them again.
		const current = findCgroups(files);
		if (!isDeepStrictEqual(current, cgroups)) {
			cgroups = current;
			files = await readFiles(cgroups);
		}
		return parseSample(files, cgroups);
	};
}

async function readFiles({ v2, v1 }: Cgroups): Promise<Files> {
	const paths = [
		...PROC_FILES,
		...v2.flatMap((dir) => CGROUP_V2_FILES.map((f) => `${dir}/${f}`)),
		...v1.flatMap((dir) => CGROUP_V1_FILES.map((f) => `${dir}/${f}`)),
	];
	return new Map(
		await Promise.all(
			paths.map(async (path) => [path, await readRemoteFile(path)] as const),
		),
	);
}

/**
 * Reads through the VS Code server's file system. Uses the window's own
 * authority, which for a dev container is the container, not the workspace
 * host.
 */
async function readRemoteFile(path: string): Promise<string | undefined> {
	const authority = vscodeProposed.env.remoteAuthority;
	if (!authority) {
		return undefined;
	}
	const uri = vscode.Uri.from({ scheme: "vscode-remote", authority, path });
	try {
		return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
	} catch {
		return undefined;
	}
}

function parseSample(files: Files, cgroups: Cgroups): MemorySample | undefined {
	const meminfo = parseKeyValues(files.get(MEMINFO));
	const totalKb = meminfo?.get("MemTotal");
	const availableKb = meminfo?.get("MemAvailable");
	if (!totalKb || availableKb === undefined) {
		return undefined;
	}
	return {
		host: {
			usedBytes: Math.max(totalKb - availableKb, 0) * 1024,
			totalBytes: totalKb * 1024,
			pressure: parsePressure(files.get(HOST_PRESSURE)),
		},
		// Only one cgroup version has the memory controller.
		container:
			fullestLevel(cgroups.v2.map((dir) => cgroupV2Level(files, dir))) ??
			fullestLevel(cgroupV1Levels(files, cgroups.v1)),
	};
}

/**
 * Every limit from the process up to the root applies; the one with the
 * highest share used crosses a percent threshold first. Ties go to the
 * nearest level. Usage at the limit owner counts sibling cgroups under it;
 * without it, the nearest readable usage counts. Pressure is the highest on
 * the way up to that level, since a parent's PSI averages a stalled child
 * with its other busy CPUs.
 */
function fullestLevel(levels: readonly Level[]): MemoryUsage | undefined {
	const nearestUsed = levels.find((l) => l.usedBytes !== undefined)?.usedBytes;
	let pressure: number | undefined;
	let fullest: MemoryUsage | undefined;
	for (const level of levels) {
		if (level.pressure !== undefined) {
			pressure = Math.max(pressure ?? 0, level.pressure);
		}
		const { totalBytes, usedBytes = nearestUsed, throttles } = level;
		if (!totalBytes || usedBytes === undefined) {
			continue;
		}
		const usage = { usedBytes, totalBytes, pressure, throttles };
		if (!fullest || usedShare(usage) > usedShare(fullest)) {
			fullest = usage;
		}
	}
	return fullest;
}

function cgroupV2Level(files: Files, dir: string): Level {
	// `max`, meaning no limit, does not parse as a number.
	const max = parseNumber(files.get(`${dir}/memory.max`));
	const high = parseNumber(files.get(`${dir}/memory.high`));
	const throttles = high !== undefined && (max === undefined || high < max);
	const stat = parseKeyValues(files.get(`${dir}/memory.stat`));
	// The `kernel` key needs Linux 5.18.
	const charged = stat?.has("kernel")
		? sumKeys(stat, CGROUP_V2_CHARGED)
		: parseNumber(files.get(`${dir}/memory.current`));
	return {
		totalBytes: throttles ? high : max,
		usedBytes: withoutReclaimable(charged, stat, CGROUP_V2_RECLAIMABLE),
		pressure: parsePressure(files.get(`${dir}/memory.pressure`)),
		throttles: throttles || undefined,
	};
}

/** cgroup v1 has no PSI of its own, so its levels have no pressure. */
function cgroupV1Levels(files: Files, dirs: readonly string[]): Level[] {
	const stats = dirs.map((dir) =>
		parseKeyValues(files.get(`${dir}/memory.stat`)),
	);
	const levels = dirs.map((dir, i) => ({
		totalBytes: cgroupV1Limit(
			parseNumber(files.get(`${dir}/memory.limit_in_bytes`)),
		),
		usedBytes: withoutReclaimable(
			parseNumber(files.get(`${dir}/memory.usage_in_bytes`)),
			stats[i],
			CGROUP_V1_RECLAIMABLE,
		),
	}));
	// The lowest limit up to the root, so it also shows one above the mount,
	// which a container cannot see. Last, so a visible owner wins the tie.
	const hierarchical = stats[0]?.get("hierarchical_memory_limit");
	return [...levels, { totalBytes: cgroupV1Limit(hierarchical) }];
}

function cgroupV1Limit(bytes: number | undefined): number | undefined {
	return bytes !== undefined && bytes < CGROUP_V1_UNLIMITED ? bytes : undefined;
}

type KeyValues = ReadonlyMap<string, number>;

function withoutReclaimable(
	charged: number | undefined,
	stat: KeyValues | undefined,
	reclaimable: readonly string[],
): number | undefined {
	return charged === undefined || !stat
		? undefined
		: Math.max(charged - sumKeys(stat, reclaimable), 0);
}

/** A missing key counts as 0. */
function sumKeys(stat: KeyValues, keys: readonly string[]): number {
	return keys.reduce((sum, key) => sum + (stat.get(key) ?? 0), 0);
}

/**
 * Maps the process's cgroups (`/proc/self/cgroup`) to directories through
 * the cgroup mounts (`/proc/self/mountinfo`). Lines of the former are
 * `id:controllers:path`; v2 has id 0 and no controllers.
 */
function findCgroups(files: Files): Cgroups {
	const cgroup = files.get(PROC_SELF_CGROUP) ?? "";
	const mountinfo = files.get(PROC_SELF_MOUNTINFO) ?? "";
	const v2Path = /^0::(.*)$/m.exec(cgroup)?.[1];
	const v1Path = /^\d+:(?:[^:\n]*,)?memory(?:,[^:\n]*)?:(.*)$/m.exec(
		cgroup,
	)?.[1];
	return {
		v2: cgroupDirs(findMount(mountinfo, "cgroup2"), v2Path),
		v1: cgroupDirs(findMount(mountinfo, "cgroup", "memory"), v1Path),
	};
}

interface Mount {
	readonly root: string;
	readonly point: string;
}

/** The first mount of `type`, with `option` among its super options. */
function findMount(
	mountinfo: string,
	type: string,
	option?: string,
): Mount | undefined {
	// `id parent dev root point options... - type source superOptions`
	for (const line of mountinfo.split("\n")) {
		const [mount = "", fs = ""] = line.split(" - ");
		const [, , , root, point] = mount.split(" ").map(unescapeMountField);
		const [fsType, , superOptions = ""] = fs.split(" ");
		const hasOption = !option || superOptions.split(",").includes(option);
		if (fsType === type && hasOption && root && point) {
			return { root, point };
		}
	}
	return undefined;
}

/**
 * mountinfo writes a backslash as `\134`, which `/proc/self/cgroup` does not.
 * systemd puts backslashes in cgroup names, as in `my\x2dapp.slice`.
 */
function unescapeMountField(field: string): string {
	return field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
		String.fromCharCode(parseInt(octal, 8)),
	);
}

/**
 * The cgroup's directory and its parents up to the mount point, nearest
 * first. A mount whose root is `/docker/abc` shows `/docker/abc/x` at
 * `<mount point>/x`. Empty when the mount does not contain the cgroup.
 */
function cgroupDirs(
	mount: Mount | undefined,
	path: string | undefined,
): string[] {
	if (!mount || path === undefined) {
		return [];
	}
	const root = mount.root === "/" ? "" : mount.root;
	if (path !== root && !path.startsWith(`${root}/`)) {
		return [];
	}
	const dirs = [mount.point];
	for (const name of path.slice(root.length).split("/").filter(Boolean)) {
		dirs.unshift(`${dirs[0]}/${name}`);
	}
	return dirs;
}

function parseNumber(text: string | undefined): number | undefined {
	const trimmed = text?.trim();
	const value = Number(trimmed);
	return trimmed && Number.isFinite(value) ? value : undefined;
}

/** `key value` lines, as in `memory.stat`, or `key: value kB`, as in meminfo. */
function parseKeyValues(text: string | undefined): KeyValues | undefined {
	if (text === undefined) {
		return undefined;
	}
	const lines = text.matchAll(/^(\w+):? +(\d+)/gm);
	return new Map(Array.from(lines, ([, key, value]) => [key, Number(value)]));
}

/** The `some avg10` percentage of a PSI file. */
function parsePressure(text: string | undefined): number | undefined {
	return parseNumber(/^some\b.*\bavg10=([\d.]+)/m.exec(text ?? "")?.[1]);
}
