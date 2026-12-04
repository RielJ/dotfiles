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
 *
 * Version 2 records (written by lock-run.ts) add a lease and the run's process
 * tree:
 *   deadline   whoever reads a holder past it kills its tree and removes it;
 *              a v1 record (no `version`) gets at + 630 s, a v2 record without
 *              one has no lease (coordinator holders, which time out on their
 *              own)
 *   tree       every descendant of the run's root PID, with its start time;
 *              stale reclaim kills these as well as the recorded groups
 * A record that does not parse is moved to <kind>/corrupt-<id>.json and its
 * holder is treated as gone.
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
  /** 2 for records written since leases; absent on v1 records. */
  version?: 2;
  /** Lease end (ms epoch). See effectiveDeadline. */
  deadline?: number;
  label?: string;
  caller?: string;
  callerRef?: string;
  /** Ledger key hash, for single-flight. */
  key?: string;
  /** The run's process tree, by PID (tracked by lock-run.ts). */
  tree?: TrackedPid[];
};

export type RunGroup = { pgid: number; startTime: string };

export type TrackedPid = { pid: number; startTime: string };

export type LockSpec = Omit<
  LockRecord,
  "pid" | "startTime" | "at" | "procs" | "abandoned" | "version" | "tree"
>;

/** Lease given to a v1 record: 600 s default timeout plus 30 s. */
export const V1_LEASE_MS = 630_000;

/** When a holder's lease ends; Infinity when it has none. */
export function effectiveDeadline(
  record: Pick<LockRecord, "version" | "deadline" | "at">,
): number {
  if (record.deadline !== undefined) return record.deadline;
  return record.version === undefined
    ? record.at + V1_LEASE_MS
    : Number.POSITIVE_INFINITY;
}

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
export function startTimesOf(pids: number[]): Map<number, string> {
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

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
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
      writeJsonAtomic(join(mutex, "owner.json"), {
        pid: process.pid,
        startTime: processStartTime(process.pid),
        token,
      } satisfies MutexOwner);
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

function isObject(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

function isStringArray(raw: unknown): raw is string[] {
  return Array.isArray(raw) && raw.every((x) => typeof x === "string");
}

function isProcList(raw: unknown, idKey: "pid" | "pgid"): boolean {
  return (
    Array.isArray(raw) &&
    raw.every(
      (p) =>
        isObject(p) &&
        typeof p[idKey] === "number" &&
        typeof p.startTime === "string",
    )
  );
}

const optional = (raw: unknown, type: "string" | "number" | "boolean") =>
  raw === undefined || typeof raw === type;

/**
 * Checks every field a reader relies on. Hand-written rather than a schema:
 * the pi-check CLI imports this file and may depend only on `yaml`.
 */
export function isLockRecord(raw: unknown): raw is LockRecord {
  if (!isObject(raw)) return false;
  return (
    typeof raw.requestId === "string" &&
    typeof raw.pid === "number" &&
    typeof raw.startTime === "string" &&
    typeof raw.sessionId === "string" &&
    (raw.repo === null || typeof raw.repo === "string") &&
    typeof raw.cwd === "string" &&
    typeof raw.command === "string" &&
    (raw.mode === "shared" || raw.mode === "exclusive") &&
    isStringArray(raw.groups) &&
    typeof raw.at === "number" &&
    (raw.procs === undefined || isProcList(raw.procs, "pgid")) &&
    optional(raw.abandoned, "boolean") &&
    (raw.version === undefined || raw.version === 2) &&
    optional(raw.deadline, "number") &&
    optional(raw.label, "string") &&
    optional(raw.caller, "string") &&
    optional(raw.callerRef, "string") &&
    optional(raw.key, "string") &&
    (raw.tree === undefined || isProcList(raw.tree, "pid"))
  );
}

function parseRecord(text: string): LockRecord | null {
  try {
    const raw: unknown = JSON.parse(text);
    return isLockRecord(raw) ? raw : null;
  } catch {
    return null;
  }
}

const CORRUPT_PREFIX = "corrupt-";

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
    if (!name.endsWith(".json") || name.startsWith(CORRUPT_PREFIX)) continue;
    const path = join(dir, name);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue; // released meanwhile
    }
    const record = parseRecord(text);
    if (record) parsed.push({ path, record });
    else {
      // Records are written by rename, so this is not a torn write. Keep it
      // for inspection and treat its holder as gone.
      try {
        renameSync(path, join(dir, `${CORRUPT_PREFIX}${name}`));
      } catch {
        rmSync(path, { force: true });
      }
    }
  }
  // One ps call for every owner, not one per record: this runs under the mutex.
  const known = startTimesOf(parsed.map((p) => p.record.pid));
  const now = Date.now();
  const out: LockRecord[] = [];
  for (const { path, record } of parsed) {
    if (!record.abandoned && !isStale(record, known)) {
      if (kind === "holders" && now > effectiveDeadline(record)) {
        // Lease expired: the owner is alive but hung. Kill its run and drop it.
        killOrphans(record);
        rmSync(path, { force: true });
      } else out.push(record);
    } else if (killOrphans(record)) out.push(record);
    else rmSync(path, { force: true });
  }
  return out;
}

