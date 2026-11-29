/**
 * R8: classify a command no rule matched, with a one-shot read-only Sonnet run.
 *
 * The run gets the test-conflicts skill as its system prompt and must end with
 * one JSON object. Anything else is an error; the coordinator then treats the
 * request as `unknown` and runs it alone.
 */
import { existsSync, readFileSync } from "node:fs";

import type { ConsultFn, ConsultVerdict } from "./coordinator.ts";
import type { OneShotRunner } from "./oneshot.ts";
import type { TestRules } from "./rules.ts";

const GROUP_NAME = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
const MAX_REASON = 500;

const FALLBACK_SKILL = `Decide whether a test command shares a resource (fixed port, database, browser profile, device, lock file) that another concurrent run would also need. Return conflict group names for those resources, [] when it needs none, or "unknown" when you cannot tell.`;

export function readSkill(path: string | undefined): string {
  if (path && existsSync(path)) {
    const text = readFileSync(path, "utf8");
    return text.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  }
  return FALLBACK_SKILL;
}

export function buildConsultTask(args: {
  command: string;
  cwd: string;
  scripts: Array<{ name: string; body: string; packageJson: string }>;
  opaque: boolean;
  groups: string[];
}): string {
  const scripts = args.scripts.length
    ? args.scripts
        .map((s) => `- ${s.name} (${s.packageJson}): ${s.body}`)
        .join("\n")
    : "(none; the command is run directly)";
  return [
    "Classify this test command for the test coordinator. Follow the 'Judging an unmatched command' section.",
    "",
    `Command: ${args.command}`,
    `Working directory: ${args.cwd}`,
    `Resolved scripts:\n${scripts}`,
    args.opaque
      ? "Note: the chain calls something the resolver cannot see into (turbo, nx, or a shell file)."
      : "",
    `Existing groups: ${args.groups.length ? args.groups.join(", ") : "(none)"}`,
    "",
    "Read only what you need. End your answer with exactly one JSON object on its own line, nothing after it:",
    '{"groups": ["<group>", ...] | "unknown", "reason": "<one sentence naming the resource or why it is safe>"}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** Take the last JSON object in the text. Throws when there is none or it is malformed. */
export function parseConsultVerdict(text: string): ConsultVerdict {
  const candidates = text.match(/\{[^{}]*\}/g);
  if (!candidates) throw new Error("consult returned no JSON verdict");
  let raw: unknown;
  try {
    raw = JSON.parse(candidates[candidates.length - 1] ?? "");
  } catch {
    throw new Error("consult verdict is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null)
    throw new Error("consult verdict is not an object");
  const { groups, reason } = raw as { groups?: unknown; reason?: unknown };
  const why =
    typeof reason === "string" && reason.trim()
      ? reason.trim().slice(0, MAX_REASON)
      : "no reason given";
  if (groups === "unknown") return { groups: "unknown", reason: why };
  if (!Array.isArray(groups))
    throw new Error('consult verdict groups must be a list or "unknown"');
  const names: string[] = [];
  for (const g of groups) {
    if (typeof g !== "string" || !GROUP_NAME.test(g)) {
      throw new Error(
        `consult returned an invalid group name: ${JSON.stringify(g)}`,
      );
    }
    if (!names.includes(g)) names.push(g);
  }
  return { groups: names, reason: why };
}

export type ConsultOptions = {
  run: OneShotRunner;
  rulesFor: (cwd: string) => TestRules;
  skillPath?: string;
  timeoutMs: number;
};

export function createConsult(opts: ConsultOptions): ConsultFn {
  return async ({ request, chain }) => {
    const rules = opts.rulesFor(request.cwd);
    const text = await opts.run({
      cwd: request.cwd,
      systemPrompt: readSkill(opts.skillPath),
      task: buildConsultTask({
        command: request.test,
        cwd: request.cwd,
        scripts: chain.scripts,
        opaque: chain.opaque,
        groups: Object.keys(rules.groups),
      }),
      timeoutMs: opts.timeoutMs,
      activity: {
        purpose: "consult",
        requestId: request.requestId,
        subject: `classify ${request.test}`,
      },
    });
    return parseConsultVerdict(text);
  };
}
