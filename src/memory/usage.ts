const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** Memory used out of a total, at one scope. */
export interface MemoryUsage {
	readonly usedBytes: number;
	readonly totalBytes: number;
	/** PSI `some avg10` in percent; undefined when it is not known. */
	readonly pressure?: number;
	/** The total is a `memory.high` limit, which slows processes instead of killing them. */
	readonly throttles?: boolean;
}

/** Memory of the machine and, when one is set, of the tightest cgroup limit. */
export interface MemorySample {
	readonly host: MemoryUsage;
	/** Undefined when no cgroup from the process up to the root has a limit. */
	readonly container?: MemoryUsage;
}

/** The scope a reading is taken at. */
export type MemoryScope = keyof MemorySample;

/**
 * Takes one memory sample of the connected workspace; undefined when memory
 * cannot be read. `MemoryMonitor` polls whichever source the window uses.
 */
export type MemoryUsageSource = () => Promise<MemorySample | undefined>;

/** Percent of `usage`'s total used, rounded like `coder stat mem`. */
export function usagePercent(usage: MemoryUsage): number {
	return Math.round((usage.usedBytes / usage.totalBytes) * 100);
}

/** `6.12/16 GiB`, like the RAM line of `coder stat mem`. */
export function formatUsage(usage: MemoryUsage): string {
	const [unit, size] = usage.totalBytes >= GIB ? ["GiB", GIB] : ["MiB", MIB];
	const format = (bytes: number) => String(Number((bytes / size).toFixed(2)));
	return `${format(usage.usedBytes)}/${format(usage.totalBytes)} ${unit}`;
}
