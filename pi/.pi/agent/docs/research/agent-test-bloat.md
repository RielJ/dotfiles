# Agent-written test suites: what slows feature work, and what fixes it

Researched 2026-12-05 for the pi agent directory and pi-canopy. Every number about our repos below came from a command run that day; the commands are in [Reproduce](#reproduce). Claims from other teams are marked with their source. Where something is my inference and not a measurement, the text says so.

## The short version

Agents add tests about as fast as they add code, and nothing removes them. In pi-canopy, tests grew from 54 to 531 files in 12 days. Feature commits add a median 0.9 lines of test per line of source, and only 6 of 944 commits removed more than 50 lines of test. The full suite runs on every slice commit and now costs 103 s wall time, 498 s of CPU and 5.8 GB of RAM.

Most "make tests faster" advice fixes the wrong thing first. The facts that decide what to do here:

1. **Our pass/fail signal is broken before speed matters.** 93% of the 7,341 test commands our agents ran in the last 30 days were piped into `tail`, `grep` or similar, which replaces the test's exit code with the filter's. The pi test-coordinator and `pi-check` both record `false | tail -1` as **passed**, and `pi-check` caches that pass for reuse. Turning on `pipefail` is not the fix: `vitest | head` then exits 141 when the tests pass.
2. **Running only affected tests helps less than people claim, in canopy.** An edit to a shared module selects 134–254 of 519 test files and still takes 64–66 s against 88 s for the full suite. Only a leaf edit gets the advertised win: 35 files in 16 s. Meta reports the same thing: dependency-based selection picks about a quarter of all tests per change.
3. **The selection flags have blind spots that fail silently.** After a commit, `vitest --changed` selects 0 tests. A `pnpm-lock.yaml` change selects 0. A new file that nothing imports selects 0, so the 6 canopy tests that scan source text never see it. Playwright `--only-changed` selects 0 E2E tests when you edit a rendered component.
4. **The pi agent directory has no default runner.** 4 of its 10 test folders have no test script. One test file cannot load under the runner its folder uses. A test that nothing runs by default protects nothing.
5. **Canopy's slow tests are not tautological.** Mutation testing on two shared modules found no test that failed to catch a mutant, and every test was the only one to catch at least one mutant. The time goes to real git repos (39 files, 25% of test time) and polling waits. Deleting tests will not fix canopy's speed. Tiering and selection will.

The order that follows from this: fix the exit code, give each repo one default runner, put slow and environment-heavy tests in an on-demand tier, then add selection with fallbacks, chosen by the tooling and not by the agent. Admission rules for new tests come last, and only as a check the tooling runs, because sentences in instructions have not held for anyone who reported trying them.

## What other teams found

| Source | Finding | What they changed | Result |
|---|---|---|---|
| [Trinity](https://www.trinityailabs.com/blog/test-suite-tax), 2026-11 | Tests outweighed the product: 1.05M lines vs 960k. 74% of worker time was module import. | A three-reason admission rule, one-off probes instead of committed tests, an on-demand tier that a lint keeps out of every gate, and cached measurements | 57,600 → 3,030 tests; gate 24 min → 5 min |
| [Nexus](https://agent.nexus/blog/nearly-1-in-4-tests-claude-wrote-were-useless), 2026-09 | 23% of browser tests could not fail. Tests caught 0 of 65 human-found bugs first. 217 of 287 "test finished" notices said success whatever the result. 88–98% of runs blocked the agent. | Fixed the exit code, background runs, four plain speed fixes | 55 min → 6 min |
| [TDAD](https://arxiv.org/html/2603.17973v2) (SWE-bench Verified) | Agents broke about 6.5 previously passing tests per patch | Told the agent which tests its change affects, from a code-to-test map | Regressions −70% (6.08% → 1.82%). Adding "do TDD" procedure without the map raised them to 9.94%. |
| [Meta](https://engineering.fb.com/2018/11/21/developer-tools/predictive-test-selection/) | Dependency-based selection runs about a quarter of all tests per change | A model trained on past change/failure history | Caught over 99.9% of regressions running a third of the dependency-selected tests |
| [Nx monorepo study](https://emilyxiong.medium.com/test-impact-analysis-for-monorepos-537d48aafbae) | Runner `--changed` flags can't see across project boundaries; barrel files make one icon change select 25,101 of 26,360 tests | One import graph for the whole workspace | One-line leaf change runs 2 tests in 0.7 s |
| [Vitest docs](https://vitest.dev/guide/recipes/affected-tests) | `--changed` is empty right after a commit and needs git | `--sinceLastRun` records each test's loaded files and compares modification times | Recommended for agents; full run before finishing |
| [r/ClaudeCode](https://www.reddit.com/r/ClaudeCode/comments/1xgntnx/), [Honey Kiran](https://honeykiran.substack.com/p/your-agent-wrote-1800-tests-almost) | Rules in CLAUDE.md lose to the existing suite: new sessions copy the pattern they see | Budget per change, "name the bug it catches", fail first, mutation testing to find dead tests, enforcement in hooks | Practitioner reports, not measured |

Three points recur across sources that otherwise disagree:

- **The tooling picks the slice, not the agent.** An agent that picks which tests confirm its change is grading its own work ([pattern book](https://aipatternbook.com/test-impact-analysis)).
- **Selection needs fallbacks.** Run the full suite when the map can't resolve a change. Always run new tests and last-failed tests. Report what was skipped. Keep a scheduled full run as a safety net.
- **Rules work only when something enforces them.** Nexus counted 15 earlier attempts that were instruction sentences and failed. Trinity's on-demand tier holds because a lint fails if any gate can collect it.

## What we measured

### pi-canopy

| Measure | Value |
|---|---|
| Test files / bench files | 531 / 3 |
| Test lines / source lines | 87,222 / 129,616 (0.67) |
| Test cases (full run) | 4,659 |
| Growth | 54 → 531 test files from 2026-11-23 to 2026-12-05 |
| Median test:source lines per feature commit | 0.90 (668 commits) |
| Commits that removed more than 50 test lines | 6 of 944 |
| Full suite, 2026-12-05 | 103 s wall, 288 s user + 210 s sys CPU, 5.8 GB peak RSS |
| Full suite at the last tuning (`.pi/bench/vitest-ledger.tsv`) | 290 files: 43 s wall, 172 s CPU |
| Where time goes | Server 371 s of 466 s summed file time. Top 50 files = 62%. 61 tests over 1 s = 113 s. |
| Real git / process tests | 39 server files, 368 tests, 116 s (25% of file time) |
| Import vs test time | Tests 89–92%, import 5–6%. Unlike Trinity's suite, ours is not import-bound. |
| When the full suite runs | `just ci` on every slice commit and merge batch (`justfile`) |

Canopy already has several of the fixes others recommend: timing tests split into `*.bench.test.ts` outside the gate, workers capped at half the cores, a no-barrels check, an offline guard, a scope guard that stops subagents from collecting more than 30 test files, and `run_check`, which refuses pipes and takes an argv. The gap is that the per-slice gate is still the full suite, and the slice a subagent may run is chosen by the subagent ("Scope it to the files you changed").

The slowest files do real work, not idle waiting on timers: `build-runs.test.ts` (25.7 s) has 24 git/exec calls and 36 polling waits; `feature-git.test.ts` and `worktrees.test.ts` are almost all git. I did not measure how much a shared template repository would save. That is the first experiment to run, not a result.

One test, `src/app/models-feature.test.ts`, failed in a fresh worktree and passed in the main checkout. I did not trace why. The name ("without a pi login") suggests it reads state outside the repo.

### The pi agent directory

| Measure | Value |
|---|---|
| Test files | 62 in 10 folders, 14,232 lines (source: 38,899) |
| Folders with a `test` script | 6 of 10. `superpowers` (12 files), `damage-control` (4), `anthropic-tool-schema-compat` (1) and `evals/compaction` (1) have none. |
| Runners | `subagents` uses `bun test`; the rest use `node --test` |
| `subagents` suite | 405 tests, 87 s wall, 50 s CPU, 217 MB. 34 tests over 1 s account for 57 s. Docker, container and online tests: 37 tests, 14 s. |
| `superpowers` under `node --test` | 179 pass, 1 fail: `_background.ts` imports `./_async.js`, which only Pi's own loader maps to `_async.ts` |
| Hooks or CI | None. `core.hooksPath` is unset and there are no workflows. |

Running every file with one `node --test` command gave 22 failures: 20 are `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` in bun-only files, one is the module error above, one is an assertion. So "run all the tests" has no single correct command today.

### A Playwright frontend

I tested selection on a React + MapLibre app with 44 E2E files and 277 tests, using a scratch worktree and `--list` only, so no browser ran.

| Edit | `playwright test --only-changed` selects |
|---|---|
| `src/features/risk/risk-style.ts` (a runtime import of 6 specs) | 33 tests in 6 files |
| `src/shared/api/types.ts` (imported by 21 specs, type-only) | 0 |
| `src/features/ambient-trucks/ambient-trucks.tsx` (rendered by the app, not imported by a spec) | 0 |
| `src/app/index.css` | 0 |

Specs exercise the built app through a browser, so the import graph from spec to source does not exist for most of what they test. Matching spec names to feature folders covers 10 of 21 features. In 23 of the last 54 commits that touched `src/`, the commit also touched `e2e/`.

A full `test:e2e:all` run from a client frontend tree ran 277 tests: 133 on Chromium and 72 each on Firefox and WebKit. Summed test time was 781 s, and Firefox plus WebKit took 452 s of it (58%). The CPU investigation used the 66-test `@cross-browser` subset; the full run puts more tests on the second and third browsers. The tree is moving Firefox and WebKit to an on-demand `pnpm test:e2e:cross` script and cutting `@cross-browser` to 6–8 tests.

### Agent sessions

Over the last 30 days of pi sessions, agents ran 7,341 bash commands that called a test runner (`vitest`, `playwright test`, `bun test`, `node --test`, `pytest`, `pnpm test`, `just check`, and similar). 6,831 of them (93%) piped the output into a filter. 91 of those set `pipefail` or read `PIPESTATUS`.

## What I verified about each fix

| Claim | How I tested it | Result |
|---|---|---|
| A piped failure reports success in our runners | `startRun` from `test-coordinator/runner.ts` with `false` and `false \| tail -1`; `pi-check run -- bash -c ...` with both | Coordinator: `failed` vs `passed`. `pi-check`: `fail` vs `pass`, with a cache key for the false pass. Pi's own bash tool also shows no error for `false \| tail -1`. |
| `pipefail` fixes it | `bash -o pipefail -c 'seq 1 200000 \| head -1'` | Exit 141 (SIGPIPE) although the producer did nothing wrong. Writing to a log first, then filtering the log, keeps the real exit code. |
| `pi-check` wraps the whole command | `top-level.ts:53` | `pi-check run ... -- bash -c "<entire command>"`, no pipefail |
| Canopy's `run_check` is safe | `run-check-tool.ts:74` | Takes an argv; refuses `&&`, pipes and `$(...)` |
| `vitest --changed` works for agents | Edit, commit, list | 0 tests after the commit, as the Vitest docs say |
| `vitest --sinceLastRun` works | Full run, then runs after edits, in a worktree, after a commit | Picks up committed edits; reruns last-failed tests; restoring a file with `git checkout` counts as an edit |
| Selection saves a lot in canopy | `--changed` and `--sinceLastRun` after single-file edits | Shared module: 134–254 files, 64–66 s. Web leaf: 35 files, 16 s. Full: 519 files, 88 s. |
| Selection has blind spots | Edits to `vitest.config.ts`, `pnpm-lock.yaml`, and a new unimported file | Config: 519 files (full). Lockfile: 0. New file: 0. |
| Playwright `--only-changed` suits E2E | Table above | No: 0 for rendered components and type-only imports |
| Stryker works with Vitest 5 | `@stryker-mutator/core` and `vitest-runner` 10.1.1 on two shared modules | Works after two settings: `plugins: ["@stryker-mutator/vitest-runner"]` (pnpm isolates the plugin) and `vitest.related: false`. 172 mutants in 31 s, 143 s CPU, 76% killed. |
| Mutation testing finds dead canopy tests | Tests per kill count in the Stryker report | None in the sample: all 10 covering tests each caught a mutant no other test caught. The 41 surviving mutants are gaps in assertions. |

## What to do

Ordered by evidence and cost. Each item names the repo it applies to.

**Status (implemented, uncommitted):**

- Item 1: the coordinator and `pi-check` run a piped test command so the test's own exit code decides pass or fail (`test-coordinator/pipe-exit.ts`). Ledger keys use the rewritten command, so passes recorded before the fix are not reused.
- `pi-check` records `--priority` per run. Canopy's `run_check` and heavy `run` now pass `adhoc`, so agent reruns no longer look like acceptance gates.
- Item 2: `npm test` in the pi agent directory runs all 13 test folders.
- Item 3, pi: Docker, network and real-repo tests run only with `PI_TEST_LIVE=1` (`npm run test:live` in `extensions/subagents`).
- Item 3, canopy: `just test-affected` (`scripts/test-affected.ts`) is the slice gate; `just ci` runs once per merge batch. It runs the full suite after a lockfile, tsconfig or config change, and always runs the 11 tests that read files they don't import.
- Not done: items 4 (the coordinator picks the affected set), 5 (template git repo) and 6.

### 1. Make the exit code honest (both repos, proven bug)

The cheapest change with the largest effect on trust. A gate that reports a failed test as passed, and then reuses that pass, makes every later step meaningless.

- **pi agent, `pi-check` wrapper (`test-coordinator/top-level.ts`):** split a piped command at the first `|` when the left side is the classified test command and every later segment is an output filter (`tail`, `head`, `grep`, `rg`, `sed`, `awk`, `cut`, `wc`, `sort`, `tee`). Run the left side under `pi-check` with output to its log, apply the filters to the log, and exit with `pi-check`'s code. The classifier already splits piped commands into segments (`redirections > a real-world piped test command resolves to clean segments` in `test/`). Refuse anything else that pipes a test command, with a message pointing at the log.
- **pi agent, coordinator `startRun`:** apply the same split, or refuse a pipe in a `request_test` command the way canopy's `run_check` does.
- **pi agent, Pi's bash tool at depth 0:** tests that the classifier does not route through `pi-check` (plain `vitest` is "safe" in `test-conflicts.yaml`) still mask failures. Route every test-runner command through the same split, not only conflicting ones.
- **Do not** set `pipefail` alone. It turns `| head` into false failures.
- **Regression tests:** `false | tail -1` must record `fail` in both the coordinator and `pi-check`, and must not create a reusable pass.
- **pi-canopy:** `run_check` is already safe. The build guard only covers build nodes, and the heavy-command docstring says a test run hidden in `sh -c` or a script is not caught. Check whether non-build nodes run piped tests in bash; I did not measure canopy sessions.

### 2. One default runner per repo (pi agent; canopy already has one)

Nexus's second law: a test the default runner does not load does not exist.

- Add one `just test` (or root `package.json` `test`) in the pi agent directory that runs every folder with its own runner: `bun test` for `subagents`, `node --test` for the rest.
- Add the four missing `test` scripts. Fix `_background.ts` to import `./_async.ts`, or give the `superpowers` tests the loader Pi uses.
- Add a test that fails when a folder contains `*.test.ts` and no runner covers it. That keeps the gap from coming back.

### 3. Tiers, enforced by a check (both repos)

| Tier | Runs | Contents |
|---|---|---|
| Inner loop | After an edit, chosen by the tooling | Affected tests plus the always-run set (step 4) |
| Slice commit | Each slice | Same as inner loop, plus static checks |
| Merge batch | Each merge into the base | Full suite |
| On demand / nightly | When the area changes, or on a schedule | Docker, network, real-browser cross-browser, measurements |

- **pi-canopy:** change `just ci` from "every slice commit and merge batch" to the full suite at the merge batch only; slices get the selected set. This is the change that cuts the 103 s / 5.8 GB per slice. Keep `bench` as it is; it is already an on-demand tier.
- **pi agent:** move the 37 Docker, container and online tests in `subagents` behind an env flag, as canopy does with `PI_CANOPY_LIVE`. That saves about 14 of 87 s and removes the Docker dependency from the default run. The coordinator tests that use real timing (2–5 s each) stay; they guard concurrency, which is where bugs hide.
- **Playwright frontends:** gate on the Chromium project; run `@cross-browser` on Firefox and WebKit nightly or on demand. In that full run, Firefox and WebKit took 58% of summed test time.
- **Tell gates from agent runs.** Canopy's `run_check` and heavy `run` used to send `--priority gate`, the same as real acceptance gates, and `pi-check` ignored `--priority` anyway. Now those agent runs send `adhoc`, and `pi-check` validates the value and records it on each ledger run. Scheduling by priority (gates before agent debug reruns) is not built yet.
- **Enforcer for each tier:** a check that fails if a default config can collect an on-demand file, or if a gate script names one (Trinity's `lint:ondemand-never-gated`). Canopy's `BENCH_FILES` exclude is the same idea for one tier.

### 4. Selection chosen by the tooling, with fallbacks (both repos)

- **Unit tests, Vitest:** use `--sinceLastRun`, not `--changed`. It works after commits and in worktrees, and reruns last-failed tests.
- **Who picks:** the coordinator (pi) and `run_check` / the slice gate (canopy) compute the slice from the diff. The agent asks for "the tests for this change", not for a list of files. This also gives the agent what TDAD found works: the names of the tests its change affects.
- **Full-suite fallbacks**, each verified as a blind spot above: a change to `package.json`, `pnpm-lock.yaml`, any `vitest.config.*` or `tsconfig*`, a setup file, or `.env*`; a new source file that no test loads.
- **Always-run set:** tests that read source text from disk instead of importing it. Canopy has 6 (found with `rg -l "readdirSync|globSync|readFileSync"` on test files). Mark them, for example `*.repo.test.ts`, so the selector can find them.
- **Report the skip:** every selected run prints "ran N of M test files; skipped M−N; reason". The full run at the merge batch is the safety net.
- **Expectation for canopy:** about 80% saved on leaf edits, about 25% on shared-module edits (measured). Shared modules have high fan-in, so the win depends on where the edit lands.
- **E2E:** do not use `--only-changed`. Two options:
  - **Declared map (cheap, checkable):** each spec carries a `@feature:<folder>` tag, plus a check that every `src/features/*` folder is either tagged by a spec or listed as having no E2E. Selection runs the tagged specs for the folders a diff touches. Shared code (`src/shared`, `src/app`) selects the full E2E set.
  - **Recorded map (precise, unverified):** collect V8 coverage per spec in Chromium and map it back to source through the build's source maps. Trinity and the pattern book describe this; I did not test its cost on a `vite build` + `preview` setup.

### 5. Speed: measure the git and wait costs first (canopy)

- 39 files that create real git repos take 25% of test time. Try one experiment: build the template repo once per worker and copy it, instead of `git init` plus commit per test. Measure with the existing ledger before and after.
- The suite grew from 43 s to 103 s since the last tuning while files went from 290 to 531. Re-run `.pi/bench/vbench.py` after each tier change so the ledger shows the effect.

### 6. Admission rule for new tests, enforced (both repos, last)

- The rule, from Trinity, the Reddit thread and TDAD together: a new test names the failure it catches; it was seen failing before the fix; it extends an existing test when one covers the same behavior; it is a committed test only for money/auth/data integrity/parsers, a bug that came back, or a failure a user would not notice. Everything else is a one-off probe recorded in the hand-back.
- **Enforce it with data we already keep:** the `pi-check` ledger records every run. A slice check can require, for each new test file in the diff, a recorded failing run of that file before the passing one. This design is unverified; the ledger stores commands, so matching a file to a run needs checking.
- **Put the count in review:** the slice summary states tests added and removed. Review asks what each new test protects.
- **Do not** add more procedure to the `tdd` skill as the fix. TDAD measured procedural TDD instructions without test context making regressions worse.

### 7. Prune with evidence, not judgment (both repos, ongoing)

- Run Stryker on one module at a time, on demand, where silent bugs cost the most (merge, checks, ledger). Delete a test only when it catches no mutant, or only mutants other tests also catch; then review the list by hand, because Nexus found both its human and its automated delete lists wrong.
- In our sample, the canopy shared modules had no deletion candidates. Expect the main value to be the surviving mutants, which show assertions to add.

## What not to do

- Rely on `CLAUDE.md`/`AGENTS.md` sentences alone to limit tests. Every source that tried it reports it did not hold.
- Let the agent choose which tests confirm its change.
- Use `vitest --changed` in agent loops, or `playwright --only-changed` for E2E.
- Turn on `pipefail` as the exit-code fix.
- Delete tests from an AI-generated list without checking each one.
- Buy speed by raising worker counts. Canopy's ledger and the E2E config both measured more workers as slower past a point.

## Reproduce

```sh
# Canopy full run with time and memory (repo root)
/usr/bin/time -l pnpm exec vitest run --reporter=json --outputFile=/tmp/canopy.json

# Selection after one edit (scratch worktree)
pnpm exec vitest list --filesOnly --changed | rg -c '^\['
pnpm exec vitest run --sinceLastRun

# Exit-code masking
pi-check run --cwd . -- bash -c 'false | tail -1'   # records pass
bash -o pipefail -c 'seq 1 200000 | head -1'; echo $?   # 141

# Playwright selection without running browsers
pnpm exec playwright test --list --only-changed

# Mutation testing on two modules (stryker.json)
# { "testRunner": "vitest", "plugins": ["@stryker-mutator/vitest-runner"],
#   "vitest": { "configFile": "packages/shared/vitest.config.ts", "dir": "packages/shared", "related": false },
#   "mutate": ["packages/shared/src/features/journal/finish.ts"], "coverageAnalysis": "perTest" }
pnpm exec stryker run stryker.json
```
