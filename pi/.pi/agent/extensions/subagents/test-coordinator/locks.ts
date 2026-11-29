/**
 * Machine-wide test locks, shared by every pi session on this machine.
 *
 * Every routed run holds the machine lock in shared mode plus its conflict
 * groups; an `unknown` run holds it exclusively. Writers have priority: once
 * an exclusive request is waiting, no new shared holder may start.
 *
 * Layout under <stateRoot>/locks:
 *   .mutex/owner.json    atomic mkdir guarding every read-modify-write; it is
 *                        broken only when its owner process is dead
 *   holders/<id>.json    one per running request
 *   waiters/<id>.json    one per exclusive request that is waiting
 *
 * A holder or waiter whose PID is dead, or whose process start time does not
 * match, is stale and removed by whoever looks next. A holder's run outlives
 * its owner (tests run in detached process groups), so a stale holder whose
 * recorded process groups are still alive stays held: whoever looks next kills
 * those groups, and the lock frees once they are gone.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { stateRoot } from "./rules.ts";

export type LockMode = "shared" | "exclusive";

export type LockRecord = {
  requestId: string;
  pid: number;
  startTime: string;
  sessionId: string;
  repo: string | null;
  cwd: string;
  command: string;
  mode: LockMode;
  groups: string[];
  at: number;
  /** Process groups the run started (setup and test), by leader PID. */
  procs?: RunGroup[];
  /**
   * The owner gave up on the run (shutdown timed out) but may live on, as on
   * /reload. The lock is then held only while a recorded group is alive.
   */
  abandoned?: boolean;
};

export type RunGroup = { pgid: number; startTime: string };

export type LockSpec = Omit<
  LockRecord,
  "pid" | "startTime" | "at" | "procs" | "abandoned"
>;

export type AcquireResult =
  | { ok: true }
  | { ok: false; blockedBy: LockRecord[]; reason: string };

/** A mutex with no owner file this old lost its owner between mkdir and write. */
const MUTEX_ORPHAN_MS = 10_000;
const MUTEX_WAIT_MS = 30_000;

type MutexOwner = { pid: number; startTime: string; token: string };

function lockRoot(): string {
  return join(stateRoot(), "locks");
}

const startTimes = new Map<number, string>();

/** Process start time from ps; "" if the process is gone. */
export function processStartTime(pid: number): string {
  if (pid === process.pid && startTimes.has(pid))
    return startTimes.get(pid) ?? "";
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    if (pid === process.pid) startTimes.set(pid, out);
    return out;
  } catch {
    return "";
  }
}

