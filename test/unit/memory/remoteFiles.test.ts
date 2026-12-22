import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

import { createRemoteFileUsage } from "@/memory/remoteFiles";

import type { MemorySample } from "@/memory/usage";

const GiB = 1024 ** 3;
const AUTHORITY = "dev-container+abc@coder-vscode--alice--dev";
const V1_UNLIMITED = "9223372036854771712";
const V2_MOUNT = "30 1 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n";
const V1_MOUNT =
	"40 1 0:30 / /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory\n";
const HOST = { usedBytes: 4 * GiB, totalBytes: 16 * GiB };

type Contents = Record<string, string | number>;

const psi = (avg10: number) =>
	`some avg10=${avg10} avg60=3.00 avg300=1.00 total=1\nfull avg10=99.00\n`;

/** The `memory.*` files of the cgroup directory `dir`. */
const cgroup = (dir: string, files: Contents): Contents =>
	Object.fromEntries(
		Object.entries(files).map(([name, text]) => [
			`/sys/fs/cgroup${dir}/memory.${name}`,
			text,
		]),
	);

/** Serves `contents` to this window's remote, and counts the poll's batches. */
function serve(contents: Contents) {
	const files: Contents = {
		"/proc/self/mountinfo": V2_MOUNT + V1_MOUNT,
		"/proc/meminfo":
			"MemTotal:       16777216 kB\nMemFree:  1 kB\nMemAvailable:   12582912 kB\n",
		...contents,
	};
	const batches = { count: 0 };
	vi.mocked(vscode.workspace.fs.readFile).mockImplementation((uri) => {
		if (uri.path === "/proc/self/cgroup") {
			batches.count++;
		}
		const readable =
			uri.scheme === "vscode-remote" &&
			uri.authority === AUTHORITY &&
			uri.path in files;
		return readable
			? Promise.resolve(new TextEncoder().encode(String(files[uri.path])))
			: Promise.reject(new Error(`Cannot read ${uri.path}`));
	});
	return { files, batches };
}

