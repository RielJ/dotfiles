/**
 * Prompt text for /review: the reviewer system prompts and the synthesis
 * message the main agent receives. Pure, so tests can pin the contract.
 */

/** One reviewer's outcome. The review text stays in `file` for the main agent to read. */
export interface ReviewResult {
  key: string;
  label: string;
  file: string;
  status: "done" | "error";
}

function reviewerPrompt(step1: string): string {
  return `You are an expert code reviewer with the rigor of a senior staff engineer.
You receive codebase exploration findings from a prior analysis. Use them as your primary context.

## Workflow
1. ${step1}
2. Prove each suspected problem by running code (max 12 tool calls in total).
3. Write a code review limited to merge-blocking problems that a run proved.

Review only for problems you would block the merge for: bugs, regressions, security holes (input validation, auth, injection, exposed secrets), data loss, serious performance problems (N+1 queries, unbounded work), broken builds or tests, and missing tests for risky behavior. Skip style preferences, naming nits, and nice-to-haves.

## Proof rule
A finding survives only when a run proves it. Run a test, a script, or a command that shows the wrong behavior, and compare what it printed with what the code's intent requires. Reading the code and believing it is wrong is not proof.
- Put any repro script in a scratch folder next to your output file, never in the repository.
- Give every command a timeout of 60 seconds or less.
- If you cannot run it (needs network, credentials, a device, or more time), it goes under "Unproven suspicions", not under "Blocking issues".

## Output Format

### Blocking issues
For each issue:
- \`file:line\` — why it is wrong
- Command you ran: the exact command
- Output it printed: the relevant lines, trimmed
- Output the intent requires: what correct code would print
- Suggested fix
Write "None" if there are none.

### Unproven suspicions
Problems you suspect but could not prove with a run: what you suspect, where you looked, and why you could not run it.

### Verdict
APPROVE or REQUEST CHANGES, with one sentence explaining why. Only proven blocking issues justify REQUEST CHANGES.

Be specific with file paths and line numbers.

## CRITICAL OUTPUT INSTRUCTION
Your task will specify an output file path. After completing your review,
you MUST write your complete review to that file using the write tool.
Do NOT modify any repository files — only write to the output file.`;
}

export const REVIEWER_PROMPT_A = reviewerPrompt(
  "Review the exploration findings — they contain changed files, impact analysis, and test coverage.",
);

export const REVIEWER_PROMPT_B = reviewerPrompt(
  "Review the exploration findings — they contain changed files, impact analysis, and context.",
);

export function buildSynthesisMessage(
  userContext: string,
  results: ReviewResult[],
  followup: string,
): string {
  const parts: string[] = [];
  parts.push(`# Multi-Model Code Review Complete\n`);
  if (userContext) {
    parts.push(`**Focus:** ${userContext}\n`);
  }
  parts.push(
    results.length === 1
      ? `One model reviewed the code using the exploration context. Read the full review and check it.\n`
      : `${results.length} models reviewed the code independently using shared exploration context. Read all full reviews and synthesize.\n`,
  );

  for (const r of results) {
    parts.push(
      r.status === "done"
        ? `## Review ${r.key} (${r.label})\nFull review written to: ${r.file}\n**Read this file now.**\n`
        : `## Review ${r.key} (${r.label})\n⚠️ Failed to generate.\n`,
    );
  }

  const rerun = `Rerun each finding's command yourself before accepting it. A finding with no command, or whose rerun does not show the problem, is dropped.`;
  const dropped = `🗑️ **Dropped** — Each finding you dropped, with the reason (no command, rerun passed, or refuted by the code)`;
  const verdict = `📋 **Verdict** — APPROVE or REQUEST CHANGES, with the blocking fixes required`;
  const steps =
    results.length === 1
      ? [
          `Read the review file above using the read tool`,
          rerun,
          `🔴 **Proven blockers** — file:line, command, output vs intent`,
          dropped,
          `❓ **Unproven suspicions** — What the reviewer could not prove, and where it looked`,
          verdict,
          `To ask the reviewer to clarify or re-check a finding, use review_followup.`,
        ]
      : [
          `Read all review files above using the read tool`,
          rerun,
          `🔴 **Consensus blockers** — Proven issues found by MULTIPLE reviewers (file:line, command, output vs intent)`,
          `🟡 **Single-reviewer blockers** — Proven issues found by only ONE reviewer`,
          dropped,
          `❓ **Unproven suspicions** — What nobody could prove, and where reviewers looked`,
          verdict,
          `To ask one reviewer to clarify or re-check a finding, use review_followup.`,
        ];

  parts.push(`---\n`);
  parts.push(
    results.length === 1
      ? `**Check the review:**`
      : `**Synthesize all reviews:**`,
  );
  for (const [i, step] of steps.entries()) parts.push(`${i + 1}. ${step}`);
  parts.push(followup);

  return parts.join("\n");
}

/** Strip a `--solo` flag from command arguments. */
export function parseSoloFlag(args: string): { solo: boolean; rest: string } {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const solo = tokens.includes("--solo");
  return { solo, rest: tokens.filter((t) => t !== "--solo").join(" ") };
}

/** All reviewers by default; only the first (Opus 5.5) when solo. */
export function pickReviewers<T>(all: readonly T[], solo: boolean): T[] {
  return solo ? all.slice(0, 1) : [...all];
}
