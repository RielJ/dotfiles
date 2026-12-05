/**
 * Run one test command in the requester's tree. Code only, no LLM.
 *
 * The command (and optional setup) runs in its own process group, so a
 * timeout or abort kills the whole tree. Output goes to <dir>/output.log.
 * The tree is fingerprinted at start and end to flag edits made during the run.
 */
import {
  type ChildProcess,
  execFile,
  execFileSync,
  spawn,
} from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { preservePipeExit } from "./pipe-exit.ts";

const exec = promisify(execFile);

export type RunStatus =
  | "passed"
  | "failed"
  | "timed out"
  | "setup failed"
  | "aborted";

export type RunSpec = {
  command: string;
  cwd: string;
  dir: string;
  timeoutMs: number;
  setup?: string;
  readyUrl?: string;
  setupTimeoutMs?: number;
  env?: Record<string, string>;
  /** Called with each process group the run starts (setup, then test). */
  onGroup?: (pgid: number) => void;
};

export type RunOutcome = {
  status: RunStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt: number;
  logPath: string;
  logTail: string;
  setupLogPath?: string;
  treeChanged: string[];
  /** Commit the run tested. Absent outside git or before the first commit. */
  tree?: TreeState;
  detail?: string;
  reusedFrom?: string;
};

/**
 * `clean` is true only when the tree matched `head` for the whole run:
 * clean at start and end, nothing changed during it, and HEAD did not move.
 */
export type TreeState = { head: string; clean: boolean };

export type RunHandle = { done: Promise<RunOutcome>; abort: () => void };

/** Where a run in `dir` writes its command and setup output. */
export function runLogPaths(dir: string): { output: string; setup: string } {
  return { output: join(dir, "output.log"), setup: join(dir, "setup.log") };
}

export const LOG_TAIL_LINES = 60;
const KILL_GRACE_MS = 3_000;
const SETUP_GRACE_MS = 3_000;
const HASH_SIZE_CAP = 50 * 1024 * 1024;

export type TreeFingerprint = Map<string, string>;

/** Hash every changed or untracked file. null when cwd is not a git tree. */
export async function fingerprintTree(
  cwd: string,
): Promise<TreeFingerprint | null> {
  let stdout: string;
  try {
    ({ stdout } = await exec(
      "git",
      ["-C", cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
    ));
  } catch {
    return null;
  }
  const { stdout: top } = await exec("git", [
    "-C",
    cwd,
    "rev-parse",
    "--show-toplevel",
  ]);
  const root = top.trim();
  const prints: TreeFingerprint = new Map();
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (code[0] === "R" || code[0] === "C") i++; // skip the rename source
    prints.set(file, `${code}:${await hashFile(join(root, file))}`);
  }
  return prints;
}

