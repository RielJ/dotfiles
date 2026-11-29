/**
 * Pure logic for /idle: heartbeat schema, duration parsing, ps/tmux/lsof
 * output parsing, joining processes with heartbeats, idle time, eligibility,
 * and table formatting. No IO here; see system.ts and heartbeat.ts.
 */
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export const HEARTBEAT_VERSION = 1;
export const DEFAULT_THRESHOLD_MS = 8 * 60 * 60 * 1000;
/** Estimate instances above this CPU percentage may be busy and are never eligible. */
export const CPU_BUSY_THRESHOLD = 5;

export const HeartbeatSchema = Type.Object({
  version: Type.Literal(HEARTBEAT_VERSION),
  pid: Type.Integer({ minimum: 1 }),
  cwd: Type.String(),
  sessionFile: Type.Optional(Type.String()),
  sessionName: Type.Optional(Type.String()),
  tmuxPane: Type.Optional(Type.String()),
  tmuxTarget: Type.Optional(Type.String()),
  startedAt: Type.Number(),
  lastInputAt: Type.Optional(Type.Number()),
  lastTurnEndAt: Type.Optional(Type.Number()),
  busy: Type.Boolean(),
  isSubagent: Type.Boolean(),
  hasDraft: Type.Optional(Type.Boolean()),
  updatedAt: Type.Number(),
});
export type Heartbeat = Static<typeof HeartbeatSchema>;

/** Parse heartbeat file text. Returns undefined for corrupt or foreign data. */
export function parseHeartbeat(text: string): Heartbeat | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  return Value.Check(HeartbeatSchema, raw) ? raw : undefined;
}

// ---------------------------------------------------------------------------
// Durations

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

export type DurationParse =
  | { ok: true; ms: number }
  | { ok: false; error: string };

/**
 * Parse `30m`, `2h`, `1d`, `1h30m`, `1.5h`. A unit is required: a bare `30`
 * is rejected because minutes and hours are both plausible readings.
 */
export function parseDuration(input: string): DurationParse {
  const text = input.trim().toLowerCase();
  if (!/^(\d+(\.\d+)?[smhdw])+$/.test(text)) {
    return {
      ok: false,
      error: `Invalid duration "${input}". Use a number with a unit: 30m, 2h, 1d, 1h30m.`,
    };
  }
  let ms = 0;
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)([smhdw])/g)) {
    ms += Number(match[1]) * (UNIT_MS[match[2]] ?? 0);
  }
  if (ms <= 0)
    return { ok: false, error: `Duration must be positive: "${input}".` };
  return { ok: true, ms: Math.round(ms) };
}

/** Compact human duration: `45s`, `12m`, `3h05m`, `2d04h`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, "0")}m`;
  const d = Math.floor(h / 24);
  return `${d}d${String(h % 24).padStart(2, "0")}h`;
}

// ---------------------------------------------------------------------------
// ps / tmux / lsof parsing

export interface PsRow {
  pid: number;
  /** Bare tty name like `ttys004`, or undefined for `??`. */
  tty: string | undefined;
  cpu: number;
  rssKb: number;
  command: string;
}

/** Parse `ps -axo pid=,tty=,%cpu=,rss=,command=` output. */
export function parsePsOutput(output: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s(.*)$/.exec(line);
    if (!match) continue;
    const tty =
      match[2] === "??" || match[2] === "?" || match[2] === "-"
        ? undefined
        : match[2];
    rows.push({
      pid: Number(match[1]),
      tty,
      cpu: Number(match[3]),
      rssKb: Number(match[4]),
      command: match[5],
    });
  }
  return rows;
}

