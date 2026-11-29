# Test coordinator: specification

Status: confirmed after interview and grilling. Not implemented.

## 1. Context and problem

Build subagents run tests on their own. Browser-driven tests (playwright, bowser, agent-browser) break when two run at the same time: shared browser profiles, the same dev-server port, the same fixtures. Nothing stops two subagents, two pi sessions, or two repos from starting them together. Long-running suites also keep a builder blocked when it could do other work.

Relevant code today:

- `extensions/subagents/index.ts:209-218, 2067`: `isolation` defaults to `"shared"`, so two builders can share one worktree.
- `extensions/subagents/index.ts:2107`: children receive `PI_SUBAGENT_ISOLATION`, and the depth is exported in the same way (`PI_SUBAGENT_DEPTH`).
- `extensions/damage-control/index.ts:160` (`tool_call`) and `:197` (`tool_result`), matched by `toolCallId`. This lets damage-control both block commands and measure how long a direct run took.
- `agents/bowser.md` names a `playwright-bowser` skill that does not exist.

## 2. Goals and non-goals

Goals:

- Test runs that may conflict never overlap, across subagents, pi sessions, and repos on this machine.
- A builder can request a long or conflicting test and keep working on unrelated files until the result arrives.
- New kinds of conflict are discovered from real failures, and the rules grow without manual work.
- Run as many tests in parallel as machine resources allow.

Non-goals:

- Coordinating test runs that the user starts by hand in a terminal. This limitation is documented, not solved.
- Routing fast unit tests or type checks. Builders keep running those directly.
- Snapshotting the working tree. Runs use the requester's live tree.
- Fixing failing tests or installing dependencies on the builder's behalf.

## 3. Users and workflows

Builder subagent (`builder`, `implement`, `worker`, and any other child):

1. It wants to run a test that matches a conflict rule, or that is long-running.
2. It calls `request_test({ test, cwd?, setup?, readyUrl?, timeoutMinutes? })` and gets a request ID immediately.
3. Until the result arrives, it does not edit app source. It may write tests for other features, update docs, read code, or plan.
4. The result arrives as a follow-up message after its current turn. If the builder is idle, the message wakes it.

If a builder runs a conflicting command directly instead, damage-control blocks the call. The block message contains a ready-made `request_test` call with the same command and cwd.

Orchestrator (top-level session):

- Owns the single coordinator. Requests from nested children are forwarded up the parent chain in code.
- Receives proposed conflict rules and approves or rejects them autonomously (section 4.7).
- Receives results for requesters that closed before their result arrived.

User:

- Sees the queue in the subagents widget and through `/tests`.
- Can inspect and undo rule changes through `/tests rules` and `/tests rules undo <id>`.

## 4. Functional requirements

### 4.1 Requesting a test

- R1. Every subagent gets a `request_test` tool. It returns `{ requestId }` immediately and never waits for the run.
- R2. The tool fills in the requester name, its cwd (unless one is given), and the current branch, which is recorded only.
- R3. A request from a child at depth ≥ 2 is forwarded by each parent, in code, to the top-level session. The result travels back down the same chain.
- R4. A new request with the same requester, the same resolved command, and the same cwd as one that is still queued replaces it and keeps its queue position. The replaced request gets a `superseded by <id>` result. A running request is never interrupted.
- R5. The tool description lists the current conflict groups and the long-running threshold. These are generated from the rule files.

### 4.2 Classification

- R6. Code resolves `npm|pnpm|yarn|bun run <script>` (and bare `pnpm <script>` where valid) through the nearest `package.json`, following script references recursively up to a depth of 5. Turbo, nx, and shell scripts are not followed.
- R7. Code matches the resolved command chain against the merged rule files (section 5.1). Each match adds a conflict group.
- R8. If no rule matches and the command is not known to be safe, code runs a one-shot Sonnet consult (`keepAlive: false`). The consult reads the scripts and config behind the command and returns either conflict groups or `unknown`.
- R9. Consult verdicts are cached per repo and resolved command. A cache entry becomes invalid when the content of the `package.json` script it depended on changes.
- R10. `unknown` means the run is fully exclusive (R13).
- R11. Each worktree path is an implicit conflict group, so two routed runs in the same tree never overlap.

### 4.3 Locks and scheduling

- R12. A machine-wide shared/exclusive lock lives in `~/.pi/test-locks/`. Each holder writes a file containing its PID, process start time, request ID, and repo.
- R13. Normal runs take the machine lock in shared mode, plus one exclusive lock per conflict group. `unknown` runs take the machine lock in exclusive mode. Writers have priority: once an exclusive request is waiting, no new shared holder may start.
- R14. A lock whose PID is dead, or whose process start time does not match, counts as stale and is removed.
- R15. Within one session, requests that conflict start in FIFO order. A request that does not conflict may start before an earlier one that is waiting. Between sessions, the first to take the lock wins.
- R16. Resource gate: start another run only while free plus reclaimable memory is at least `minFreeMemoryGb` (default 4) and the 1-minute load average is below `maxLoadPerCore × cores` (default 0.8). At least one run may always start. The gate is checked again when a run ends and every 15 s while requests are waiting.