/** Start times for many PIDs in one `ps` call; dead PIDs are absent. */
function startTimesOf(pids: number[]): Map<number, string> {
  const out = new Map<number, string>();
  const unique = [...new Set(pids)].filter((p) => p > 0);
  if (!unique.length) return out;
  try {
    const text = execFileSync(
      "ps",
      ["-o", "pid=,lstart=", "-p", unique.join(",")],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      },
    );
    for (const line of text.split("\n")) {
      const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
      if (m) out.set(Number(m[1]), m[2] ?? "");
    }
  } catch {
    // ps exits 1 when none of the PIDs exist
  }
  return out;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isStale(
  record: Pick<LockRecord, "pid" | "startTime">,
  known?: Map<number, string>,
): boolean {
  if (!pidAlive(record.pid)) return true;
  const now = known
    ? (known.get(record.pid) ?? "")
    : processStartTime(record.pid);
  return now !== "" && record.startTime !== "" && now !== record.startTime;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readOwner(mutex: string): MutexOwner | null {
  try {
    const raw: unknown = JSON.parse(
      readFileSync(join(mutex, "owner.json"), "utf8"),
    );
    if (
      raw !== null &&
      typeof raw === "object" &&
      "pid" in raw &&
      typeof raw.pid === "number" &&
      "startTime" in raw &&
      typeof raw.startTime === "string"
    ) {
      const token =
        "token" in raw && typeof raw.token === "string" ? raw.token : "";
      return { pid: raw.pid, startTime: raw.startTime, token };
    }
  } catch {
    // missing (owner still writing it) or torn
  }
  return null;
}

/**
 * Move the mutex aside, then delete it, but only if it still belongs to
 * `token`. Renaming first makes the removal atomic: no other process can see
 * a half-deleted mutex, and two breakers cannot both remove it.
 */
function removeMutexIfOwned(mutex: string, token: string): boolean {
  const aside = `${mutex}.gone-${randomUUID()}`;
  try {
    renameSync(mutex, aside);
  } catch {
    return false; // someone else removed it first
  }
  if ((readOwner(aside)?.token ?? "") !== token) {
    // It changed hands between our check and the rename. Put it back.
    try {
      renameSync(aside, mutex);
    } catch {
      // a new mutex already exists; the one we moved is lost, so its owner
      // will see its token gone and not remove the new one on release
    }
    return false;
  }
  rmSync(aside, { recursive: true, force: true });
  return true;
}

/** Break the mutex if its owner is dead, or if it has had no owner too long. */
function breakIfAbandoned(mutex: string): void {
  const owner = readOwner(mutex);
  if (owner) {
    if (isStale(owner)) removeMutexIfOwned(mutex, owner.token);
    return;
  }
  try {
    if (Date.now() - statSync(mutex).mtimeMs > MUTEX_ORPHAN_MS)
      removeMutexIfOwned(mutex, "");
  } catch {
    // released meanwhile
  }
}

/**
 * Run `fn` while holding the machine-wide mutex. A mutex is never taken from a
 * live owner, however long it holds it; only a dead owner's mutex is broken.
 */
export function withMutex<T>(
  fn: () => T,
  { waitMs = MUTEX_WAIT_MS }: { waitMs?: number } = {},
): T {
  const root = lockRoot();
  mkdirSync(join(root, "holders"), { recursive: true });
  mkdirSync(join(root, "waiters"), { recursive: true });
  const mutex = join(root, ".mutex");
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(mutex);
      writeFileSync(
        join(mutex, "owner.json"),
        JSON.stringify({
          pid: process.pid,
          startTime: processStartTime(process.pid),
          token,
        } satisfies MutexOwner),
      );
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    breakIfAbandoned(mutex);
    if (Date.now() > deadline)
      throw new Error(`test lock mutex stuck: ${mutex}`);
    sleepSync(5 + Math.floor(Math.random() * 20));
  }
  try {
    return fn();
  } finally {
    removeMutexIfOwned(mutex, token);
  }
}

function readDir(kind: "holders" | "waiters"): LockRecord[] {
  const dir = join(lockRoot(), kind);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const parsed: { path: string; record: LockRecord }[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      parsed.push({
        path,
        record: JSON.parse(readFileSync(path, "utf8")) as LockRecord,
      });
    } catch {
      rmSync(path, { force: true }); // half-written by a crashed process
    }
  }
  // One ps call for every owner, not one per record: this runs under the mutex.
  const known = startTimesOf(parsed.map((p) => p.record.pid));
  const out: LockRecord[] = [];
  for (const { path, record } of parsed) {
    if (!record.abandoned && !isStale(record, known)) out.push(record);
    else if (killOrphans(record.procs ?? [])) out.push(record);
    else rmSync(path, { force: true });
  }
  return out;
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * SIGKILL each recorded group that is still alive. Returns true if any was,
 * so the caller keeps the lock until the next look finds them gone.
 *
 * A PID is never reused while a process group with that ID exists, so a live
 * group is ours unless its leader is alive with a different start time.
 */
function killOrphans(procs: RunGroup[]): boolean {
  let alive = false;
  for (const { pgid, startTime } of procs) {
    if (!groupAlive(pgid)) continue;
    if (pidAlive(pgid)) {
      const now = processStartTime(pgid);
      if (now !== "" && startTime !== "" && now !== startTime) continue;
    }
    alive = true;
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // exited meanwhile
    }
  }
  return alive;
}

