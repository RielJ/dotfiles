---
name: test-suite-speed
description: "Cut test-suite wall time and CPU without losing coverage: measure cost per file and test, then fix the biggest first (wrong test level, oversized loops, slow setup, worker counts, running too much). Use for \"tests are slow\", \"the suite eats CPU\", or \"CI takes too long\"."
---

# Test suite speed

Make the suite cheaper to run, measured in wall time and CPU, while every behavior it protected stays protected. A speedup that drops coverage, adds retries or skips tests is a loss, whatever the clock says.

The measuring discipline (baseline with noise, one idea per variant, variant table, stop rules) is `benchmark-optimization-loop`; follow it for every change here. The judgment of whether a test is worth its cost is the value bar in `~/.pi/agent/skills/test-audit/references/value-bar.md`.

## Step 1: Baseline

Per suite, run it 3 times on a quiet machine (respect the repo's test locks and heavy-command wrappers; use a finite timeout) and record wall time, CPU time and test count:

```bash
/usr/bin/time -p <suite command> --reporter=junit --outputFile=/tmp/<suite>.xml   # Vitest
PLAYWRIGHT_JUNIT_OUTPUT_NAME=/tmp/e2e.xml /usr/bin/time -p <playwright command> --reporter=junit
/usr/bin/time -p <pytest command> --junitxml=/tmp/py.xml
python3 ~/.pi/agent/skills/test-suite-speed/scripts/slowest.py /tmp/<suite>.xml --top 15
```

`real` is wall time; `user + sys` is CPU time, the number that heats the machine and blocks parallel agents. `slowest.py` prints summed test time per file and per test with each one's share. Note the spread across the 3 runs.

Done when each suite has wall, CPU, test count, spread and a top-15 file and test list.

## Step 2: Find the costs

Attribute the total before fixing anything. Check these, biggest typical win first:

1. **Concentration.** A few files usually hold most of the time. Read the top files from `slowest.py` first; ignore anything under 2% until the big ones are done.
2. **Wrong level.** E2E tests that exercise an edge case, a format, a validation message or a unit conversion pay browser, server and GPU cost for a break a unit test catches in milliseconds. List E2E tests per feature next to the unit tests that already cover the same logic.
3. **Oversized loops.** Property-style tests that sweep thousands of seeds, frames, cycles or simulated hours. The bugs they find show up in the first few dozen cases; the rest is CPU. Look for loops over seeds, `for` up to large constants, simulated durations, and fake-timer advances in small steps.
4. **Setup cost.** Expensive work repeated per test: building fixtures, parsing large files, starting apps, migrating databases, Django settings reloads, browser logins. Hoist to a file-level or session-level fixture when the data is read-only; share auth state in Playwright with `storageState`.
5. **Real waiting.** Fixed sleeps, real timers, `networkidle`, polling with long intervals. Each one is idle wall time per test. Use fake timers or condition waits.
6. **Parallelism.** Too few workers leaves cores idle; too many fights over cores, GPU and memory, and raises CPU without lowering wall time. Measure 2 to 3 worker counts. In Vitest, check `pool`, `isolate` and `fileParallelism`: isolation per file is safe but costs startup; turn it off only for files proven free of shared state.
7. **Running too much.** Every change running every suite. Options: a fast smoke subset for the inner loop, `vitest related <files>` or `--changed`, Playwright `--only-changed` or `--last-failed`, cross-browser projects only on the tests tagged for them, and sharding in CI.

Done when the top costs are listed with seconds each, adding up to most of the summed time.

## Step 3: Fix, biggest cost first

For each cost, one variant at a time:

| Cost | Fix that keeps coverage |
|---|---|
| Wrong level | Write or point to the unit test that catches the same break; then delete the E2E variant and keep one E2E journey for the wiring |
| Oversized loop | Cut the iteration count to a small fixed set of seeds plus the known hard cases (the seeds that once failed, boundaries). Keep a large sweep behind an env flag for occasional runs if it found real bugs before |
| Setup | Hoist read-only setup; cache parsed fixtures; reuse login state; use transactions or truncation instead of rebuilding databases |
| Real waiting | Fake timers, condition waits, web-first assertions |
| Parallelism | Pick the worker count with the lowest wall time; between two close ones, take the lower CPU |
| Running too much | Add or tune the subset scripts; keep the full suite as the merge gate |

Each fix must keep the tests it touched able to fail: for a cut loop or a moved test, break the production behavior locally, see a test go red, then revert.

Done for a cost when its variant is measured (Step 1 commands, same machine state) and either promoted or rejected in the variant table.

## Step 4: Report

Before and after per suite: wall, CPU, test count, spread. The variant table. Every test removed or moved, with the test that now catches its break. Anything that got slower or lost coverage, and what you could not measure. Leave changes uncommitted.
