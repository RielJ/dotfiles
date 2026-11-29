/**
 * Rule changes from contention evidence (R26–R29).
 *
 * A draft is a list of additions (group → command patterns, config files) to
 * one rule file. Code merges the additions into the file with the YAML
 * document API, so comments survive and the result is exact. A draft records
 * the file text before and after; approving writes `after`, undo writes
 * `before`. Both refuse when the file has changed since, so a change is never
 * applied on top of, or reverted over, an edit nobody reviewed.
 *
 * Files under stateRoot():
 *   drafts/<id>.json   one draft, with its dry-run and decision
 *   rule-log.jsonl     every decision and undo, append-only
 */
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { isSeq, parseDocument } from "yaml";

import { classifyChain } from "./classify.ts";
import { resolveCommand } from "./resolve.ts";
import {
  globalRulesPath,
  repoRulesPath,
  rulesFromTexts,
  stateRoot,
  type TestRules,
} from "./rules.ts";
import { type HistoryEntry, readJson, writeJsonAtomic } from "./store.ts";

export type RuleTarget = "global" | "repo";

export type RuleAddition = {
  group: string;
  commands: string[];
  configFiles: string[];
};

export type DraftEvidence = {
  requestId: string;
  command: string;
  cwd: string;
  signature: string;
  overlapped: Array<{ requestId: string; command: string; cwd: string }>;
  firstLogPath: string;
  rerunLogPath: string;
  window: { startedAt: number; endedAt: number };
};

export type DryRunChange = {
  command: string;
  cwd: string;
  before: string;
  after: string;
};

export type DryRun = {
  at: number;
  checked: number;
  changed: DryRunChange[];
  before: string;
  after: string;
};

export type DraftStatus = "pending" | "approved" | "rejected" | "undone";

export type RuleDraft = {
  id: string;
  createdAt: number;
  status: DraftStatus;
  target: RuleTarget;
  path: string;
  /** Repo cwd the repo path was derived from; dry-run uses it for the other file. */
  cwd: string;
  additions: RuleAddition[];
  rationale: string;
  evidence: DraftEvidence;
  dryRun?: DryRun;
  decision?: { at: number; decision: "approve" | "reject"; reason: string };
};

export type RuleLogEntry =
  | {
      kind: "decision";
      id: string;
      at: number;
      decision: "approve" | "reject";
      reason: string;
      target: RuleTarget;
      path: string;
      existed: boolean;
      before: string;
      after: string;
      diff: string;
      evidence: DraftEvidence;
      dryRun: DryRun;
    }
  | { kind: "undo"; id: string; at: number; path: string };

const GROUP_NAME = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
const MAX_PATTERN = 200;
const MAX_ITEMS = 20;

function draftsDir(): string {
  return join(stateRoot(), "drafts");
}

function draftPath(id: string): string {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`invalid draft id: ${id}`);
  return join(draftsDir(), `${id}.json`);
}

export function ruleLogPath(): string {
  return join(stateRoot(), "rule-log.jsonl");
}

function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path); // atomic on one filesystem
}

// ── additions → YAML ───────────────────────────────────────────────

function stringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be a list`);
  if (value.length > MAX_ITEMS)
    throw new Error(`${field} has more than ${MAX_ITEMS} entries`);
  const out = value.map((v) => {
    if (typeof v !== "string" || !v.trim() || v.length > MAX_PATTERN) {
      throw new Error(
        `${field} entries must be non-empty strings of at most ${MAX_PATTERN} characters`,
      );
    }
    const t = v.trim();
    if (t.length > 2 && t.startsWith("/") && t.endsWith("/")) {
      try {
        new RegExp(t.slice(1, -1), "i");
      } catch {
        throw new Error(`${field} entry ${t} is not a valid regex`);
      }
    }
    return t;
  });
  return [...new Set(out)];
}

export function parseAdditions(raw: unknown): RuleAddition[] {
  if (!Array.isArray(raw) || raw.length === 0)
    throw new Error("additions must be a non-empty list");
  if (raw.length > MAX_ITEMS)
    throw new Error(`more than ${MAX_ITEMS} additions`);
  return raw.map((item, i) => {
    if (typeof item !== "object" || item === null)
      throw new Error(`additions[${i}] must be an object`);
    const { group, commands, configFiles } = item as Record<string, unknown>;
    if (
      typeof group !== "string" ||
      !GROUP_NAME.test(group) ||
      group === "unknown" ||
      group.startsWith("worktree:")
    ) {
      throw new Error(`additions[${i}].group is not a valid group name`);
    }
    const addition = {
      group,
      commands: stringList(commands, `additions[${i}].commands`),
      configFiles: stringList(configFiles, `additions[${i}].configFiles`),
    };
    if (!addition.commands.length && !addition.configFiles.length) {
      throw new Error(`additions[${i}] adds nothing`);
    }
    return addition;
  });
}

/** Merge additions into a rule file's text. Existing entries are kept; duplicates are skipped. */
export function applyAdditions(
  text: string,
  additions: RuleAddition[],
): string {
  const doc = parseDocument(text || "{}\n");
  if (doc.errors.length)
    throw new Error(`rule file does not parse: ${doc.errors[0]?.message}`);
  for (const a of additions) {
    for (const [field, values] of [
      ["commands", a.commands],
      ["configFiles", a.configFiles],
    ] as const) {
      const path = ["groups", a.group, field];
      for (const value of values) {
        const node = doc.getIn(path, true);
        if (isSeq(node)) {
          if (
            node.items.some(
              (item) =>
                String((item as { value?: unknown }).value ?? item) === value,
            )
          )
            continue;
          doc.addIn(path, value);
        } else {
          doc.setIn(path, doc.createNode([value]));
        }
      }
    }
  }
  const out = doc.toString();
  // Throws on anything the coordinator could not load.
  rulesFromTexts(out, null);
  return out;
}

/** Line diff (LCS); rule files are small. */
export function lineDiff(before: string, after: string): string {
  const a = before ? before.replace(/\n$/, "").split("\n") : [];
  const b = after.replace(/\n$/, "").split("\n");
  const n = a.length;
  const m = b.length;
  // lcs[i * w + j] = LCS length of a[i..] and b[j..]
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (
      i < n &&
      (j >= m || (lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0))
    ) {
      out.push(`- ${a[i]}`);
      i++;
    } else {
      out.push(`+ ${b[j]}`);
      j++;
    }
  }
  return out.join("\n");
}

// ── drafts ─────────────────────────────────────────────────────────

export function newDraftId(): string {
  return `r-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

export function targetPath(
  target: RuleTarget,
  cwd: string,
): { target: RuleTarget; path: string } {
  if (target === "repo") {
    const repo = repoRulesPath(cwd);
    if (repo) return { target, path: repo };
  }
  return { target: "global", path: globalRulesPath() };
}

export function saveDraft(draft: RuleDraft): void {
  writeJsonAtomic(draftPath(draft.id), draft);
}

export function readDraft(id: string): RuleDraft | null {
  return readJson<RuleDraft | null>(draftPath(id), null);
}

export function listDrafts(): RuleDraft[] {
  if (!existsSync(draftsDir())) return [];
  return readdirSync(draftsDir())
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson<RuleDraft | null>(join(draftsDir(), f), null))
    .filter((d): d is RuleDraft => d !== null)
    .sort((x, y) => x.createdAt - y.createdAt);
}

export function createDraft(input: {
  target: RuleTarget;
  additions: RuleAddition[];
  rationale: string;
  evidence: DraftEvidence;
}): RuleDraft {
  const { target, path } = targetPath(input.target, input.evidence.cwd);
  // Validate now so a broken draft never reaches the orchestrator.
  applyAdditions(readText(path) ?? "", input.additions);
  const draft: RuleDraft = {
    id: newDraftId(),
    createdAt: Date.now(),
    status: "pending",
    target,
    path,
    cwd: input.evidence.cwd,
    additions: input.additions,
    rationale: input.rationale,
    evidence: input.evidence,
  };
  saveDraft(draft);
  return draft;
}

// ── dry run (R28) ──────────────────────────────────────────────────

function describe(rules: TestRules, command: string, cwd: string): string {
  const c = classifyChain(resolveCommand(command, cwd), rules);
  if (c.kind === "conflict")
    return `conflict: ${[...c.groups].sort().join(", ")}`;
  return c.kind;
}

/**
 * Replay the draft against recorded requests: every distinct (cwd, command)
 * is classified by rules alone, with the target file as it is now and as it
 * would be. Consult and cache verdicts are not replayed.
 */
