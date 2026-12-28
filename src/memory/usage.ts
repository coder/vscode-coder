const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** Memory used out of a total, at one scope. */
export interface MemoryUsage {
	readonly usedBytes: number;
	/** Always above 0. */
	readonly totalBytes: number;
	/** PSI `some avg10` in percent; undefined when it is not known. */
	readonly pressure?: number;
	/** The total is a `memory.high` limit, which slows processes instead of killing them. */
	readonly throttles?: boolean;
}

/** Memory of the machine and, when one is set, of the fullest cgroup limit. */
export interface MemorySample {
	readonly host: MemoryUsage;
	/** Undefined when no cgroup from the process up to the root has a limit. */
	readonly container?: MemoryUsage;
}

/**
 * Takes one memory sample of the connected workspace; undefined when memory
 * cannot be read. `MemoryMonitor` polls whichever source the window uses.
 */
export type MemoryUsageSource = () => Promise<MemorySample | undefined>;

export function usedShare({ usedBytes, totalBytes }: MemoryUsage): number {
	return usedBytes / totalBytes;
}

/** The scope with the higher share used; the container wins a tie. */
export function fullerScope({ host, container }: MemorySample): {
	scope: keyof MemorySample;
	usage: MemoryUsage;
} {
	return container && usedShare(container) >= usedShare(host)
		? { scope: "container", usage: container }
		: { scope: "host", usage: host };
}

/**
 * PSI of the container when there is one, else of the host. A shared host's
 * PSI mostly reflects other tenants.
 */
export function samplePressure(sample: MemorySample): number | undefined {
	return (sample.container ?? sample.host).pressure;
}

/** Percent of `usage`'s total used, rounded like `coder stat mem`. */
export function usagePercent(usage: MemoryUsage): number {
	return Math.round(usedShare(usage) * 100);
}

/** `6.12/16 GiB`, like the RAM line of `coder stat mem`. */
export function formatUsage(usage: MemoryUsage): string {
	const [unit, size] = usage.totalBytes >= GIB ? ["GiB", GIB] : ["MiB", MIB];
	const format = (bytes: number) => String(Number((bytes / size).toFixed(2)));
	return `${format(usage.usedBytes)}/${format(usage.totalBytes)} ${unit}`;
}
