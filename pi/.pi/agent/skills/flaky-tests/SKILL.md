---
name: flaky-tests
description: "Hunt flaky tests: reproduce each under repetition, load, shuffled order and parallel workers, fix the cause, prove it with repeated green runs. Use for \"flaky\", \"fails sometimes\", \"passes locally, fails in CI\", or \"fails only in the full suite\". Skip for a test that fails every time (systematic-debugging)."
---

# Flaky tests

A flaky test still has a cause. The goal is to find it and fix it in the test, the harness or the product. Retries, longer timeouts and skips only hide it. A test that fails at roughly the rate the product fails is a product bug, and it gets fixed in the product.

The polluter search (`find-polluter.sh`) and the condition-wait helper live in `~/.pi/agent/skills/systematic-debugging/references/flaky-tests.md`. Read it when a flake comes from leaked state or a fixed sleep.

## Step 1: Inventory

Gather flake candidates from every source the repo has:

- Tests the user named, CI runs that failed and then passed on rerun, and retry attempts in Playwright HTML or JUnit reports (`PLAYWRIGHT_JUNIT_INCLUDE_RETRIES=1`).
- The config: `retries` above 0, raised timeouts, tests tagged `@flaky` or `@quarantine`, or marked `skip`, `fixme` or `todo` with a comment about flakiness.
- Static leads: `bash ~/.pi/agent/skills/test-audit/scripts/prefilter.sh` and read the `SLEEP`, `NETWORKIDLE`, `FORCED`, `ONE_SHOT` and `BRITTLE_SELECTOR` lines.

Done when there is a list of candidates, each with where the evidence of flakiness came from. Static leads with no observed failure stay on the list as suspects, marked unconfirmed.

## Step 2: Reproduce

Run each candidate until it goes red. Flakes hide on a quiet machine, so escalate in this order and stop at the first that fails:

| Pressure | Playwright | Vitest | pytest |
|---|---|---|---|
| Repetition | `--repeat-each=30 --retries=0` | `--repeats=30 --retry=0` | `--count=30` with pytest-repeat, else a shell loop |
| Parallel workers | `--workers=<2x default>` | `--maxWorkers=<2x default>` | `-n auto` with pytest-xdist |
| Order | `--fully-parallel` with repetition | `--sequence.shuffle` | pytest-randomly (on once installed) |
| CPU load | the full suite running beside it, or busy loops: `for i in $(seq $(getconf _NPROCESSORS_ONLN)); do yes >/dev/null & done`, then `kill $(jobs -p)` | same | same |

Install a missing pytest plugin only for the hunt (`uv run --with pytest-repeat pytest ...`), not as a project dependency unless the user asks.

Respect the repo's machine-wide test locks and heavy-command wrappers; run the long loops in the background with a finite timeout. Record the failure rate (`failed/runs`) and the first failure's message, trace or screenshot.

Done when each candidate has a measured failure rate under a named pressure, or 0/N under all four (then it is a suspect only and drops out of Step 4 unless a static lead is convincing on its own).

## Step 3: Classify

Sort each reproduced flake by cause. The pressure that made it fail usually points at the row.

| Signal | Cause | Fix |
|---|---|---|
| Fails more under load or on slow runners | Test acts before the app is ready | Wait for the state the next step depends on: a web-first `expect`, the URL, a response, a readiness flag the app exposes |
| Click does nothing right after load | Handler not attached yet (hydration, map style not loaded) | Wait for the app's readiness signal, then act |
| Fixed sleep in the failing test | Timing guess | Condition wait (see the systematic-debugging reference). A sleep stays only when the behavior is itself timed, with a comment |
| Passes alone, fails in the suite or shuffled | State left by another test | Find the polluter; fix its cleanup, not the victim |
| Fails only with several workers | Shared account, record, port, file or GPU | Namespace by worker index, per-test data, free ports per run |
| Fails near midnight, month end, or in another timezone | Real clock or locale | Freeze the clock; pin timezone and locale |
| Fails after a slow third-party call | Live external dependency | Fixture or network-level mock |
| Element found, then stale or detached | Re-render between find and act | Locators re-query: act through the locator, hold no element handles |
| Click lands on the wrong thing | Animation or layout shift | Reduced motion in tests, or wait for the transition's end state |
| Locator matches several elements, or a different one after a change | Brittle locator | Role, label or test-id locator scoped to a stable container |
| Fails at about the backend's own error rate | Product bug | Reproduce outside the test and fix the product |
| Only the first run after start fails | Cold cache or cold start | Warm up in global setup, or wait on a health endpoint |

Done when each reproduced flake has one row and the evidence (trace, log line, failing order or worker count) that puts it there.

## Step 4: Fix and prove

For each flake, one at a time:

1. Fix the cause from Step 3. A change that only adds retries, raises a timeout or adds a skip is not a fix.
2. Rerun under the pressure that failed in Step 2, at least 3 times the runs it took to fail and never fewer than 20. Report it as `0/N under <pressure>`.
3. Run the file's whole suite once to check the fix broke nothing nearby.

Done when every fixed flake has `0/N` under its original pressure. A flake still failing after two different fixes goes to `systematic-debugging` with what you have learned.

## Quarantine

Quarantine only a flake you cannot fix now, and only for timing, harness or detector causes. A product bug is fixed, never quarantined. Rules:

- A quarantined test keeps running (tag it, for example `@quarantine`, and run the tag in a non-blocking job). It never counts as a pass.
- Each entry names an owner, the failure rate, the evidence, and an expiry of at most 14 days. Expired means unquarantined.
- Cap live entries at 10% of the suite (at least 1).
- Release it after 10 consecutive clean runs with the fix.

Record entries where the repo tracks work (for this setup, a ticket under `.pi/scratch/`).

## Report

Per flake: test id, failure rate and pressure before, cause row, fix (file:line), `0/N` after. Then suspects that never reproduced, quarantined tests with owner and expiry, and what you could not confirm. Leave changes uncommitted.
