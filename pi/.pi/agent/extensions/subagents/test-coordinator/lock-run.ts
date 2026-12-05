import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { freemem, loadavg } from "node:os";

import { repoKey } from "../../memory/store.ts";
import {
  effectiveDeadline,
  listLocks,
  liveTracked,
  processStartTime,
  recordProcessGroup,
  recordTree,
  release,
  tryAcquire,
  type LockRecord,
  type TrackedPid,
} from "./locks.ts";

const DEFAULT_TIMEOUT_SECONDS = 600;
const LEASE_GRACE_MS = 30_000;
const TRACK_INTERVAL_MS = 2_000;
const FIRST_TRACK_MS = 100;
const STOP_GRACE_MS = 5_000;
const WAIT_POLL_MS = 100;
const WAIT_REPORT_MS = 10_000;

export type LockRunOutcome =
  | "pass"
  | "fail"
  | "timeout"
  | "contended"
  | "bypassed"
  | "lease-killed";

export type LockRunSummary = {
  id: string;
  label: string;
  caller: string;
  callerRef?: string;
  groups: string[];
  queuedAt: number;
  startedAt: number;
  endedAt: number;
  waitMs: number;
  exitCode: number | null;
  outcome: LockRunOutcome;
  overlapped: string[];
  load1AtStart: number;
  freeGbAtStart: number;
  orphansKilled: number;
  rerunOf?: string;
};

/**
 * Who asked for a run. `gate`: an acceptance gate. `rerun`: a contention or user-requested rerun.
 * `adhoc`: an agent's own debug or exploratory run. Recorded per run in the ledger; not yet used
 * for scheduling.
 */
export const CHECK_PRIORITIES = ["gate", "rerun", "adhoc"] as const;
export type CheckPriority = (typeof CHECK_PRIORITIES)[number];

export type LockRunArgs = {
  argv: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  groups: readonly string[];
  /** Only these groups serialize with another holder of the same group. */
  exclusiveGroups: readonly string[];
  label: string;
  caller: string;
  callerRef?: string;
  timeoutSeconds?: number;
  priority?: CheckPriority;
  exclusive?: boolean;
  rerunOf?: string;
  key?: string;
  /** False for light commands: run with cleanup, but without a holder. */
  lock?: boolean;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  onWaiting?: (message: string, holders: readonly LockRecord[]) => void;
};

type ProcessRow = TrackedPid & { ppid: number; pgid: number };
type ExecutionResult = {
  exitCode: number | null;
  timedOut: boolean;
  leaseKilled: boolean;
  orphansKilled: number;
};

type MachineStats = { load1: number; freeGb: number };

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function processRows(): ProcessRow[] {
  let output: string;
  try {
    output = execFileSync("ps", ["-Ao", "pid=,ppid=,pgid=,lstart="], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return [];
  }
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      startTime: match[4],
    });
  }
  return rows;
}

function descendants(
  rootPid: number,
  rows: readonly ProcessRow[],
): ProcessRow[] {
  const included = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!included.has(row.pid) && included.has(row.ppid)) {
        included.add(row.pid);
        changed = true;
      }
    }
  }
  return rows.filter((row) => included.has(row.pid));
}

function ancestorPids(pid: number): Set<number> {
  const parents = new Map(processRows().map((row) => [row.pid, row.ppid]));
  const out = new Set<number>();
  let current = pid;
  while (current > 0 && !out.has(current)) {
    out.add(current);
    current = parents.get(current) ?? 0;
  }
  return out;
}

function nestedHolder(env: NodeJS.ProcessEnv): LockRecord | undefined {
  const id = env.PI_CHECK_HOLDER;
  if (!id) return undefined;
  const holder = listLocks().holders.find((record) => record.requestId === id);
  if (!holder) return undefined;
  return ancestorPids(process.pid).has(holder.pid) ? holder : undefined;
}

function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalNumber(signal: NodeJS.Signals | null): number | null {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  if (signal === "SIGKILL") return 137;
  return signal ? 1 : null;
}

function addOverlaps(
  labels: Set<string>,
  holders: readonly LockRecord[],
  ownId: string,
): void {
  for (const holder of holders) {
    if (holder.requestId === ownId) continue;
    labels.add(holder.label ?? holder.command);
  }
}