function basename(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

/**
 * Whether a ps command line is a pi process. pi sets its process title to
 * `pi` (ps shows `pi` plus padding). Also accept the unrenamed form
 * `node .../pi-coding-agent/dist/...` and a `pi` binary path.
 * Rejects shells and searches that merely mention pi (`rg pi-coding-agent`).
 */
export function isPiCommand(command: string): boolean {
  const tokens = command.trim().split(/\s+/);
  const first = tokens[0];
  if (!first) return false;
  if (basename(first) === "pi") return true;
  const runtime = basename(first);
  if (runtime === "node" || runtime === "bun" || runtime === "tsx") {
    const script = tokens[1] ?? "";
    return /pi-coding-agent\/dist\//.test(script) || basename(script) === "pi";
  }
  return false;
}

export interface TmuxPane {
  tty: string;
  target: string;
  paneId: string;
}

/** Parse `tmux list-panes -a -F '#{pane_tty}\t#{session_name}:#{window_name}\t#{pane_id}'`. */
export function parseTmuxPanes(output: string): Map<string, TmuxPane> {
  const byTty = new Map<string, TmuxPane>();
  for (const line of output.split("\n")) {
    const [ttyPath, target, paneId] = line.split("\t");
    if (!ttyPath || !target) continue;
    const tty = basename(ttyPath.trim());
    byTty.set(tty, { tty, target, paneId: paneId?.trim() ?? "" });
  }
  return byTty;
}

/** Parse `lsof -a -d cwd -p <pids> -Fpn` output into pid -> cwd. */
export function parseLsofCwd(output: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== undefined)
      cwds.set(pid, line.slice(1));
  }
  return cwds;
}

// ---------------------------------------------------------------------------
// Instances

interface InstanceBase {
  pid: number;
  tty: string | undefined;
  cpu: number;
  rssKb: number;
  tmuxTarget: string | undefined;
  cwd: string | undefined;
  /** Undefined when no idle signal exists (no heartbeat input and no tty). */
  idleMs: number | undefined;
}

export type Instance =
  | (InstanceBase & { source: "heartbeat"; heartbeat: Heartbeat })
  | (InstanceBase & { source: "estimate"; isSubagentGuess: boolean });

/** Idle time from a heartbeat: now − the latest of input, turn end, and start. */
export function heartbeatIdleMs(heartbeat: Heartbeat, now: number): number {
  const last = Math.max(
    heartbeat.startedAt,
    heartbeat.lastInputAt ?? 0,
    heartbeat.lastTurnEndAt ?? 0,
  );
  return Math.max(0, now - last);
}

/** tmux session used by the subagents extension for child pi windows. */
export const SUBAGENT_TMUX_SESSION = "_pi-agents";

export interface BuildInput {
  ps: PsRow[];
  heartbeats: Map<number, Heartbeat>;
  panes: Map<string, TmuxPane>;
  /** tty name -> last access (input) time in ms. */
  ttyAtimes: Map<string, number>;
  cwds: Map<number, string>;
  now: number;
}

/** Join pi processes with heartbeats. Heartbeats without a pi process are dropped. */
export function buildInstances(input: BuildInput): Instance[] {
  const instances: Instance[] = [];
  for (const row of input.ps) {
    if (!isPiCommand(row.command)) continue;
    const pane = row.tty ? input.panes.get(row.tty) : undefined;
    const heartbeat = input.heartbeats.get(row.pid);
    if (heartbeat) {
      instances.push({
        source: "heartbeat",
        heartbeat,
        pid: row.pid,
        tty: row.tty,
        cpu: row.cpu,
        rssKb: row.rssKb,
        // The live pane map wins: window names change after the heartbeat resolved them.
        tmuxTarget: pane?.target ?? heartbeat.tmuxTarget,
        cwd: heartbeat.cwd,
        idleMs: heartbeatIdleMs(heartbeat, input.now),
      });
      continue;
    }
    const atime = row.tty ? input.ttyAtimes.get(row.tty) : undefined;
    const target = pane?.target;
    instances.push({
      source: "estimate",
      isSubagentGuess: target?.startsWith(`${SUBAGENT_TMUX_SESSION}:`) ?? false,
      pid: row.pid,
      tty: row.tty,
      cpu: row.cpu,
      rssKb: row.rssKb,
      tmuxTarget: target,
      cwd: input.cwds.get(row.pid),
      idleMs: atime === undefined ? undefined : Math.max(0, input.now - atime),
    });
  }
  return instances.sort((a, b) => (b.idleMs ?? -1) - (a.idleMs ?? -1));
}