### 4.4 Running

- R17. The runner is code. No LLM runs per test. It spawns the command in the requester's cwd in its own process group.
- R18. Optional `setup`: start this command first, wait until `readyUrl` returns any HTTP response (or 60 s pass, which counts as a setup failure), and kill its process tree after the test.
- R19. Timeout: `timeoutMinutes`, or `defaultTimeoutMinutes` (20) when the request gives none. On timeout, kill the process tree of the test and the setup, release all locks, and return the result `timed out`.
- R20. Tree-change check: hash the output of `git status --porcelain` together with the contents of changed and untracked files, at start and at end. If the hashes differ, the result includes `tree changed during run: <files>`.
- R21. The runner never edits files, installs dependencies, or retries a failure, except for the contention rerun (R25).

### 4.5 Results

- R22. Each result has a status (`passed`, `failed`, `timed out`, `setup failed`, `superseded`, `aborted`), the duration, the conflict groups, the last 60 lines of the log, the full log path, and a tree-change flag. Full logs and result JSON are stored in `~/.pi/test-results/<requestId>/`.
- R23. The result is delivered to the requester as a follow-up message after the requester's current turn, not as a steer. An idle requester is woken.
- R24. If the requester has closed, the result goes to its parent, noting that the requester is closed.

### 4.6 Contention detection

- R25. Rule files list contention signatures, such as `EADDRINUSE`, `database is locked`, a browser profile already in use, and stale lock files. When a failed run's log matches a signature and another routed run overlapped it in time, code reruns it alone (machine lock exclusive), at most once.
- R26. If the rerun passes, a one-shot Sonnet subagent drafts a rule as a YAML diff. The draft names its target file (global or repo), with evidence: both logs, the overlap window, and the signature that matched.

### 4.7 Rule changes

- R27. The draft goes to the orchestrator as one follow-up message. The orchestrator decides with `test_rule_decide({ id, decision, reason })`. It may approve any kind of change, including ones that loosen or remove rules.
- R28. Before it decides, the orchestrator must call `test_rule_dryrun({ id })`. This replays the change against recorded request history and lists every past request whose classification would change. The decision must cite that list.
- R29. Every applied change is appended to `~/.pi/test-locks/rule-log.jsonl` with the diff, evidence, dry-run output, and reason. `/tests rules undo <id>` reverts it.

### 4.8 Enforcement in damage-control

- R30. When `PI_SUBAGENT_DEPTH > 0`, a bash command whose resolved chain (same resolver as R6) matches a conflict rule is blocked. The message includes a ready-made `request_test` call. Commands that the coordinator's runner spawns are not bash tool calls, so the block never affects them.
- R31. For long-running tests, damage-control gives advice and does not block. A test counts as long-running when its recorded duration exceeds `longRunningSeconds` (default 60). If no duration is recorded, a test counts as long-running when its script name matches `e2e|integration|test:all|full`.
- R32. Durations are recorded from routed runs and from direct runs that damage-control timed (from `tool_call` to `tool_result`, by `toolCallId`).
- Implementation note: R30–R32 live in the subagents child extension (`subagent-done.ts` → `test-coordinator/child.ts`), not in damage-control. Default-deny children load only the base extensions, which do not include damage-control, but every child loads `subagent-done.ts`. The behavior and the shared resolver are unchanged.

### 4.9 Visibility

- R33. A tests section in the subagents widget shows how many runs are running and queued, and which locks are held and by whom.
- R34. `/tests` shows the full queue, recent results, and held locks. It also notes that manual terminal runs are not coordinated. `/tests rules` lists the rule-change log and lets you undo a change.

### 4.10 Lifecycle

- R35. The coordinator is code in the top-level session. It starts on the first request. The queue is kept in `~/.pi/test-locks/queue-<sessionId>.json`.
- R36. When the session exits, running runs are killed and their locks released. Queued requests are marked `aborted` in the queue file. The next `/tests` in any session shows aborted requests from sessions that have ended.

### 4.11 Profiles

- R37. `builder`, `implement`, and `worker` gain a prompt rule: route conflicting and long-running tests through `request_test`, and while waiting, edit no app source.
- R38. Fix `agents/bowser.md` so it no longer references the missing `playwright-bowser` skill.

## 5. States, data, and interfaces

### 5.1 Rule file (`test-conflicts.yaml`)

Global rules live in `~/.pi/agent/test-conflicts.yaml`. Repo rules live in `~/.pi/memory/repos/<key>/test-conflicts.yaml`. Both are merged. Nothing is written inside a repo.