function waitingMessage(holders: readonly LockRecord[]): string {
  const now = Date.now();
  return holders
    .map((holder) => {
      const elapsed = Math.max(0, Math.floor((now - holder.at) / 1000));
      return `${holder.label ?? holder.command} (${holder.caller ?? "unknown"}, pid ${holder.pid}, ${elapsed}s)`;
    })
    .join(", ");
}

async function execute(args: {
  argv: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutSeconds: number;
  holderId?: string;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  overlaps: Set<string>;
}): Promise<ExecutionResult> {
  const [program, ...programArgs] = args.argv;
  if (!program) throw new Error("pi-check: command argv is empty");
  const child = spawn(program, programArgs, {
    cwd: args.cwd,
    env: args.env,
    detached: true,
    stdio: ["inherit", "pipe", "pipe"],
  });
  const rootPid = child.pid;
  if (!rootPid) throw new Error(`pi-check: failed to start ${program}`);
  child.stdout?.on("data", (chunk) => args.stdout.write(chunk));
  child.stderr?.on("data", (chunk) => args.stderr.write(chunk));

  const tracked = new Map<number, TrackedPid>();
  const rootStart = processStartTime(rootPid);
  tracked.set(rootPid, { pid: rootPid, startTime: rootStart });
  if (args.holderId) {
    recordProcessGroup(args.holderId, rootPid);
    recordTree(args.holderId, [{ pid: rootPid, startTime: rootStart }]);
  }

  let timedOut = false;
  let leaseKilled = false;
  let orphansKilled = 0;
  let stopStarted = false;
  let stopping: Promise<void> | undefined;

  const capture = (): void => {
    const found = descendants(rootPid, processRows());
    const added: TrackedPid[] = [];
    for (const row of found) {
      const known = tracked.get(row.pid);
      if (known?.startTime === row.startTime) continue;
      const item = { pid: row.pid, startTime: row.startTime };
      tracked.set(row.pid, item);
      added.push(item);
    }
    if (args.holderId && !recordTree(args.holderId, added)) {
      leaseKilled = true;
      void stop("SIGTERM");
    }
    if (args.holderId) {
      addOverlaps(args.overlaps, listLocks().holders, args.holderId);
    }
  };

  const send = (signal: NodeJS.Signals): number => {
    capture();
    let count = 0;
    for (const item of liveTracked([...tracked.values()])) {
      try {
        process.kill(item.pid, signal);
        count++;
      } catch {
        // exited meanwhile
      }
    }
    try {
      process.kill(-rootPid, signal);
    } catch {
      // process group already exited
    }
    return count;
  };

  const stop = (signal: NodeJS.Signals): Promise<void> => {
    if (stopStarted) return stopping ?? Promise.resolve();
    stopStarted = true;
    stopping = (async () => {
      orphansKilled += send(signal);
      const deadline = Date.now() + STOP_GRACE_MS;
      while (
        Date.now() < deadline &&
        (liveTracked([...tracked.values()]).length > 0 ||
          processGroupAlive(rootPid))
      ) {
        await delay(50);
      }
      const stillLive = liveTracked([...tracked.values()]);
      if (stillLive.length || processGroupAlive(rootPid)) {
        orphansKilled += send("SIGKILL");
      }
    })();
    return stopping;
  };

  const tracker = setInterval(capture, TRACK_INTERVAL_MS);
  const firstTrack = setTimeout(capture, FIRST_TRACK_MS);
  const timeout = setTimeout(
    () => {
      timedOut = true;
      void stop("SIGTERM");
    },
    Math.max(1, args.timeoutSeconds * 1000),
  );
  timeout.unref?.();

  const interrupt = () => void stop("SIGINT");
  const terminate = () => void stop("SIGTERM");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);

  const closed = await childResult(child);
  clearInterval(tracker);
  clearTimeout(firstTrack);
  clearTimeout(timeout);
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
  capture();
  await stop("SIGTERM");

  const exitCode = timedOut
    ? 124
    : (closed.code ?? signalNumber(closed.signal));
  return { exitCode, timedOut, leaseKilled, orphansKilled };
}

function childResult(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      resolve({ code, signal });
    };
    child.once("error", () => finish(1, null));
    child.once("close", finish);
  });
}

function outcomeOf(result: ExecutionResult): LockRunOutcome {
  if (result.leaseKilled) return "lease-killed";
  if (result.timedOut) return "timeout";
  return result.exitCode === 0 ? "pass" : "fail";
}