/** Heartbeat pids with no live pi process. The caller re-checks liveness before deleting. */
export function orphanHeartbeatPids(
  heartbeats: Map<number, Heartbeat>,
  ps: PsRow[],
): number[] {
  const live = new Set(
    ps.filter((row) => isPiCommand(row.command)).map((row) => row.pid),
  );
  return [...heartbeats.keys()].filter((pid) => !live.has(pid));
}

// ---------------------------------------------------------------------------
// Eligibility

export type IneligibleReason = "self" | "busy" | "subagent" | "cpu";

export const INELIGIBLE_LABEL: Record<IneligibleReason, string> = {
  self: "this pi",
  busy: "busy",
  subagent: "subagent",
  cpu: "cpu>5%",
};

/** Why an instance can never be closed by /idle, or undefined when it can. */
export function ineligibleReason(
  instance: Instance,
  selfPid: number,
): IneligibleReason | undefined {
  if (instance.pid === selfPid) return "self";
  switch (instance.source) {
    case "heartbeat":
      if (instance.heartbeat.isSubagent) return "subagent";
      if (instance.heartbeat.busy) return "busy";
      return undefined;
    case "estimate":
      if (instance.isSubagentGuess) return "subagent";
      if (instance.cpu > CPU_BUSY_THRESHOLD) return "cpu";
      return undefined;
    default: {
      const _exhaustive: never = instance;
      return _exhaustive;
    }
  }
}

/** Eligible and idle at least `thresholdMs`. Unknown idle time never qualifies. */
export function isAutoSelected(
  instance: Instance,
  selfPid: number,
  thresholdMs: number,
): boolean {
  if (ineligibleReason(instance, selfPid) !== undefined) return false;
  return instance.idleMs !== undefined && instance.idleMs >= thresholdMs;
}

// ---------------------------------------------------------------------------
// Formatting

export function stateLabel(instance: Instance): string {
  switch (instance.source) {
    case "heartbeat":
      return instance.heartbeat.busy ? "busy" : "idle";
    case "estimate":
      return instance.cpu > CPU_BUSY_THRESHOLD ? "estimate?" : "estimate";
    default: {
      const _exhaustive: never = instance;
      return _exhaustive;
    }
  }
}

export function whereLabel(instance: Instance): string {
  return instance.tmuxTarget ?? instance.cwd ?? instance.tty ?? "?";
}

export function nameLabel(instance: Instance): string {
  if (instance.source === "heartbeat" && instance.heartbeat.sessionName)
    return instance.heartbeat.sessionName;
  return instance.cwd ? basename(instance.cwd) : "-";
}

export function formatRss(rssKb: number): string {
  const mb = rssKb / 1024;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)}G` : `${Math.round(mb)}M`;
}

export function hasDraft(instance: Instance): boolean {
  return (
    instance.source === "heartbeat" && instance.heartbeat.hasDraft === true
  );
}

function truncate(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, width - 1)}…`;
}

/** One table row, without a selection marker. */
export function formatRow(instance: Instance, selfPid: number): string {
  const reason = ineligibleReason(instance, selfPid);
  const notes: string[] = [];
  if (reason) notes.push(`[${INELIGIBLE_LABEL[reason]}]`);
  if (hasDraft(instance)) notes.push("[draft]");
  return [
    String(instance.pid).padStart(6),
    truncate(whereLabel(instance), 32).padEnd(32),
    (instance.idleMs === undefined
      ? "?"
      : formatDuration(instance.idleMs)
    ).padStart(7),
    stateLabel(instance).padEnd(9),
    formatRss(instance.rssKb).padStart(6),
    truncate(nameLabel(instance), 28),
    ...notes,
  ].join("  ");
}

export function formatTable(instances: Instance[], selfPid: number): string {
  if (instances.length === 0) return "No running pi instances found.";
  const header = [
    "   PID",
    "WHERE".padEnd(32),
    "   IDLE",
    "STATE".padEnd(9),
    "   RSS",
    "NAME",
  ].join("  ");
  return [
    header,
    ...instances.map((instance) => formatRow(instance, selfPid)),
  ].join("\n");
}

/** How to bring a closed instance back. */
export function resumeHint(instance: Instance): string {
  if (instance.cwd)
    return `cd ${JSON.stringify(instance.cwd)} && pi -c   (or /resume inside pi)`;
  return "pi -c in its old directory, or /resume inside pi";
}