```yaml
groups:
  browser:
    commands: ["playwright", "bowser", "agent-browser", "cypress"]
    configFiles: ["playwright.config.*", "cypress.config.*"]
  postgres-5432:            # example repo rule
    commands: ["vitest --project integration"]
safe:                        # known not to conflict; skips the consult
  commands: ["tsc", "oxlint", "vitest run --project unit"]
contention:
  - { pattern: "EADDRINUSE" }
  - { pattern: "database is locked" }
  - { pattern: "ProcessSingleton|profile.*in use" }
longRunning:
  seconds: 60
  nameHeuristic: "e2e|integration|test:all|full"
```

### 5.2 Config (`extensions/subagents/config.json`, `tests` key)

`minFreeMemoryGb` (4), `maxLoadPerCore` (0.8), `defaultTimeoutMinutes` (20), `gateRecheckSeconds` (15), `resolveDepth` (5).

### 5.3 Request lifecycle

`queued → classifying → waiting (locks/resources) → running → [rerun-alone →] done`. From `queued` a request can also go to `superseded`, and from any state before `done` to `aborted`.

### 5.4 Tools

- Child: `request_test({ test, cwd?, setup?, readyUrl?, timeoutMinutes? }) → { requestId }`.
- Orchestrator: `test_rule_dryrun({ id })` and `test_rule_decide({ id, decision: "approve" | "reject", reason })`.

## 6. Architecture and implementation constraints

- The coordinator, locks, runner, and resolver are deterministic code inside the subagents extension. LLMs are used only for consults (R8) and rule drafts (R26), as one-shot Sonnet subagents.
- The script resolver is one module shared by the subagents extension and damage-control, so the block and the classifier always agree.
- The rule files are the single source of truth. A `test-conflicts` skill explains the format to the consult and draft subagents and how to judge unknowns. It contains no patterns.
- Forwarding requests up the parent chain reuses the transport `ask_question` uses.

## 7. Failure handling and observability

- Runner crash: locks are freed through stale-PID detection (R14). The request ends `failed`, with whatever log exists.
- Consult crash or timeout (2 min): the request is classified as `unknown`, so it runs exclusively.
- A malformed rule file: the last good copy stays in use, `/tests` shows the error, and damage-control falls back to advice instead of blocking for unparseable groups.
- Every state transition is appended to the queue file, with a timestamp.

## 8. Security, privacy, and accessibility

- Runners execute only the command the requester gave, in the requester's own cwd. They have no more privilege than the requester's bash tool.
- Result logs can contain secrets printed by tests. They stay under `~/.pi/` and are never committed.
- Lock files hold no command output.

## 9. Migration and rollout

1. Shared resolver plus rule file, with unit tests.
2. Locks and scheduler (no LLM), exercised with fake commands.
3. Runner, `request_test`, and result delivery inside one session.
4. Forwarding up the parent chain.
5. Damage-control block and advice.
6. Consult, verdict cache, and the unknown barrier.
7. Contention rerun, rule drafts, dry-run, decide, and undo.
8. Widget section and `/tests`.
9. Profile prompt rules and the `bowser.md` fix.

The project must build and the existing suites must pass after each step.

## 10. Test plan and acceptance criteria

- A1. Two `browser` requests run one after the other. Their result files show start/end windows that do not overlap.
- A2. Two `safe` requests in different worktrees run at the same time when the gate allows. Their windows overlap.
- A3. Two requests in the same worktree never overlap (R11).
- A4. A second pi session's `browser` request waits for the first session's lock. Tested with two processes and a fake playwright that sleeps.
- A5. An `unknown` request waits for running requests to finish, and blocks new shared requests until it is done (writer priority).
- A6. `pnpm test:e2e`, whose script calls `playwright test` through one indirection, is classified as `browser` and is blocked by damage-control at depth 1. At depth 0 it is not blocked.
- A7. A request with `timeoutMinutes: 0.05` on `sleep 600` ends `timed out`. No orphan process is left, and the lock is released.
- A8. A lock file with a dead PID is cleaned up, and the next request starts.
- A9. A queued duplicate is superseded and keeps its position.
- A10. A result for a closed requester reaches its parent.
- A11. A fake test that fails with `EADDRINUSE` while overlapping another run is rerun alone. It passes, and a rule draft reaches the orchestrator.
- A12. `test_rule_dryrun` lists the past requests whose classification would change. `/tests rules undo` restores the previous file exactly.
- A13. Editing a file during a run produces `tree changed during run: <file>`.
- A14. The gate refuses a second start when the free-memory threshold is set above the actual free memory, and still allows one run.
- A15. `bun test` (subagents) and the superpowers, damage-control, and memory suites pass, and `npm run check` passes.

## 11. Open questions and accepted risks

- Accepted risk: the orchestrator may approve a rule that loosens serialization by mistake. Mitigations are the dry-run (R28), the log, and undo (R29).
- Accepted risk: while an e2e test is pending, the builder can do little, because app source is frozen.
- Accepted risk: manual terminal runs are not coordinated.
- Open: whether `cypress` belongs in the default `browser` group. It is included above as a guess.
- Open: how to detect free plus reclaimable memory reliably on macOS (`vm_stat` pages free + inactive + purgeable), to settle during step 2.
