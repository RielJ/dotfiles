import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { CheckPriority } from "../lock-run.ts";
import { resultsRoot, stateRoot } from "../rules.ts";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const LAST_PRUNE_KEY = "last_prune_at";

export type LedgerOutcome = "pass" | "fail" | "timeout";

export type LedgerKey = {
  repo: string;
  tree: string;
  argv: readonly string[];
  subdir: string;
  setup: string;
  env: string;
  scope: string;
};

export type ResultRecord = LedgerKey & {
  outcome: LedgerOutcome;
  exitCode: number | null;
  durationMs: number;
  at: number;
  logPath: string;
  caller: string;
  callerRef?: string;
  label?: string;
  commitSha?: string;
};

export type RunOutcome =
  | LedgerOutcome
  | "contended"
  | "bypassed"
  | "lease-killed"
  | "reused";

export type RunRecord = {
  id: string;
  label: string;
  caller: string;
  callerRef?: string;
  cwd: string;
  argv: readonly string[];
  groups: readonly string[];
  queuedAt: number;
  startedAt: number;
  endedAt: number;
  waitMs: number;
  exitCode: number | null;
  outcome: RunOutcome;
  overlapped: readonly string[];
  rerunOf?: string;
  reusedFrom?: string;
  load1AtStart: number;
  freeGbAtStart: number;
  logPath: string;
  orphansKilled: number;
  priority?: CheckPriority;
};

export type LedgerReport = {
  contendedBrowser: number;
  contendedNonBrowser: number;
  waitP50Ms: number;
  waitP95Ms: number;
  leaseKills: number;
  orphanKills: number;
  runsSavedByReuse: number;
};

export type PruneResult = {
  resultsDeleted: number;
  runsDeleted: number;
  logsDeleted: number;
};

type StoreOptions = {
  path?: string;
  logsRoot?: string;
  now?: number;
};

function stringField(row: Record<string, unknown>, name: string): string {
  const value = row[name];
  if (typeof value !== "string") throw new Error(`ledger.${name} is not text`);
  return value;
}

function optionalStringField(
  row: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = row[name];
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`ledger.${name} is not text`);
  return value;
}

function numberField(row: Record<string, unknown>, name: string): number {
  const value = row[name];
  if (typeof value !== "number")
    throw new Error(`ledger.${name} is not numeric`);
  return value;
}

function nullableNumberField(
  row: Record<string, unknown>,
  name: string,
): number | null {
  const value = row[name];
  if (value === null) return null;
  if (typeof value !== "number")
    throw new Error(`ledger.${name} is not numeric`);
  return value;
}

function stringArray(text: string, name: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`ledger.${name} is not valid JSON`);
  }
  if (!Array.isArray(raw) || raw.some((value) => typeof value !== "string")) {
    throw new Error(`ledger.${name} is not a string array`);
  }
  return raw;
}

function percentile(values: readonly number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

function resultFromRow(row: Record<string, unknown>): ResultRecord {
  const outcome = stringField(row, "outcome");
  if (outcome !== "pass" && outcome !== "fail" && outcome !== "timeout") {
    throw new Error(`ledger.outcome is invalid: ${outcome}`);
  }
  return {
    repo: stringField(row, "repo"),
    tree: stringField(row, "tree"),
    argv: stringArray(stringField(row, "argv"), "argv"),
    subdir: stringField(row, "subdir"),
    setup: stringField(row, "setup"),
    env: stringField(row, "env"),
    scope: stringField(row, "scope"),
    outcome,
    exitCode: nullableNumberField(row, "exit_code"),
    durationMs: numberField(row, "duration_ms"),
    at: numberField(row, "at"),
    logPath: stringField(row, "log_path"),
    caller: stringField(row, "caller"),
    callerRef: optionalStringField(row, "caller_ref"),
    label: optionalStringField(row, "label"),
    commitSha: optionalStringField(row, "commit_sha"),
  };
}

function rowCount(row: Record<string, unknown> | undefined): number {
  if (!row) return 0;
  return numberField(row, "count");
}

function changes(value: number | bigint): number {
  return typeof value === "bigint" ? Number(value) : value;
}

function isBusy(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("database is locked") ||
      error.message.includes("database is busy"))
  );
}