export function dryRunDraft(draft: RuleDraft, history: HistoryEntry[]): DryRun {
  const before = readText(draft.path) ?? "";
  const after = applyAdditions(before, draft.additions);
  const seen = new Set<string>();
  const changed: DryRunChange[] = [];
  for (const h of history) {
    const k = `${h.cwd}\0${h.command}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const other =
      draft.target === "global" ? repoRulesPath(h.cwd) : globalRulesPath();
    // A repo draft only affects requests from that repo.
    if (draft.target === "repo" && repoRulesPath(h.cwd) !== draft.path)
      continue;
    const otherText = other ? readText(other) : null;
    const now =
      draft.target === "global"
        ? rulesFromTexts(before || null, otherText)
        : rulesFromTexts(otherText, before || null);
    const next =
      draft.target === "global"
        ? rulesFromTexts(after, otherText)
        : rulesFromTexts(otherText, after);
    const was = describe(now, h.command, h.cwd);
    const will = describe(next, h.command, h.cwd);
    if (was !== will)
      changed.push({
        command: h.command,
        cwd: h.cwd,
        before: was,
        after: will,
      });
  }
  const dryRun: DryRun = {
    at: Date.now(),
    checked: seen.size,
    changed,
    before,
    after,
  };
  draft.dryRun = dryRun;
  saveDraft(draft);
  return dryRun;
}

export function formatDryRun(draft: RuleDraft, dryRun: DryRun): string {
  const lines = [
    `Dry run for ${draft.id} (${draft.target}: ${draft.path})`,
    `Replayed ${dryRun.checked} distinct recorded requests; ${dryRun.changed.length} would change.`,
  ];
  for (const c of dryRun.changed.slice(0, 50)) {
    lines.push(`- ${c.command} (${c.cwd}): ${c.before} → ${c.after}`);
  }
  if (dryRun.changed.length > 50)
    lines.push(`… ${dryRun.changed.length - 50} more`);
  lines.push("", "Diff:", lineDiff(dryRun.before, dryRun.after));
  return lines.join("\n");
}

// ── decide and undo (R27, R29) ────────────────────────────────────

function appendLog(entry: RuleLogEntry): void {
  mkdirSync(stateRoot(), { recursive: true });
  appendFileSync(ruleLogPath(), `${JSON.stringify(entry)}\n`);
}

export function readRuleLog(): RuleLogEntry[] {
  const text = readText(ruleLogPath());
  if (!text) return [];
  const out: RuleLogEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as RuleLogEntry);
    } catch {
      // a torn last line from a crash; skip it
    }
  }
  return out;
}

export function decideDraft(
  id: string,
  decision: "approve" | "reject",
  reason: string,
): string {
  const draft = readDraft(id);
  if (!draft) throw new Error(`no draft ${id}`);
  if (draft.status !== "pending")
    throw new Error(`draft ${id} is already ${draft.status}`);
  const dryRun = draft.dryRun;
  if (!dryRun)
    throw new Error(`call test_rule_dryrun({ id: "${id}" }) before deciding`);
  if (reason.trim().length < 10)
    throw new Error("give a reason that cites the dry-run result");
  const current = readText(draft.path);
  if (decision === "approve" && (current ?? "") !== dryRun.before) {
    throw new Error(
      `${draft.path} changed since the dry run; call test_rule_dryrun again`,
    );
  }
  if (decision === "approve") writeText(draft.path, dryRun.after);
  draft.status = decision === "approve" ? "approved" : "rejected";
  draft.decision = { at: Date.now(), decision, reason: reason.trim() };
  saveDraft(draft);
  appendLog({
    kind: "decision",
    id,
    at: draft.decision.at,
    decision,
    reason: draft.decision.reason,
    target: draft.target,
    path: draft.path,
    existed: current !== null,
    before: dryRun.before,
    after: dryRun.after,
    diff: lineDiff(dryRun.before, dryRun.after),
    evidence: draft.evidence,
    dryRun,
  });
  return decision === "approve"
    ? `Applied ${id} to ${draft.path}. Undo with /tests rules undo ${id}.`
    : `Rejected ${id}.`;
}

export function undoRuleChange(id: string): string {
  const log = readRuleLog();
  if (log.some((e) => e.kind === "undo" && e.id === id))
    throw new Error(`${id} is already undone`);
  const entry = log.find(
    (e) => e.kind === "decision" && e.id === id && e.decision === "approve",
  );
  if (!entry || entry.kind !== "decision")
    throw new Error(`no applied rule change ${id}`);
  const current = readText(entry.path) ?? "";
  if (current !== entry.after) {
    throw new Error(
      `${entry.path} changed after ${id} was applied; revert by hand (diff is in the rule log)`,
    );
  }
  if (entry.existed) writeText(entry.path, entry.before);
  else rmSync(entry.path, { force: true });
  appendLog({ kind: "undo", id, at: Date.now(), path: entry.path });
  const draft = readDraft(id);
  if (draft) {
    draft.status = "undone";
    saveDraft(draft);
  }
  return `Undid ${id}; ${entry.path} is back to its earlier text.`;
}
