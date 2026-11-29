/**
 * Thin IO for /idle: heartbeat files, ps/tmux/lsof/stat probes, liveness,
 * and signals. Parsing and decisions live in logic.ts.
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  buildInstances,
  type Heartbeat,
  type Instance,
  isPiCommand,
  orphanHeartbeatPids,
  parseHeartbeat,
  parseLsofCwd,
  parsePsOutput,
  parseTmuxPanes,
} from "./logic.ts";

export function instancesDir(): string {
  return (
    process.env.PI_IDLE_STATE_DIR ??
    join(homedir(), ".pi", "agent", "state", "instances")
  );
}

export function heartbeatPath(pid: number, dir = instancesDir()): string {
  return join(dir, `${pid}.json`);
}

/** Atomic write: tmp file in the same directory, then rename. */
export function writeHeartbeat(
  heartbeat: Heartbeat,
  dir = instancesDir(),
): void {
  mkdirSync(dir, { recursive: true });
  const target = heartbeatPath(heartbeat.pid, dir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(heartbeat, null, 2)}\n`);
  renameSync(tmp, target);
}

export function removeHeartbeat(pid: number, dir = instancesDir()): void {
  try {
    unlinkSync(heartbeatPath(pid, dir));
  } catch {
    // Already gone.
  }
}

export function readHeartbeats(dir = instancesDir()): Map<number, Heartbeat> {
  const heartbeats = new Map<number, Heartbeat>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return heartbeats;
  }
  for (const name of names) {
    const match = /^(\d+)\.json$/.exec(name);
    if (!match) continue;
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue;
    }
    const heartbeat = parseHeartbeat(text);
    if (heartbeat && heartbeat.pid === Number(match[1]))
      heartbeats.set(heartbeat.pid, heartbeat);
  }
  return heartbeats;
}

function run(
  file: string,
  args: string[],
  timeoutMs = 3000,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    return execFileSync(file, args, {
      encoding: "utf8",
      env,
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

/**
 * Alive and still pi. `kill(pid, 0)` alone is not enough because pids are
 * reused; the command line must also look like pi.
 */
export function isLivePi(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const command = run("ps", ["-o", "command=", "-p", String(pid)]);
  return command !== undefined && isPiCommand(command);
}

/** Resolve `session:window` for a tmux pane id once. */
export function resolveTmuxTarget(
  pane: string | undefined,
): string | undefined {
  if (!pane) return undefined;
  const out = run("tmux", [
    "display-message",
    "-p",
    "-t",
    pane,
    "#{session_name}:#{window_name}",
  ]);
  const target = out?.trim();
  return target ? target : undefined;
}

/**
 * Panes from the default tmux server plus the server this pi runs in, when
 * that differs (`tmux -L other`). The subagents' `_pi-agents` session lives on
 * the default server. tty names are unique machine-wide, so merging is safe.
 */
function listTmuxPanesOutput(): string {
  const args = [
    "list-panes",
    "-a",
    "-F",
    "#{pane_tty}\t#{session_name}:#{window_name}\t#{pane_id}",
  ];
  const { TMUX: currentServer, ...withoutTmux } = process.env;
  const fromDefault = run("tmux", args, 3000, withoutTmux) ?? "";
  if (!currentServer) return fromDefault;
  return `${fromDefault}\n${run("tmux", args) ?? ""}`;
}

export interface ListResult {
  instances: Instance[];
  /** Stale heartbeat files removed during this listing. */
  cleaned: number[];
}

/** Snapshot all pi processes, join heartbeats, and clean heartbeats of dead pids. */
export function listInstances(
  options: { dir?: string; now?: number } = {},
): ListResult {
  const dir = options.dir ?? instancesDir();
  const now = options.now ?? Date.now();
  const ps = parsePsOutput(
    run("ps", ["-axo", "pid=,tty=,%cpu=,rss=,command="]) ?? "",
  );
  const heartbeats = readHeartbeats(dir);

  const cleaned: number[] = [];
  for (const pid of orphanHeartbeatPids(heartbeats, ps)) {
    heartbeats.delete(pid);
    if (isLivePi(pid)) continue; // Started after the ps snapshot; leave its file alone.
    removeHeartbeat(pid, dir);
    cleaned.push(pid);
  }

  const piRows = ps.filter((row) => isPiCommand(row.command));
  const panes = parseTmuxPanes(listTmuxPanesOutput());

  const ttyAtimes = new Map<string, number>();
  const estimatePids: number[] = [];
  for (const row of piRows) {
    if (heartbeats.has(row.pid)) continue;
    estimatePids.push(row.pid);
    if (!row.tty) continue;
    try {
      ttyAtimes.set(row.tty, statSync(`/dev/${row.tty}`).atimeMs);
    } catch {
      // tty vanished; idle stays unknown.
    }
  }
  const cwds =
    estimatePids.length > 0
      ? parseLsofCwd(
          run("lsof", [
            "-a",
            "-d",
            "cwd",
            "-p",
            estimatePids.join(","),
            "-Fpn",
          ]) ?? "",
        )
      : new Map<number, string>();

  return {
    instances: buildInstances({
      ps: piRows,
      heartbeats,
      panes,
      ttyAtimes,
      cwds,
      now,
    }),
    cleaned,
  };
}

export interface CloseResult {
  exited: number[];
  survivors: number[];
  /** Pids that were no longer pi when we were about to signal them. */
  skipped: number[];
  errors: { pid: number; message: string }[];
}

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** SIGTERM each pid, wait up to `waitMs` for exit. Never escalates to SIGKILL. */
export async function closeInstances(
  pids: number[],
  waitMs = 3000,
): Promise<CloseResult> {
  const result: CloseResult = {
    exited: [],
    survivors: [],
    skipped: [],
    errors: [],
  };
  const signalled: number[] = [];
  for (const pid of pids) {
    if (pid === process.pid || !isLivePi(pid)) {
      result.skipped.push(pid);
      continue;
    }
    try {
      process.kill(pid, "SIGTERM");
      signalled.push(pid);
    } catch (error) {
      result.errors.push({ pid, message: (error as Error).message });
    }
  }
  const deadline = Date.now() + waitMs;
  let pending = signalled;
  while (pending.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    pending = pending.filter((pid) => !isGone(pid));
  }
  result.survivors = pending;
  result.exited = signalled.filter((pid) => !pending.includes(pid));
  return result;
}