function retryBusy(action: () => void, timeoutMs = 5_000): void {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      action();
      return;
    } catch (error) {
      if (!isBusy(error) || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** SQLite ledger shared by pi-check callers on this machine. */
export class LedgerStore {
  readonly path: string;
  readonly logsRoot: string;
  private readonly db: DatabaseSync;

  constructor(options: StoreOptions = {}) {
    this.path = options.path ?? join(stateRoot(), "ledger.sqlite");
    this.logsRoot = resolve(options.logsRoot ?? join(resultsRoot(), "runs"));
    mkdirSync(dirname(this.path), { recursive: true });
    mkdirSync(this.logsRoot, { recursive: true });
    this.db = new DatabaseSync(this.path);
    chmodSync(this.path, 0o600);
    this.db.exec("PRAGMA busy_timeout=5000;");
    retryBusy(() => this.db.exec("PRAGMA journal_mode=WAL;"));
    retryBusy(() =>
      this.db.exec(`
      create table if not exists results (
        repo text not null,
        tree text not null,
        argv text not null,
        subdir text not null,
        setup text not null,
        env text not null,
        scope text not null,
        outcome text not null check (outcome in ('pass', 'fail', 'timeout')),
        exit_code integer,
        duration_ms integer not null,
        at integer not null,
        log_path text not null,
        caller text not null,
        caller_ref text,
        label text,
        commit_sha text,
        primary key (repo, tree, argv, subdir, setup, env, scope)
      );
      create table if not exists runs (
        id text primary key,
        label text not null,
        caller text not null,
        caller_ref text,
        cwd text not null,
        argv text not null,
        groups text not null,
        queued_at integer not null,
        started_at integer not null,
        ended_at integer not null,
        wait_ms integer not null,
        exit_code integer,
        outcome text not null,
        overlapped text not null,
        rerun_of text,
        reused_from text,
        load1_at_start real not null,
        free_gb_at_start real not null,
        log_path text not null,
        orphans_killed integer not null default 0,
        priority text
      );
      create table if not exists meta (
        key text primary key,
        value text not null
      );
    `),
    );
    retryBusy(() => this.addRunsPriority());
    retryBusy(() => this.pruneIfDue(options.now ?? Date.now()));
  }

  /** Ledgers created before `runs.priority` existed get the column added in place. */
  private addRunsPriority(): void {
    const columns = this.db.prepare("PRAGMA table_info(runs)").all();
    if (columns.some((row) => stringField(row, "name") === "priority")) return;
    this.db.exec("alter table runs add column priority text");
  }

  close(): void {
    this.db.close();
  }

  journalMode(): string {
    const row = this.db.prepare("PRAGMA journal_mode").get();
    return row ? stringField(row, "journal_mode") : "";
  }

  recordResult(record: ResultRecord): void {
    this.db
      .prepare(
        `insert into results (
          repo, tree, argv, subdir, setup, env, scope, outcome, exit_code,
          duration_ms, at, log_path, caller, caller_ref, label, commit_sha
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict (repo, tree, argv, subdir, setup, env, scope) do update set
          outcome=excluded.outcome,
          exit_code=excluded.exit_code,
          duration_ms=excluded.duration_ms,
          at=excluded.at,
          log_path=excluded.log_path,
          caller=excluded.caller,
          caller_ref=excluded.caller_ref,
          label=excluded.label,
          commit_sha=excluded.commit_sha
        where excluded.at >= results.at`,
      )
      .run(
        record.repo,
        record.tree,
        JSON.stringify(record.argv),
        record.subdir,
        record.setup,
        record.env,
        record.scope,
        record.outcome,
        record.exitCode,
        record.durationMs,
        record.at,
        record.logPath,
        record.caller,
        record.callerRef ?? null,
        record.label ?? null,
        record.commitSha ?? null,
      );
  }

  findFreshPass(args: {
    key: LedgerKey;
    maxAgeMs: number;
    now?: number;
  }): ResultRecord | undefined {
    const row = this.db
      .prepare(
        `select * from results
         where repo=? and tree=? and argv=? and subdir=? and setup=? and env=? and scope=?
           and outcome='pass' and at>=?`,
      )
      .get(
        args.key.repo,
        args.key.tree,
        JSON.stringify(args.key.argv),
        args.key.subdir,
        args.key.setup,
        args.key.env,
        args.key.scope,
        (args.now ?? Date.now()) - args.maxAgeMs,
      );
    return row ? resultFromRow(row) : undefined;
  }

  recordRun(record: RunRecord): void {
    this.db
      .prepare(
        `insert into runs (
          id, label, caller, caller_ref, cwd, argv, groups, queued_at,
          started_at, ended_at, wait_ms, exit_code, outcome, overlapped,
          rerun_of, reused_from, load1_at_start, free_gb_at_start, log_path,
          orphans_killed, priority
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict (id) do update set
          label=excluded.label,
          caller=excluded.caller,
          caller_ref=excluded.caller_ref,
          cwd=excluded.cwd,
          argv=excluded.argv,
          groups=excluded.groups,
          queued_at=excluded.queued_at,
          started_at=excluded.started_at,
          ended_at=excluded.ended_at,
          wait_ms=excluded.wait_ms,
          exit_code=excluded.exit_code,
          outcome=excluded.outcome,
          overlapped=excluded.overlapped,
          rerun_of=excluded.rerun_of,
          reused_from=excluded.reused_from,
          load1_at_start=excluded.load1_at_start,
          free_gb_at_start=excluded.free_gb_at_start,
          log_path=excluded.log_path,
          orphans_killed=excluded.orphans_killed,
          priority=excluded.priority`,
      )
      .run(
        record.id,
        record.label,
        record.caller,
        record.callerRef ?? null,
        record.cwd,
        JSON.stringify(record.argv),
        JSON.stringify(record.groups),
        record.queuedAt,
        record.startedAt,
        record.endedAt,
        record.waitMs,
        record.exitCode,
        record.outcome,
        JSON.stringify(record.overlapped),
        record.rerunOf ?? null,
        record.reusedFrom ?? null,
        record.load1AtStart,
        record.freeGbAtStart,
        record.logPath,
        record.orphansKilled,
        record.priority ?? null,
      );
  }

  report(args: { since: number }): LedgerReport {
    const rows = this.db
      .prepare(
        "select groups, wait_ms, outcome, orphans_killed from runs where ended_at >= ?",
      )
      .all(args.since);
    let contendedBrowser = 0;
    let contendedNonBrowser = 0;
    let leaseKills = 0;
    let orphanKills = 0;
    let runsSavedByReuse = 0;
    const waits: number[] = [];
    for (const row of rows) {
      const groups = stringArray(stringField(row, "groups"), "groups");
      const outcome = stringField(row, "outcome");
      if (outcome === "contended") {
        if (groups.includes("browser")) contendedBrowser++;
        else contendedNonBrowser++;
      }
      if (outcome === "lease-killed") leaseKills++;
      if (outcome === "reused") runsSavedByReuse++;
      orphanKills += numberField(row, "orphans_killed");
      if (groups.length && outcome !== "reused" && outcome !== "bypassed")
        waits.push(numberField(row, "wait_ms"));
    }
    return {
      contendedBrowser,
      contendedNonBrowser,
      waitP50Ms: percentile(waits, 0.5),
      waitP95Ms: percentile(waits, 0.95),
      leaseKills,
      orphanKills,
      runsSavedByReuse,
    };
  }

  resultCount(): number {
    return rowCount(
      this.db.prepare("select count(*) as count from results").get(),
    );
  }

  runCount(): number {
    return rowCount(
      this.db.prepare("select count(*) as count from runs").get(),
    );
  }

  prune(args: { now?: number; maxAgeMs?: number } = {}): PruneResult {
    const cutoff = (args.now ?? Date.now()) - (args.maxAgeMs ?? THIRTY_DAYS_MS);
    const resultLogs = this.db
      .prepare("select log_path from results where at < ?")
      .all(cutoff)
      .map((row) => stringField(row, "log_path"));
    const runLogs = this.db
      .prepare("select log_path from runs where ended_at < ?")
      .all(cutoff)
      .map((row) => stringField(row, "log_path"));
    const resultsDeleted = changes(
      this.db.prepare("delete from results where at < ?").run(cutoff).changes,
    );
    const runsDeleted = changes(
      this.db.prepare("delete from runs where ended_at < ?").run(cutoff)
        .changes,
    );
    let logsDeleted = 0;
    for (const file of new Set([...resultLogs, ...runLogs])) {
      if (!this.isManagedLog(file)) continue;
      try {
        rmSync(file, { force: true });
        logsDeleted++;
      } catch {
        // Best effort: a missing or unreadable log never blocks pruning rows.
      }
    }
    return { resultsDeleted, runsDeleted, logsDeleted };
  }

  private isManagedLog(path: string): boolean {
    const absolute = resolve(path);
    return (
      absolute === this.logsRoot ||
      absolute.startsWith(`${this.logsRoot}${sep}`)
    );
  }

  private pruneIfDue(now: number): void {
    const row = this.db
      .prepare("select value from meta where key=?")
      .get(LAST_PRUNE_KEY);
    const last = row ? Number(stringField(row, "value")) : 0;
    if (Number.isFinite(last) && now - last < ONE_DAY_MS) return;
    this.prune({ now });
    this.db
      .prepare(
        `insert into meta (key, value) values (?, ?)
         on conflict (key) do update set value=excluded.value`,
      )
      .run(LAST_PRUNE_KEY, String(now));
  }
}
