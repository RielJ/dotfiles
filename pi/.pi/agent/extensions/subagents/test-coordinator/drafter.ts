/**
 * R26: turn contention evidence into a rule draft with a one-shot Sonnet run,
 * then hand it to the orchestrator (R27), who dry-runs and decides.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";

import { readSkill } from "./consult.ts";
import type { ContentionEvidence } from "./coordinator.ts";
import type { OneShotRunner } from "./oneshot.ts";
import {
  applyAdditions,
  createDraft,
  type DraftEvidence,
  lineDiff,
  parseAdditions,
  type RuleDraft,
  type RuleTarget,
} from "./rule-changes.ts";
import { loadRules } from "./rules.ts";

const TAIL_BYTES = 4_096;

function tail(path: string): string {
  try {
    const size = statSync(path).size;
    const length = Math.min(size, TAIL_BYTES);
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, size - length);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "(log unreadable)";
  }
}

export function toDraftEvidence(e: ContentionEvidence): DraftEvidence {
  return {
    requestId: e.request.requestId,
    command: e.request.test,
    cwd: e.request.cwd,
    signature: e.signature,
    overlapped: e.overlapped.map((o) => ({
      requestId: o.requestId,
      command: o.command,
      cwd: o.cwd,
    })),
    firstLogPath: e.firstLogPath,
    rerunLogPath: e.rerunLogPath,
    window: e.window,
  };
}

export function buildDraftTask(e: DraftEvidence, groups: string[]): string {
  const overlapped =
    e.overlapped.map((o) => `- ${o.command} (cwd ${o.cwd})`).join("\n") ||
    "- (none recorded)";
  return [
    "Draft a test-conflicts rule from this contention. Follow the 'Drafting a rule from contention' section.",
    "",
    `Failed run: ${e.command} (cwd ${e.cwd})`,
    `Signature matched: /${e.signature}/`,
    `Overlapping runs:\n${overlapped}`,
    `Existing groups: ${groups.join(", ") || "(none)"}`,
    `Failed log: ${e.firstLogPath}\nLast lines:\n${tail(e.firstLogPath)}`,
    `Rerun alone passed. Log: ${e.rerunLogPath}`,
    "",
    "End your answer with exactly one JSON object on its own single line, nothing after it:",
    '{"target": "repo" | "global", "additions": [{"group": "<name>", "commands": ["<pattern>", ...], "configFiles": ["<glob>", ...]}], "rationale": "<one or two sentences naming the shared resource>"}',
  ].join("\n");
}

export function parseDraftReply(text: string): {
  target: RuleTarget;
  additions: ReturnType<typeof parseAdditions>;
  rationale: string;
} {
  const lines = text.split("\n").map((l) => l.trim());
  const line = [...lines]
    .reverse()
    .find((l) => l.startsWith("{") && l.endsWith("}"));
  if (!line) throw new Error("draft returned no JSON object");
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new Error("draft JSON is malformed");
  }
  if (typeof raw !== "object" || raw === null)
    throw new Error("draft JSON is not an object");
  const { target, additions, rationale } = raw as Record<string, unknown>;
  if (target !== "repo" && target !== "global")
    throw new Error('draft target must be "repo" or "global"');
  if (typeof rationale !== "string" || !rationale.trim())
    throw new Error("draft has no rationale");
  return {
    target,
    additions: parseAdditions(additions),
    rationale: rationale.trim().slice(0, 1_000),
  };
}

export function formatDraftMessage(
  draft: RuleDraft,
  before: string,
  after: string,
): string {
  const e = draft.evidence;
  return [
    `Test contention: \`${e.command}\` failed matching /${e.signature}/ while ${e.overlapped.length} other run(s) overlapped, then passed alone.`,
    `Proposed rule ${draft.id} for ${draft.target} rules (${draft.path}):`,
    draft.rationale,
    "",
    lineDiff(before, after),
    "",
    `Logs: ${e.firstLogPath} (failed), ${e.rerunLogPath} (rerun).`,
    `Call test_rule_dryrun({ id: "${draft.id}" }), then test_rule_decide({ id: "${draft.id}", decision, reason }) citing the dry-run.`,
  ].join("\n");
}

export type DrafterOptions = {
  run: OneShotRunner;
  skillPath?: string;
  timeoutMs: number;
  notify: (text: string, details: Record<string, unknown>) => void;
};

/** Returns the onContention callback. Never throws; failures are reported to the orchestrator. */
export function createDrafter(
  opts: DrafterOptions,
): (evidence: ContentionEvidence) => Promise<void> {
  return async (raw) => {
    const evidence = toDraftEvidence(raw);
    try {
      const groups = Object.keys(loadRules(evidence.cwd).rules.groups);
      const reply = await opts.run({
        cwd: evidence.cwd,
        systemPrompt: readSkill(opts.skillPath),
        task: buildDraftTask(evidence, groups),
        timeoutMs: opts.timeoutMs,
        activity: {
          purpose: "draft",
          requestId: evidence.requestId,
          subject: `draft a rule for /${evidence.signature}/`,
        },
      });
      const parsed = parseDraftReply(reply);
      const draft = createDraft({ ...parsed, evidence });
      const before = existsSync(draft.path)
        ? readFileSync(draft.path, "utf8")
        : "";
      opts.notify(
        formatDraftMessage(
          draft,
          before,
          applyAdditions(before, draft.additions),
        ),
        {
          draftId: draft.id,
        },
      );
    } catch (error) {
      opts.notify(
        `Test contention: \`${evidence.command}\` failed matching /${evidence.signature}/ and passed alone, but drafting a rule failed: ${(error as Error).message}. Logs: ${evidence.firstLogPath}, ${evidence.rerunLogPath}.`,
        { contention: evidence.requestId },
      );
    }
  };
}
