/**
 * Coordinator state on disk, shared by every pi session on this machine:
 *   history.jsonl   one line per finished routed run (and timed direct runs)
 *   durations.json  last duration per repo + resolved command
 *   verdicts.json   consult verdict cache per repo + resolved command
 *   queue-<session>.json  each session's queue, for /tests and crash review
 * Writes that read-modify-write go through the lock mutex.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { isStale, withMutex } from "./locks.ts";
import { stateRoot } from "./rules.ts";

export const HISTORY_CAP = 5_000;

export type HistoryEntry = {
  requestId: string;
  sessionId: string;
  repo: string | null;
  cwd: string;
  command: string;
  key: string;
  groups: string[];
  classifiedBy: "rule" | "consult" | "cache" | "unknown" | "direct";
  status: string;
  startedAt: number;
  endedAt: number;
  /** Routed runs in a git tree only; direct runs and old lines lack them. */
  head?: string;
  /** The tree matched `head` for the whole run (see runner TreeState). */
  clean?: boolean;
  /** cwd relative to its worktree root, as `git rev-parse --show-prefix`. */
  subdir?: string;
  scriptsHash?: string;
  setup?: string;
};

export type PassQuery = Required<
  Pick<HistoryEntry, "head" | "subdir" | "scriptsHash" | "key">
> & {
  repo: string;
  setup: string | undefined;
  /** Oldest acceptable endedAt. */
  since: number;
};

/** Newest clean PASS that tested exactly this command at this commit, if any. */
export function findReusablePass(q: PassQuery): HistoryEntry | undefined {
  const history = readHistory();
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (
      h.status === "passed" &&
      h.clean === true &&
      h.endedAt >= q.since &&
      h.head === q.head &&
      h.repo === q.repo &&
      h.key === q.key &&
      h.subdir === q.subdir &&
      h.scriptsHash === q.scriptsHash &&
      (h.setup ?? "") === (q.setup ?? "")
    )
      return h;
  }
  return undefined;
}

export type Verdict = {
  groups: string[] | "unknown";
  scriptsHash: string;
  at: number;
  reason: string;
};

function path(name: string): string {
  return join(stateRoot(), name);
}

export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function durationKey(repo: string | null, key: string): string {
  return `${repo ?? "-"}|${key}`;
}

export function readHistory(): HistoryEntry[] {
  const file = path("history.jsonl");
  if (!existsSync(file)) return [];
  const out: HistoryEntry[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as HistoryEntry);
    } catch {
      // a torn line from a crash; skip it
    }
  }
  return out;
}

/** Append a run, update its duration, trim history past the cap. */
export function recordRun(entry: HistoryEntry): void {
  withMutex(() => {
    const file = path("history.jsonl");
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (lines.length > HISTORY_CAP) {
      writeFileSync(`${file}.tmp`, `${lines.slice(-HISTORY_CAP).join("\n")}\n`);
      renameSync(`${file}.tmp`, file);
    }
    if (entry.status === "passed" || entry.status === "failed") {
      const dfile = path("durations.json");
      const durations = readJson<Record<string, number>>(dfile, {});
      durations[durationKey(entry.repo, entry.key)] =
        entry.endedAt - entry.startedAt;
      writeJsonAtomic(dfile, durations);
    }
  });
}

export function lookupDuration(
  repo: string | null,
  key: string,
): number | undefined {
  return readJson<Record<string, number>>(path("durations.json"), {})[
    durationKey(repo, key)
  ];
}

export function readVerdict(
  repo: string | null,
  key: string,
): Verdict | undefined {
  return readJson<Record<string, Verdict>>(path("verdicts.json"), {})[
    durationKey(repo, key)
  ];
}

export function writeVerdict(
  repo: string | null,
  key: string,
  verdict: Verdict,
): void {
  withMutex(() => {
    const file = path("verdicts.json");
    const all = readJson<Record<string, Verdict>>(file, {});
    all[durationKey(repo, key)] = verdict;
    writeJsonAtomic(file, all);
  });
}

export function clearVerdicts(): void {
  withMutex(() => writeJsonAtomic(path("verdicts.json"), {}));
}

export type QueueFile<R> = {
  sessionId: string;
  pid: number;
  startTime: string;
  updatedAt: number;
  ended: boolean;
  requests: R[];
};

export function queuePath(sessionId: string): string {
  return path(`queue-${sessionId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
}

/** Every session's queue file, with `live` false when its process is gone. */
export function listQueues<R>(): Array<QueueFile<R> & { live: boolean }> {
  let names: string[];
  try {
    names = readdirSync(stateRoot());
  } catch {
    return [];
  }
  const out: Array<QueueFile<R> & { live: boolean }> = [];
  for (const name of names) {
    if (!/^queue-.*\.json$/.test(name)) continue;
    const q = readJson<QueueFile<R> | null>(path(name), null);
    if (!q) continue;
    out.push({ ...q, live: !q.ended && !isStale(q) });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Result dirs (output.log, result.json) are kept this long, then pruned. */
export const RESULTS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Delete result dirs under `root` not touched for `maxAgeMs`. Reuse only looks
 * back 30 minutes, so a week leaves logs for review without unbounded growth.
 * Best effort: anything unreadable is skipped.
 */
export function pruneResults(
  root: string,
  opts: { maxAgeMs?: number; now?: number } = {},
): void {
  const cutoff =
    (opts.now ?? Date.now()) - (opts.maxAgeMs ?? RESULTS_MAX_AGE_MS);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(root, name);
    try {
      const st = statSync(path);
      if (st.isDirectory() && st.mtimeMs < cutoff)
        rmSync(path, { recursive: true, force: true });
    } catch {
      // vanished or unreadable
    }
  }
}
