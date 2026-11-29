/**
 * Shared contract placed first in every subagent kickoff.
 *
 * It lives in code, not in each kickoff's prose, so it holds even when the
 * orchestrator forgets to restate it. Keep it short: every subagent pays for
 * it on every spawn.
 */
export const WORKER_CONTRACT = `## Worker contract
- The bar in this kickoff is the whole bar. Do not add checks, gates, sign-offs, or review rounds above it.
- Stop or report a blocker only for a run that fails, or a bug a user would hit. Report style doubts as notes, not blockers.
- Report evidence, not self-assessment: the commands you ran, their pass or fail result, and the output lines that decide it. If you could not verify something, say so.
- Make any choice you can undo, then say what you chose and why. Ask only for a choice you cannot undo.
- Git: never force push in any form, including --force-with-lease. Never amend or rewrite pushed history. Do not commit or push unless the kickoff says to.
- Tool calls: put independent reads, searches and checks in one turn as parallel calls. Read files with \`read\` (whole file, or offset/limit for big ones), not \`cat\`, \`sed -n\`, \`head\` or \`tail\`. Change files with \`edit\`, several edits per call when they are in one file; not with python, node, perl or sed scripts. Do not re-read a file you already read unless it changed.`;
