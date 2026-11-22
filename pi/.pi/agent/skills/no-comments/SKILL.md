---
name: no-comments
description: Spawn Comment Sicko on a diff or files, apply the comment deletions you accept, fix the workarounds it flags, and offer to encode real constraints as checks.
disable-model-invocation: true
metadata:
  source: "cursor/plugins pstack/skills/no-comments (Lauren Tan), commit 7a58391"
  license: "MIT, Copyright (c) 2026 Lauren Tan. See LICENSE. Modified: Pi subagent profile, read-only sicko (parent applies edits), git record instead of /why, sketch instead of /architect, checks before report, no commits."
---

# No comments

Spawn Comment Sicko. Act on accepted findings.

Defer to Comment Sicko's fresh perspective.

## Scope

Use the caller's files or diff. Otherwise use the current diff against the base branch, default `main`, including the working tree and untracked files: `git diff $(git merge-base main HEAD)` plus `git ls-files --others --exclude-standard`.

## Steps

1. Spawn `subagent({ profile: "comment-sicko", name: "comment-sicko", keepAlive: false, task: "<scope: file list or diff command>" })`. Pass the scope. Do not restate its rules; they live in `~/.pi/agent/agents/comment-sicko.md`.
2. Inspect its report. Reject scope escapes, proposals that touch application code, kills of protected exceptions, misstated `MUST KILL` reasons, and flags that treat kept intentional code as guilty. Reshape flags on our-code surprises stay actionable. A keep survives only with proof it is about something we cannot change. Audit suppressions it missed in scope (`ffgrep` for `oxlint-disable|eslint-disable|@ts-ignore|@ts-expect-error`). Correctness or safety suppressions stay actionable `MUST KILL`s. Before accepting thin `IMPORTANT` or `do not remove` kills or keeps, trace their symbol and read the record that introduced them (`git log -L`, `git blame`, the PR). If a kill is ambiguous, keep the kill. If a keep is refuted or still ambiguous, kill it. Message the sicko once with a rejected report's failure named and take its rerun. Reject a second, report it open, and fail `/skill:no-comments`.
3. Apply accepted kills yourself with `Edit`, matching the quoted comment text, never a line number alone. Fix trivial accepted flags directly by deleting a dead path, dropping a parameter, or using the real API. If any fix needs a new shape, sketch the types, signatures, and module boundaries once for the accepted set and the code around it, and show the sketch. Stop at the sketch; step 4 implements.
4. Implement the smallest root-cause fix in scope. Remove every named workaround. If the root cause is out of scope, land the smallest in-scope fix and report the rest open. `principles` references `fix-root-causes.md` and `redesign-from-first-principles.md` guide intent only. Neither authorizes widening the scope or fixing instances outside it. Never bolt on symptom guards.
5. Constraint comments say `do not remove`, `do not change wording`, or `talk to X before changing`. Leave keeps about things we cannot change. For the rest, offer the cheapest in-scope type, runtime check, test, or lint rule (`/skill:correct` lists the options) and wait for approval through `ask_user_question`. Unattended runs need the caller's approval up front. If approved, encode, then delete the comment. Otherwise delete it and report the constraint as open.
6. Run the project's checks (tests, lint, type check) on the touched files. A deletion that breaks the build is reverted and reported.
7. Report the deletion count, restored comments, reruns, the sketch, fixes, encoding offers, encodings, unenforced constraints, and other open work. Leave every change uncommitted.