async function headOf(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await exec("git", ["-C", cwd, "rev-parse", "HEAD"], {
      timeout: 10_000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function runTreeState(
  headBefore: string | null,
  headAfter: string | null,
  before: TreeFingerprint | null,
  after: TreeFingerprint | null,
): TreeState | undefined {
  if (!headBefore || !before || !after) return undefined;
  return {
    head: headBefore,
    clean: before.size === 0 && after.size === 0 && headBefore === headAfter,
  };
}

/**
 * HEAD, the cwd's path inside its worktree, and whether `git status
 * --porcelain` (untracked files included) is empty. null outside git or
 * before the first commit. Synchronous: the coordinator checks it on submit.
 */
export function currentTree(
  cwd: string,
): { head: string; subdir: string; clean: boolean } | null {
  const git = (args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 10_000,
    });
  try {
    const [head = "", subdir = ""] = git([
      "rev-parse",
      "HEAD",
      "--show-prefix",
    ]).split("\n");
    if (!head) return null;
    const status = git([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    return { head, subdir, clean: status.length === 0 };
  } catch {
    return null;
  }
}

async function hashFile(path: string): Promise<string> {
  try {
    const st = statSync(path);
    if (!st.isFile()) return "not-a-file";
    if (st.size > HASH_SIZE_CAP) return `big:${st.size}:${st.mtimeMs}`;
    return createHash("sha256")
      .update(await readFile(path))
      .digest("hex")
      .slice(0, 16);
  } catch {
    return "missing";
  }
}

export function diffFingerprints(
  a: TreeFingerprint | null,
  b: TreeFingerprint | null,
): string[] {
  if (!a || !b) return [];
  const changed = new Set<string>();
  for (const [file, print] of a) if (b.get(file) !== print) changed.add(file);
  for (const file of b.keys()) if (!a.has(file)) changed.add(file);
  return [...changed].sort();
}

export function tailLines(text: string, lines = LOG_TAIL_LINES): string {
  const all = text.replace(/\s+$/, "").split("\n");
  return all.slice(-lines).join("\n");
}

function readTail(path: string): string {
  try {
    const st = statSync(path);
    const start = Math.max(0, st.size - 256 * 1024);
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(st.size - start);
      readSync(fd, buf, 0, buf.length, start);
      return tailLines(buf.toString("utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function spawnGroup(
  command: string,
  cwd: string,
  logPath: string,
  env: Record<string, string>,
) {
  const fd = openSync(logPath, "a");
  try {
    return spawn("bash", ["-c", command], {
      cwd,
      detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, ...env },
    });
  } finally {
    closeSync(fd);
  }
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // group already gone
  }
}

/** SIGTERM the group, SIGKILL after a grace period, resolve when the leader exits. */
function stopGroup(
  child: ChildProcess,
  exited: Promise<number | null>,
): Promise<void> {
  killGroup(child, "SIGTERM");
  const timer = setTimeout(() => killGroup(child, "SIGKILL"), KILL_GRACE_MS);
  return exited.then(() => {
    clearTimeout(timer);
    killGroup(child, "SIGKILL"); // stragglers that ignored SIGTERM
  });
}

function exitOf(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null)
      resolve(child.exitCode);
    else child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
}

async function waitReady(
  url: string | undefined,
  exited: Promise<number | null>,
  timeoutMs: number,
  aborted: () => boolean,
): Promise<{ ok: boolean; detail: string }> {
  let exitCode: number | null | undefined;
  void exited.then((c) => (exitCode = c));
  if (!url) {
    await new Promise((r) => setTimeout(r, SETUP_GRACE_MS));
    if (exitCode === undefined || exitCode === 0)
      return { ok: true, detail: "" };
    return { ok: false, detail: `setup exited ${exitCode}` };
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !aborted()) {
    if (exitCode !== undefined)
      return {
        ok: false,
        detail: `setup exited ${exitCode} before ${url} answered`,
      };
    try {
      await fetch(url, { signal: AbortSignal.timeout(2_000) });
      return { ok: true, detail: "" };
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return {
    ok: false,
    detail: `${url} did not answer within ${Math.round(timeoutMs / 1000)} s`,
  };
}

export function startRun(spec: RunSpec): RunHandle {
  mkdirSync(spec.dir, { recursive: true });
  const paths = runLogPaths(spec.dir);
  const logPath = paths.output;
  const setupLogPath = spec.setup ? paths.setup : undefined;
  const env = { PI_TEST_RUNNER: "1", ...spec.env };
  let abortRequested = false;
  let abortNow: () => void = () => {};

  const done = (async (): Promise<RunOutcome> => {
    const startedAt = Date.now();
    const headBefore = await headOf(spec.cwd);
    const before = await fingerprintTree(spec.cwd);
    let setupChild: ChildProcess | undefined;
    let setupExit: Promise<number | null> | undefined;
    const finish = async (
      status: RunStatus,
      exitCode: number | null,
      detail?: string,
    ): Promise<RunOutcome> => {
      if (setupChild && setupExit) await stopGroup(setupChild, setupExit);
      const after = await fingerprintTree(spec.cwd);
      const headAfter = await headOf(spec.cwd);
      return {
        status,
        exitCode,
        startedAt,
        endedAt: Date.now(),
        logPath,
        logTail: readTail(logPath),
        setupLogPath,
        treeChanged: diffFingerprints(before, after),
        tree: runTreeState(headBefore, headAfter, before, after),
        detail,
      };
    };

    if (spec.setup && setupLogPath) {
      setupChild = spawnGroup(spec.setup, spec.cwd, setupLogPath, env);
      if (setupChild.pid) spec.onGroup?.(setupChild.pid);
      setupExit = exitOf(setupChild);
      const ready = await waitReady(
        spec.readyUrl,
        setupExit,
        spec.setupTimeoutMs ?? 60_000,
        () => abortRequested,
      );
      if (abortRequested) return finish("aborted", null);
      if (!ready.ok) return finish("setup failed", null, ready.detail);
    }
    if (abortRequested) return finish("aborted", null);

    const child = spawnGroup(
      preservePipeExit(spec.command),
      spec.cwd,
      logPath,
      env,
    );
    if (child.pid) spec.onGroup?.(child.pid);
    const exited = exitOf(child);
    let reason: "timeout" | "abort" | null = null;
    const stop = (why: "timeout" | "abort") => {
      if (reason) return;
      reason = why;
      void stopGroup(child, exited);
    };
    abortNow = () => stop("abort");
    const timer = setTimeout(() => stop("timeout"), spec.timeoutMs);
    const code = await exited;
    clearTimeout(timer);
    killGroup(child, "SIGKILL"); // background jobs the command left behind
    if (reason === "timeout") {
      return finish(
        "timed out",
        code,
        `killed after ${Math.round(spec.timeoutMs / 1000)} s`,
      );
    }
    if (reason === "abort") return finish("aborted", code);
    return finish(code === 0 ? "passed" : "failed", code);
  })();

  return {
    done,
    abort: () => {
      abortRequested = true;
      abortNow();
    },
  };
}

/** Exposed for tests: read an output log as the runner reports it. */
export function readLog(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