function writeRecord(kind: "holders" | "waiters", record: LockRecord): void {
  const path = join(lockRoot(), kind, `${record.requestId}.json`);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record));
  renameSync(tmp, path);
}

function removeRecord(kind: "holders" | "waiters", requestId: string): void {
  rmSync(join(lockRoot(), kind, `${requestId}.json`), { force: true });
}

function blockers(
  spec: LockSpec,
  holders: LockRecord[],
  waiters: LockRecord[],
) {
  const others = holders.filter((h) => h.requestId !== spec.requestId);
  if (spec.mode === "exclusive") {
    return {
      blockedBy: others,
      reason: "waiting for running tests to finish (exclusive)",
    };
  }
  const exclusive = others.filter((h) => h.mode === "exclusive");
  if (exclusive.length)
    return {
      blockedBy: exclusive,
      reason: "an exclusive run holds the machine lock",
    };
  const writers = waiters.filter((w) => w.requestId !== spec.requestId);
  if (writers.length)
    return {
      blockedBy: writers,
      reason: "an exclusive run is waiting (writer priority)",
    };
  const groups = new Set(spec.groups);
  const clash = others.filter((h) => h.groups.some((g) => groups.has(g)));
  return {
    blockedBy: clash,
    reason: `conflict group held: ${[...new Set(clash.flatMap((h) => h.groups.filter((g) => groups.has(g))))].join(", ")}`,
  };
}

/** Try to take the locks for `spec`. Never waits. */
export function tryAcquire(spec: LockSpec): AcquireResult {
  return withMutex(() => {
    const holders = readDir("holders");
    const waiters = readDir("waiters");
    const { blockedBy, reason } = blockers(spec, holders, waiters);
    const record: LockRecord = {
      ...spec,
      pid: process.pid,
      startTime: processStartTime(process.pid),
      at: Date.now(),
    };
    if (blockedBy.length) {
      if (
        spec.mode === "exclusive" &&
        !waiters.some((w) => w.requestId === spec.requestId)
      ) {
        writeRecord("waiters", record);
      }
      return { ok: false, blockedBy, reason };
    }
    writeRecord("holders", record);
    removeRecord("waiters", spec.requestId);
    return { ok: true };
  });
}

/**
 * Tie a held lock to a process group the run started, so the lock outlives
 * this process if it dies while the run is still going.
 */
export function recordProcessGroup(requestId: string, pgid: number): void {
  const startTime = processStartTime(pgid);
  withMutex(() => {
    const path = join(lockRoot(), "holders", `${requestId}.json`);
    let record: LockRecord;
    try {
      record = JSON.parse(readFileSync(path, "utf8")) as LockRecord;
    } catch {
      return; // released already
    }
    writeRecord("holders", {
      ...record,
      procs: [...(record.procs ?? []), { pgid, startTime }],
    });
  });
}

/**
 * Give up on a run that did not stop in time. Its lock frees as soon as none
 * of its process groups is alive; until then each look SIGKILLs them.
 */
export function abandon(requestId: string): void {
  withMutex(() => {
    removeRecord("waiters", requestId);
    const path = join(lockRoot(), "holders", `${requestId}.json`);
    let record: LockRecord;
    try {
      record = JSON.parse(readFileSync(path, "utf8")) as LockRecord;
    } catch {
      return; // released already
    }
    if (killOrphans(record.procs ?? []))
      writeRecord("holders", { ...record, abandoned: true });
    else removeRecord("holders", requestId);
  });
}

/** Drop held locks and any waiting claim for this request. */
export function release(requestId: string): void {
  withMutex(() => {
    removeRecord("holders", requestId);
    removeRecord("waiters", requestId);
  });
}

export function listLocks(): { holders: LockRecord[]; waiters: LockRecord[] } {
  return withMutex(() => ({
    holders: readDir("holders"),
    waiters: readDir("waiters"),
  }));
}
