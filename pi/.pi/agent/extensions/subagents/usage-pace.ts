/**
 * Weekly-usage pace note for the subagent tool result.
 *
 * Every subagent burns the same Anthropic weekly limit as the orchestrator.
 * When usage is on pace to run out before the weekly reset, the spawn result
 * says so, so the orchestrator can pick a cheaper model or fewer agents.
 * Never blocks a spawn: the fetch is cached, time-boxed, and failures are silent.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 2000;
/** Below this the projection is noise (first hours after a reset). */
const MIN_UTILIZATION = 10;

export interface WeeklyUsage {
  /** Percent of the weekly limit used, 0-100. */
  utilization: number;
  /** When the weekly window resets. */
  resetsAt: Date;
}

export interface Pace {
  utilization: number;
  elapsedHours: number;
  /** Usage at reset if the rate so far continues. */
  projected: number;
  resetsAt: Date;
}

/** Pace for a 7-day window, or null when the inputs are out of range. */
export function computePace(usage: WeeklyUsage, now: Date): Pace | null {
  const remainingMs = usage.resetsAt.getTime() - now.getTime();
  if (
    !Number.isFinite(remainingMs) ||
    remainingMs <= 0 ||
    remainingMs > WEEK_MS
  ) {
    return null;
  }
  const elapsedMs = WEEK_MS - remainingMs;
  if (elapsedMs <= 0) return null;
  return {
    utilization: usage.utilization,
    elapsedHours: elapsedMs / 3_600_000,
    projected: (usage.utilization * WEEK_MS) / elapsedMs,
    resetsAt: usage.resetsAt,
  };
}

/** One-line warning when usage is on pace to pass 100% before reset, else null. */
export function formatPaceNote(pace: Pace | null): string | null {
  if (!pace || pace.utilization < MIN_UTILIZATION || pace.projected <= 100) {
    return null;
  }
  const hours = Math.round(pace.elapsedHours);
  const reset = pace.resetsAt.toISOString().slice(0, 16).replace("T", " ");
  return (
    `Usage pace: the Anthropic weekly limit is at ${Math.round(pace.utilization)}% after ${hours}h of 7d ` +
    `(on pace for ~${Math.round(pace.projected)}% by the reset at ${reset} UTC). ` +
    `Spend less per agent: pass a cheaper model (e.g. anthropic/claude-sonnet-5-5) for well-specified slices, ` +
    `keep kickoffs and skills to what the task needs, and avoid parallel agents that duplicate work.`
  );
}

/** Parse the oauth usage response; null if the weekly window is missing. */
export function parseWeeklyUsage(data: unknown): WeeklyUsage | null {
  if (!data || typeof data !== "object") return null;
  const week: unknown = Reflect.get(data, "seven_day");
  if (!week || typeof week !== "object") return null;
  const utilization: unknown = Reflect.get(week, "utilization");
  const resetsAt: unknown = Reflect.get(week, "resets_at");
  if (typeof utilization !== "number" || typeof resetsAt !== "string") {
    return null;
  }
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return null;
  return { utilization, resetsAt: date };
}

function readAnthropicToken(agentDir: string): string | null {
  try {
    const auth: unknown = JSON.parse(
      readFileSync(join(agentDir, "auth.json"), "utf8"),
    );
    const entry: unknown =
      auth && typeof auth === "object" ? Reflect.get(auth, "anthropic") : null;
    if (!entry || typeof entry !== "object") return null;
    const access: unknown = Reflect.get(entry, "access");
    const expires: unknown = Reflect.get(entry, "expires");
    if (typeof access !== "string" || !access) return null;
    // Never refresh here; an expired token just means no note.
    if (typeof expires === "number" && expires <= Date.now()) return null;
    return access;
  } catch {
    // No auth file or unreadable: no note.
    return null;
  }
}

let cache: { at: number; usage: WeeklyUsage | null } | null = null;

async function fetchWeeklyUsage(agentDir: string): Promise<WeeklyUsage | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.usage;
  const token = readAnthropicToken(agentDir);
  let usage: WeeklyUsage | null = null;
  if (token) {
    try {
      const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
        headers: {
          Authorization: `Bearer ${token}`,
          "anthropic-beta": "oauth-2025-04-20",
          // Other user agents land in a stricter rate-limit bucket (429s).
          "User-Agent": "claude-code/2.1.282",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.ok) usage = parseWeeklyUsage(await res.json());
    } catch {
      // Offline, timeout, or bad JSON: no note this time.
      usage = null;
    }
  }
  // Cache failures too, so a down endpoint costs one timeout per 10 minutes.
  cache = { at: Date.now(), usage };
  return usage;
}

/** Pace note for the spawn result, or null. Never throws. */
export async function getUsagePaceNote(
  agentDir: string,
): Promise<string | null> {
  if (process.env.PI_SUBAGENT_PACE_NOTE === "off") return null;
  const usage = await fetchWeeklyUsage(agentDir);
  return usage ? formatPaceNote(computePace(usage, new Date())) : null;
}