/** Corrupt records moved aside, as `<kind>/corrupt-<id>.json` names. */
export function corruptRecords(): string[] {
  const out: string[] = [];
  for (const kind of ["holders", "waiters"]) {
    try {
      for (const name of readdirSync(join(lockRoot(), kind)))
        if (name.startsWith(CORRUPT_PREFIX)) out.push(`${kind}/${name}`);
    } catch {
      // no lock dir yet
    }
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
 * SIGKILL each recorded group and tree PID that is still alive. Returns true
 * if any was, so the caller keeps the lock until the next look finds them gone.
 *
 * A PID is never reused while a process group with that ID exists, so a live
 * group is ours unless its leader is alive with a different start time. A
 * tree PID is ours only while its start time still matches.
 */
function killOrphans(record: Pick<LockRecord, "procs" | "tree">): boolean {
  let alive = false;
  for (const { pid } of liveTracked(record.tree ?? [])) {
    alive = true;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // exited meanwhile
    }
  }
  for (const { pgid, startTime } of record.procs ?? []) {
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

/** Tracked PIDs that are alive with the start time they were recorded with. */
export function liveTracked(tree: TrackedPid[]): TrackedPid[] {
  if (!tree.length) return [];
  const now = startTimesOf(tree.map((p) => p.pid));
  return tree.filter(
    (p) => p.startTime !== "" && now.get(p.pid) === p.startTime,
  );
}

function writeRecord(kind: "holders" | "waiters", record: LockRecord): void {
  writeJsonAtomic(join(lockRoot(), kind, `${record.requestId}.json`), record);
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
  const writers = waiters.filter(
    (w) => w.requestId !== spec.requestId && w.mode === "exclusive",
  );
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
      version: 2,
    };
    if (blockedBy.length) {
      if (!waiters.some((w) => w.requestId === spec.requestId)) {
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
    const record = readHolder(path);
    if (!record) return; // released already
    writeRecord("holders", {
      ...record,
      procs: [...(record.procs ?? []), { pgid, startTime }],
    });
  });
}

function readHolder(path: string): LockRecord | null {
  try {
    return parseRecord(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Add PIDs to a held lock's tree. Returns false when the holder record is
 * gone: released, or removed by another reader because its lease expired.
 */
export function recordTree(requestId: string, add: TrackedPid[]): boolean {
  return withMutex(() => {
    const path = join(lockRoot(), "holders", `${requestId}.json`);
    const record = readHolder(path);
    if (!record) return false;
    const tree = record.tree ?? [];
    const known = new Set(tree.map((p) => `${p.pid}@${p.startTime}`));
    const fresh = add.filter((p) => !known.has(`${p.pid}@${p.startTime}`));
    if (fresh.length)
      writeRecord("holders", { ...record, tree: [...tree, ...fresh] });
    return true;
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
    const record = readHolder(path);
    if (!record) return; // released already
    if (killOrphans(record))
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
