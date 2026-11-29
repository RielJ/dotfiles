# Global Rules

## Git
- Never force push (`--force`, `-f`, `--force-with-lease`), amend pushed commits, or rewrite pushed history (`rebase`, `filter-branch`, `reset --hard`). Undo a pushed commit with `git revert`.
- Never run `git commit` or `git push` unless the user asks (`/commit`, `/pr`, "commit this", "push this"). Staging with `git add` is fine. When work is done, report what changed and let the user decide.

## Autonomy
- When a step doesn't need user input, keep going. Put status notes in the same message as the next action.
- Stop and ask only when you cannot continue without the user, or before anything destructive: deleting data, force-pushing, or changing anything outside the current repository that the user did not ask you to change.
- Search with `ffgrep` (contents) and `fffind` (paths), not `grep`/`find` in bash, unless the query needs shell pipes.

<important if="you are about to change code, config, or other files">
- Start read-only: read the task and the relevant code, note existing patterns, dependencies, risks, and unknowns.
- Track multi-step work in the task list: small tasks with acceptance criteria, dependencies in `blockedBy`.
- Work in thin vertical slices: implement the smallest complete piece, test it (write a test if none exists), verify it, then move on. After each slice the project builds and existing tests pass. Never build a whole feature in one pass.
- Slices are not commits. Leave changes uncommitted (staging is fine) and report them.
</important>

<important if="you are spawning subagents, worktree agents, or running a plan with parallel builders">
- Two parallel tasks never own the same file.
- Parallelize independent slices, tests for existing features, and docs. Run migrations, shared-state changes, and dependency chains in sequence. For features that share an API contract, define the contract in its own task first.
- Wait for delegated work to finish before building on it.
</important>

<important if="a subagent, worktree agent, or plan builder has reported back">
- Check its evidence (diff, command output, test results) before accepting the result. Claims without evidence are unconfirmed.
</important>

<important if="you are reviewing code, a diff, a branch, or a PR">
- Report only problems you would block the merge for, each with file and line, why it is wrong, and how to show it fails (a test, an input, or a command).
- List anything you could not confirm and say where you looked.
</important>

<important if="you finished a run that changed files or delegated work">
- End with three headings: `Blocked on me`, `Changed`, `Found`. Write "None" under a heading with nothing to report. Plain questions don't need them.
</important>

<important if="you are adding or modifying imports in a TypeScript or JavaScript project">
- Use the configured path alias (`compilerOptions.paths`, e.g. `@/*`) instead of `../` imports. Siblings in one feature folder may stay relative. With no alias, use relative paths.
</important>

<important if="the user corrects a mistake you or another agent made, or you see the same mistake twice">
- Fix the mistake, then fix its class at the highest level that works: architecture, then types, then a lint/hook/test, and only last a rule in this file. See the `correct` skill.
- Rules and their enforcers are listed in `docs/enforcers.md` (in this agent dir). Keep it current; a text-only rule broken again needs an enforcer in the same change.
</important>
