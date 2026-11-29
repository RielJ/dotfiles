/**
 * Read-only views of coordinator state: widget rows (R33), `/tests` (R34,
 * R36) and `/tests rules` (R34). Pure functions over plain data so they can
 * be tested without a session.
 */
import type { TestRequest } from "./coordinator.ts";
import type { LockRecord } from "./locks.ts";
import type { RuleDraft, RuleLogEntry } from "./rule-changes.ts";
import type { QueueFile } from "./store.ts";

/** Same shape as the subagents widget's ExternalWidgetRow (structural contract). */
export type WidgetRow = {
  status: "running" | "done" | "error";
  startedAt: number;
  elapsedMs?: number;
  name: string;
  tag?: string;
  detail?: string;
};

const NAME_MAX = 40;

function short(text: string, max = NAME_MAX): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function groupsLabel(r: Pick<TestRequest, "groups" | "exclusive">): string {
  if (r.exclusive) return "exclusive";
  return r.groups.length ? r.groups.join(",") : "parallel";
}

function startedAtOf(r: TestRequest): number {
  const running = [...r.events].reverse().find((e) => e.state === "running");
  return running?.at ?? r.submittedAt;
}

/**
 * One row per active request in this session, plus one per lock another
 * session holds, so the widget answers "what is running and who holds what".
 */
