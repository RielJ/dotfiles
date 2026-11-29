/**
 * Resource gate: start another test run only while the machine has room.
 * One run may always start, so a busy machine still makes progress.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { availableParallelism, freemem, loadavg } from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

export type GateConfig = { minFreeMemoryGb: number; maxLoadPerCore: number };

export type ResourceSnapshot = {
  freeBytes: number;
  load1: number;
  cores: number;
};

export type Probe = () => Promise<ResourceSnapshot>;

export type GateDecision = { ok: boolean; reason: string };

const GB = 1024 ** 3;

/**
 * macOS: free + inactive + speculative + purgeable pages from vm_stat. This
 * is lower than memory_pressure's "free percentage" (which also counts
 * compressible memory), so the gate errs toward starting fewer runs.
 */
export function parseVmStat(text: string): number | null {
  const size = text.match(/page size of (\d+) bytes/);
  if (!size) return null;
  const pages = (label: string) => {
    const m = text.match(new RegExp(`^Pages ${label}:\\s+(\\d+)\\.`, "m"));
    return m ? Number(m[1]) : 0;
  };
  const total =
    pages("free") +
    pages("inactive") +
    pages("speculative") +
    pages("purgeable");
  return total * Number(size[1]);
}

/** Linux: MemAvailable from /proc/meminfo, in bytes. */
export function parseMeminfo(text: string): number | null {
  const m = text.match(/^MemAvailable:\s+(\d+) kB/m);
  return m ? Number(m[1]) * 1024 : null;
}

async function freeBytes(): Promise<number> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await run("vm_stat", [], { timeout: 5_000 });
      return parseVmStat(stdout) ?? freemem();
    }
    if (process.platform === "linux") {
      return parseMeminfo(await readFile("/proc/meminfo", "utf8")) ?? freemem();
    }
  } catch {
    // fall through to the portable (pessimistic on macOS) number
  }
  return freemem();
}

export const systemProbe: Probe = async () => ({
  freeBytes: await freeBytes(),
  load1: loadavg()[0],
  cores: availableParallelism(),
});

export function gateAllows(
  running: number,
  snapshot: ResourceSnapshot,
  config: GateConfig,
): GateDecision {
  if (running === 0) return { ok: true, reason: "nothing running" };
  const freeGb = snapshot.freeBytes / GB;
  if (freeGb < config.minFreeMemoryGb) {
    return {
      ok: false,
      reason: `free memory ${freeGb.toFixed(1)} GB < ${config.minFreeMemoryGb} GB`,
    };
  }
  const maxLoad = config.maxLoadPerCore * snapshot.cores;
  if (snapshot.load1 >= maxLoad) {
    return {
      ok: false,
      reason: `load ${snapshot.load1.toFixed(1)} >= ${maxLoad.toFixed(1)}`,
    };
  }
  return { ok: true, reason: "resources available" };
}