describe("createRemoteFileUsage", () => {
	const env = vscode.env as { remoteAuthority?: string };

	beforeEach(() => {
		env.remoteAuthority = AUTHORITY;
	});

	afterEach(() => {
		delete env.remoteAuthority;
		vi.mocked(vscode.workspace.fs.readFile).mockReset();
	});

	it.each<{ name: string; files: Contents; expected?: MemorySample }>([
		{
			name: "v2 without a limit: host only, with its own PSI",
			files: {
				"/proc/self/cgroup": "0::/init\n",
				...cgroup("/init", { max: "max", high: "max", pressure: psi(50) }),
				"/proc/pressure/memory": psi(1),
			},
			expected: { host: { ...HOST, pressure: 1 } },
		},
		{
			name: "v2 used comes from memory.stat alone, and shared memory counts",
			files: {
				"/proc/self/cgroup": "0::/\n",
				...cgroup("", {
					max: 8 * GiB,
					high: 9 * GiB,
					current: 6 * GiB,
					// shmem is in file, but not on the file LRU lists.
					stat: `anon ${GiB}\nfile ${2 * GiB}\nkernel ${0.5 * GiB}\nsock ${0.25 * GiB}\nshmem ${0.5 * GiB}\nactive_file ${GiB}\ninactive_file ${0.5 * GiB}\nslab_reclaimable ${0.25 * GiB}`,
				}),
			},
			expected: {
				host: HOST,
				container: { usedBytes: 2 * GiB, totalBytes: 8 * GiB },
			},
		},
		{
			name: "v2 counts hugetlb when the kernel charges it",
			files: {
				"/proc/self/cgroup": "0::/\n",
				...cgroup("", {
					max: 8 * GiB,
					stat: `anon ${GiB}\nkernel 0\nhugetlb ${2 * GiB}`,
				}),
			},
			expected: {
				host: HOST,
				container: { usedBytes: 3 * GiB, totalBytes: 8 * GiB },
			},
		},
		{
			name: "v2 before Linux 5.18 (no kernel key) uses memory.current",
			files: {
				"/proc/self/cgroup": "0::/\n",
				...cgroup("", {
					max: 8 * GiB,
					current: 4 * GiB,
					stat: `anon 1\nactive_file ${GiB}\ninactive_file ${0.5 * GiB}\nslab_reclaimable ${0.5 * GiB}`,
				}),
			},
			expected: {
				host: HOST,
				container: { usedBytes: 2 * GiB, totalBytes: 8 * GiB },
			},
		},
		{
			name: "v2 used is never negative",
			files: {
				"/proc/self/cgroup": "0::/\n",
				...cgroup("", { max: GiB, stat: "kernel 0\nactive_file 1" }),
			},
			expected: { host: HOST, container: { usedBytes: 0, totalBytes: GiB } },
		},
		{
			name: "a parent at 90% wins over a child at 25% with less room in bytes",
			files: {
				"/proc/self/cgroup": "0::/app\n",
				...cgroup("/app", { max: GiB, stat: `anon ${0.25 * GiB}\nkernel 0` }),
				...cgroup("", { max: 10 * GiB, stat: `anon ${9 * GiB}\nkernel 0` }),
			},
			expected: {
				host: HOST,
				container: { usedBytes: 9 * GiB, totalBytes: 10 * GiB },
			},
		},
		{
			name: "levels with an equal share: the nearest wins",
			files: {
				"/proc/self/cgroup": "0::/app\n",
				...cgroup("/app", { max: 2 * GiB, stat: `anon ${GiB}\nkernel 0` }),
				...cgroup("", { max: 4 * GiB, stat: `anon ${2 * GiB}\nkernel 0` }),
			},
			expected: {
				host: HOST,
				container: { usedBytes: GiB, totalBytes: 2 * GiB },
			},
		},
		{
			name: "memory.high below memory.max is the limit, and throttles",
			files: {
				"/proc/self/cgroup": "0::/\n",
				...cgroup("", {
					max: 8 * GiB,
					high: 2 * GiB,
					stat: `anon ${GiB}\nkernel 0`,
				}),
			},
			expected: {
				host: HOST,
				container: { usedBytes: GiB, totalBytes: 2 * GiB, throttles: true },
			},
		},
		{
			// Measured on a Docker workspace: a stalled child read 80% while its
			// parent, with other busy CPUs, read 13.7%.
			name: "pressure is the highest PSI from the process up to the chosen level",
			files: {
				"/proc/self/cgroup": "0::/pod/app\n",
				...cgroup("/pod/app", { pressure: psi(79.76) }),
				...cgroup("/pod", {
					max: 8 * GiB,
					stat: `anon ${4 * GiB}\nkernel 0`,
					pressure: psi(13.66),
				}),
				...cgroup("", { pressure: psi(90) }),
			},
			expected: {
				host: HOST,
				container: { usedBytes: 4 * GiB, totalBytes: 8 * GiB, pressure: 79.76 },
			},
		},
		{
			name: "a limit without readable usage takes the nearest level's usage",
			files: {
				"/proc/self/cgroup": "0::/app\n",
				...cgroup("/app", { stat: `anon ${2 * GiB}\nkernel 0` }),
				...cgroup("", { max: 4 * GiB }),
			},
			expected: {
				host: HOST,
				container: { usedBytes: 2 * GiB, totalBytes: 4 * GiB },
			},
		},
		{
			// mountinfo escapes the backslash that systemd puts in the name.
			name: "a mount root other than / is removed from the cgroup path",
			files: {
				"/proc/self/cgroup": "0::/my\\x2dpods.slice/ctr\n",
				"/proc/self/mountinfo":
					"30 1 0:26 /my\\134x2dpods.slice /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n",
				...cgroup("/ctr", { max: 2 * GiB, stat: `anon ${GiB}\nkernel 0` }),
			},
			expected: {
				host: HOST,
				container: { usedBytes: GiB, totalBytes: 2 * GiB },
			},
		},
		{
			name: "v1 limit: the container has no PSI of its own",
			files: {
				"/proc/self/cgroup":
					"5:cpu,cpuacct:/docker/abc\n4:memory:/docker/abc\n",
				"/proc/self/mountinfo":
					"40 1 0:30 /docker/abc /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory\n",
				...cgroup("/memory", {
					limit_in_bytes: 8 * GiB,
					usage_in_bytes: 3 * GiB,
					stat: `active_file 1\ntotal_active_file ${0.5 * GiB}\ntotal_inactive_file ${0.5 * GiB}`,
				}),
				"/proc/pressure/memory": psi(25.5),
			},
			expected: {
				host: { ...HOST, pressure: 25.5 },
				container: { usedBytes: 2 * GiB, totalBytes: 8 * GiB },
			},
		},
		{
			name: "v1 without a limit: host only",
			files: {
				"/proc/self/cgroup": "4:memory:/\n",
				...cgroup("/memory", {
					limit_in_bytes: V1_UNLIMITED,
					usage_in_bytes: GiB,
					stat: `hierarchical_memory_limit ${V1_UNLIMITED}`,
				}),
			},
			expected: { host: HOST },
		},
		{
			name: "v1 limit on a readable parent: its usage counts sibling cgroups",
			files: {
				"/proc/self/cgroup": "4:memory:/user.slice/job\n",
				...cgroup("/memory/user.slice/job", {
					limit_in_bytes: V1_UNLIMITED,
					usage_in_bytes: GiB,
					stat: `hierarchical_memory_limit ${4 * GiB}`,
				}),
				...cgroup("/memory/user.slice", {
					limit_in_bytes: 4 * GiB,
					usage_in_bytes: 3 * GiB,
					stat: "total_inactive_file 0",
				}),
			},
			expected: {
				host: HOST,
				container: { usedBytes: 3 * GiB, totalBytes: 4 * GiB },
			},
		},
		{
			name: "hybrid with a v1 limit on an unreadable parent: hierarchical_memory_limit and the nearest usage",
			files: {
				"/proc/self/cgroup": "4:memory:/user.slice/job\n0::/user.slice/job\n",
				"/proc/self/mountinfo":
					"30 1 0:26 / /sys/fs/cgroup/unified rw - cgroup2 cgroup2 rw\n" +
					V1_MOUNT,
				...cgroup("/memory/user.slice/job", {
					limit_in_bytes: V1_UNLIMITED,
					usage_in_bytes: 3 * GiB,
					stat: `hierarchical_memory_limit ${4 * GiB}\ntotal_inactive_file ${GiB}`,
				}),
			},
			expected: {
				host: HOST,
				container: { usedBytes: 2 * GiB, totalBytes: 4 * GiB },
			},
		},
		{
			name: "no sample when host memory is not readable",
			files: {
				"/proc/self/cgroup": "0::/\n",
				"/proc/meminfo": "",
				...cgroup("", { max: 8 * GiB, stat: "anon 1\nkernel 0" }),
			},
		},
	])("$name", async ({ files, expected }) => {
		serve(files);
		expect(await createRemoteFileUsage()()).toEqual(expected);
	});

	it("reads one batch per poll, and a second only when the cgroup changed", async () => {
		const stat = `anon ${GiB}\nkernel 0`;
		const { files, batches } = serve({
			"/proc/self/cgroup": "0::/a\n",
			...cgroup("/a", { max: 4 * GiB, stat }),
			...cgroup("/b", { max: 8 * GiB, stat }),
		});
		const usage = createRemoteFileUsage();

		// The first poll learns the cgroup, then reads its files.
		expect(await usage()).toMatchObject({ container: { totalBytes: 4 * GiB } });
		expect(batches.count).toBe(2);
		await usage();
		expect(batches.count).toBe(3);

		files["/proc/self/cgroup"] = "0::/b\n";
		expect(await usage()).toMatchObject({ container: { totalBytes: 8 * GiB } });
		expect(batches.count).toBe(5);
	});
});