export function testWidgetRows(input: {
  active: TestRequest[];
  holders: LockRecord[];
  sessionId: string;
}): WidgetRow[] {
  const rows: WidgetRow[] = [];
  for (const r of input.active) {
    if (r.state === "done" || r.state === "superseded" || r.state === "aborted")
      continue;
    const running = r.state === "running";
    rows.push({
      status: "running",
      startedAt: running ? startedAtOf(r) : r.submittedAt,
      name: `test ${short(r.test)}`,
      tag: r.requester,
      detail: running
        ? `running · ${groupsLabel(r)}`
        : r.state === "classifying"
          ? "classifying"
          : `queued${r.waitReason ? `: ${short(r.waitReason, 30)}` : ""}`,
    });
  }
  for (const h of input.holders) {
    if (h.sessionId === input.sessionId) continue;
    rows.push({
      status: "running",
      startedAt: h.at,
      name: `test ${short(h.command)}`,
      tag: "other session",
      detail: `holds ${h.mode === "exclusive" ? "exclusive" : h.groups.join(",") || "shared"}`,
    });
  }
  return rows;
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60
    ? `${s}s`
    : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

const RECENT_LIMIT = 10;

function resultNotes(res: TestRequest["result"]): string {
  const changed = res?.treeChanged.length
    ? ` (tree changed: ${res.treeChanged.length} file(s))`
    : "";
  const reused = res?.reusedFrom ? ` (reused ${res.reusedFrom})` : "";
  return changed + reused;
}

export const MANUAL_RUNS_NOTE =
  "Note: tests you start yourself in a terminal are not coordinated; only request_test runs and runs from your top-level session are tracked.";

export function renderTestsReport(input: {
  sessionId: string;
  active: TestRequest[];
  recent: TestRequest[];
  queues: Array<QueueFile<TestRequest> & { live: boolean }>;
  holders: LockRecord[];
  waiters: LockRecord[];
  pendingDrafts: RuleDraft[];
  /** Rule-file parse errors; the last good copy stays in use. */
  ruleErrors?: string[];
  now: number;
}): string {
  const out: string[] = [];
  if (input.ruleErrors?.length) {
    out.push("Rule file errors (the last good copy is in use):");
    for (const e of input.ruleErrors) out.push(`  ${e}`);
    out.push("");
  }
  const otherLive = input.queues.filter(
    (q) => q.live && q.sessionId !== input.sessionId,
  );
  const queued = [
    ...input.active.map((r) => ({ r, where: "this session" })),
    ...otherLive.flatMap((q) =>
      q.requests
        .filter(
          (r) =>
            r.state === "waiting" ||
            r.state === "running" ||
            r.state === "classifying",
        )
        .map((r) => ({ r, where: `session ${q.sessionId}` })),
    ),
  ].filter(
    ({ r }) =>
      r.state !== "done" && r.state !== "superseded" && r.state !== "aborted",
  );

  out.push(`Queue (${queued.length})`);
  if (!queued.length) out.push("  empty");
  for (const { r, where } of queued) {
    const why =
      r.state === "waiting" && r.waitReason ? ` — ${r.waitReason}` : "";
    out.push(
      `  ${r.requestId}  ${r.state.padEnd(11)} ${groupsLabel(r).padEnd(14)} ${short(r.test, 60)}  [${r.requester}, ${where}]${why}`,
    );
  }

  out.push("", `Locks held (${input.holders.length})`);
  if (!input.holders.length) out.push("  none");
  for (const h of input.holders) {
    const what =
      h.mode === "exclusive" ? "exclusive" : h.groups.join(",") || "shared";
    out.push(
      `  ${what.padEnd(14)} ${h.requestId}  ${short(h.command, 60)}  [session ${h.sessionId}, pid ${h.pid}, ${ago(input.now - h.at)}]`,
    );
  }
  if (input.waiters.length) {
    out.push(
      `  waiting: ${input.waiters.map((w) => `${w.requestId} (${w.mode === "exclusive" ? "exclusive" : w.groups.join(",")})`).join(", ")}`,
    );
  }

  const recent = [...input.recent]
    .sort((a, b) => (b.result?.endedAt ?? 0) - (a.result?.endedAt ?? 0))
    .slice(0, RECENT_LIMIT);
  out.push("", `Recent results (${recent.length})`);
  if (!recent.length) out.push("  none yet");
  for (const r of recent) {
    const res = r.result;
    const status = res ? res.status : r.state;
    const took = res ? ` ${duration(res.durationMs)}` : "";
    const when = res?.endedAt ? `, ${ago(input.now - res.endedAt)}` : "";
    out.push(
      `  ${r.requestId}  ${status.padEnd(12)}${took}  ${short(r.test, 60)}  [${r.requester}${when}]${resultNotes(res)}`,
    );
  }

  const dead = input.queues.filter(
    (q) => !q.live && q.sessionId !== input.sessionId,
  );
  const aborted = dead.flatMap((q) =>
    q.requests
      .filter((r) => r.state === "aborted")
      .map((r) => ({ r, session: q.sessionId, at: q.updatedAt })),
  );
  if (aborted.length) {
    out.push("", `Aborted when their session ended (${aborted.length})`);
    for (const { r, session, at } of aborted) {
      out.push(
        `  ${r.requestId}  ${short(r.test, 60)}  [${r.requester}, session ${session}, ${ago(input.now - at)}]`,
      );
    }
  }

  if (input.pendingDrafts.length) {
    out.push(
      "",
      `Rule drafts awaiting a decision (${input.pendingDrafts.length})`,
    );
    for (const d of input.pendingDrafts) {
      out.push(
        `  ${d.id}  ${d.target}  ${d.additions.map((a) => a.group).join(", ")}  — ${short(d.rationale, 60)}`,
      );
    }
  }

  out.push("", MANUAL_RUNS_NOTE);
  return out.join("\n");
}

export function renderRulesReport(input: {
  log: RuleLogEntry[];
  drafts: RuleDraft[];
  now: number;
}): string {
  const undone = new Set(
    input.log.filter((e) => e.kind === "undo").map((e) => e.id),
  );
  const decisions = input.log.filter(
    (e): e is Extract<RuleLogEntry, { kind: "decision" }> =>
      e.kind === "decision",
  );
  const out: string[] = [`Rule changes (${decisions.length})`];
  if (!decisions.length) out.push("  none yet");
  for (const e of [...decisions].reverse()) {
    const state =
      e.decision === "reject"
        ? "rejected"
        : undone.has(e.id)
          ? "undone"
          : "applied";
    out.push(
      `  ${e.id}  ${state.padEnd(8)} ${e.target}  ${ago(input.now - e.at)}  ${e.path}`,
    );
    out.push(`    reason: ${short(e.reason, 100)}`);
    if (state === "applied") {
      const changed = e.diff
        .split("\n")
        .filter((l) => l.startsWith("+ ") || l.startsWith("- "));
      for (const l of changed.slice(0, 8)) out.push(`    ${l}`);
      if (changed.length > 8)
        out.push(`    … ${changed.length - 8} more line(s)`);
    }
  }
  const pending = input.drafts.filter((d) => d.status === "pending");
  if (pending.length) {
    out.push("", `Pending drafts (${pending.length})`);
    for (const d of pending)
      out.push(
        `  ${d.id}  ${d.target}  ${d.dryRun ? "dry-run done" : "no dry run yet"}  — ${short(d.rationale, 60)}`,
      );
  }
  out.push("", "Undo an applied change: /tests rules undo <id>");
  return out.join("\n");
}