function summary(args: {
  input: LockRunArgs;
  id: string;
  queuedAt: number;
  startedAt: number;
  endedAt: number;
  result: ExecutionResult;
  outcome: LockRunOutcome;
  overlaps: Set<string>;
  stats: MachineStats;
}): LockRunSummary {
  return {
    id: args.id,
    label: args.input.label,
    caller: args.input.caller,
    callerRef: args.input.callerRef,
    groups: [...args.input.groups],
    queuedAt: args.queuedAt,
    startedAt: args.startedAt,
    endedAt: args.endedAt,
    waitMs: args.startedAt - args.queuedAt,
    exitCode: args.result.exitCode,
    outcome: args.outcome,
    overlapped: [...args.overlaps].sort((a, b) => a.localeCompare(b)),
    load1AtStart: args.stats.load1,
    freeGbAtStart: args.stats.freeGb,
    orphansKilled: args.result.orphansKilled,
    rerunOf: args.input.rerunOf,
  };
}

function machineStats(): MachineStats {
  return { load1: loadavg()[0] ?? 0, freeGb: freemem() / 1024 ** 3 };
}

/** Run one heavy command under the machine-wide check lock. */
export async function lockRun(input: LockRunArgs): Promise<LockRunSummary> {
  const queuedAt = Date.now();
  const id = `run-${randomUUID()}`;
  const env = { ...process.env, ...input.env };
  const timeoutSeconds = input.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const stdout = input.stdout ?? process.stdout;
  const stderr = input.stderr ?? process.stderr;
  const overlaps = new Set<string>();
  const nested = nestedHolder(env);
  const bypassed = env.PI_CHECK === "off";

  if (bypassed || nested || input.lock === false) {
    const startedAt = Date.now();
    const stats = machineStats();
    const result = await execute({
      argv: input.argv,
      cwd: input.cwd,
      env,
      timeoutSeconds,
      stdout,
      stderr,
      overlaps,
    });
    const endedAt = Date.now();
    return summary({
      input,
      id,
      queuedAt,
      startedAt,
      endedAt,
      result,
      outcome: bypassed ? "bypassed" : outcomeOf(result),
      overlaps,
      stats,
    });
  }

  const serialGroups = input.groups.filter((group) =>
    input.exclusiveGroups.includes(group),
  );
  let nextReportAt = 0;
  for (;;) {
    const acquired = tryAcquire({
      requestId: id,
      sessionId: input.callerRef ?? `pi-check-${process.pid}`,
      repo: repoKey(input.cwd),
      cwd: input.cwd,
      command: JSON.stringify(input.argv),
      mode: input.exclusive ? "exclusive" : "shared",
      groups: serialGroups,
      deadline: Date.now() + timeoutSeconds * 1000 + LEASE_GRACE_MS,
      label: input.label,
      caller: input.caller,
      callerRef: input.callerRef,
      key: input.key,
    });
    if (acquired.ok) break;
    addOverlaps(overlaps, acquired.blockedBy, id);
    if (Date.now() >= nextReportAt) {
      const message = `waiting for ${waitingMessage(acquired.blockedBy)}`;
      stderr.write(`${message}\n`);
      input.onWaiting?.(message, acquired.blockedBy);
      nextReportAt = Date.now() + WAIT_REPORT_MS;
    }
    await delay(WAIT_POLL_MS);
  }

  addOverlaps(overlaps, listLocks().holders, id);
  const startedAt = Date.now();
  const stats = machineStats();
  try {
    const result = await execute({
      argv: input.argv,
      cwd: input.cwd,
      env: { ...env, PI_CHECK_HOLDER: id },
      timeoutSeconds,
      holderId: id,
      stdout,
      stderr,
      overlaps,
    });
    const endedAt = Date.now();
    return summary({
      input,
      id,
      queuedAt,
      startedAt,
      endedAt,
      result,
      outcome: outcomeOf(result),
      overlaps,
      stats,
    });
  } finally {
    release(id);
  }
}

export function lockStatus(): {
  holders: Array<LockRecord & { effectiveDeadline: number }>;
  waiters: Array<LockRecord & { effectiveDeadline: number }>;
} {
  const locks = listLocks();
  const decorate = (record: LockRecord) => ({
    ...record,
    effectiveDeadline: effectiveDeadline(record),
  });
  return {
    holders: locks.holders.map(decorate),
    waiters: locks.waiters.map(decorate),
  };
}
