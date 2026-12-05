# Rule enforcers

Each global rule in `AGENTS.md` and what enforces it. Read this when the user corrects a mistake, and keep it current. A rule enforced only by text that gets broken again is a repeat: add an enforcer in the same change (see the `correct` skill).

| Rule | Enforced by |
| --- | --- |
| No force push, `--amend`, `filter-branch`, `reset --hard` | `extensions/damage-control` (`hard: true` rules in `damage-control-rules.yaml`: blocked, no prompt) |
| Other risky commands and protected paths (rm -r outside temp, `pkill -f`, secrets, read-only paths) | `extensions/damage-control`: Block/Allow once prompt; no answer in 2 min blocks. Only the user can pause the prompt (`/damage-control off [duration]`, per session); hard rules still block |
| No `git push` unless asked | `extensions/damage-control`: ask rule on `git push` (prompts once more inside `/pr`) |
| No `git commit` unless asked | text only (no prompt, by user choice); `git commit --amend` is a hard block |
| ffgrep/fffind instead of grep/find | `extensions/damage-control`: `advise: true` rules; the command runs and a note joins its result (pipes, `git grep`, `rg` excluded) |
| Prefer `@/` alias imports | text only; no alias in pi extensions. In projects with `@/`, add oxlint `no-restricted-imports` (see `correct` skill) |
| Subagent kickoffs carry the worker contract | `extensions/subagents/worker-contract.ts`, injected by `buildSubagentTaskMessage` (`task-prompt.test.ts`) |
| Follow up, close, or retry a subagent with a fresh one | `subagent` / `subagent_message` / `subagent_close` tool text and failed results (`core.test.ts`) |
| Subagents wait for a `request_test` result without polling | `extensions/subagents/test-coordinator/child.ts`: `wait_for_test` returns the result as its output; while a result is pending, `bash` with `sleep` of 5 s or more is blocked with a pointer to it (`test-coordinator-client.test.ts`) |
| Subagents default to Opus 5.5; light tasks may pass Sonnet | profile frontmatter (`extensions/subagents/agents/*.md`) and the `subagent` tool text |
| `/review` keeps only run-proven findings | `extensions/superpowers/_review-prompts.ts` (`review-prompts.test.ts`) |
| Only fnm's Node on PATH | zsh `brew` wrapper unlinks Homebrew's `node` (`zsh-aliases.zsh`) |
| Fixed prompt stays small (tools, skills catalog, context files, pi-lens `contextInjection.retain`) | `npm run budget` (`scripts/prompt-budget.ts`); `extensions/skill-visibility`, `extensions/context-dedupe` |
