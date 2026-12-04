import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  type RequestInput,
  TestCoordinator,
  type TestResult,
  type TestsConfig,
} from "../test-coordinator/coordinator.ts";
import type { FeedInput } from "../test-coordinator/feed.ts";
import { parseTestsConfig } from "../test-coordinator/host.ts";
import { parseTestRules } from "../test-coordinator/rules.ts";

const GB = 1024 ** 3;
const RULE_TEXT = `
groups:
  browser:
    commands: ["/fake-browser/"]
safe:
  commands: ["true", "test"]
`;
const RULES = parseTestRules(RULE_TEXT);

let root: string;
let repo: string;
let coordinators: TestCoordinator[] = [];

function git(...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-C",
      repo,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=t",
      ...args,
    ],
    { encoding: "utf8" },
  ).trim();
}

function commit(file: string, text: string): void {
  writeFileSync(join(repo, file), text);
  git("add", "-A");
  git("commit", "-q", "-m", `edit ${file}`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-reuse-"));
  process.env.PI_TEST_STATE_DIR = join(root, "state");
  process.env.PI_TEST_RESULTS_DIR = join(root, "results");
  process.env.PI_MEMORY_DIR = join(root, "memory");
  process.env.PI_TEST_RULES_GLOBAL = join(root, "rules.yml");
  writeFileSync(process.env.PI_TEST_RULES_GLOBAL, RULE_TEXT);
  repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  commit("app.ts", "a");
});
afterEach(async () => {
  for (const c of coordinators) await c.shutdown();
  coordinators = [];
  delete process.env.PI_TEST_STATE_DIR;
  delete process.env.PI_TEST_RESULTS_DIR;
  delete process.env.PI_MEMORY_DIR;
  delete process.env.PI_TEST_RULES_GLOBAL;
  rmSync(root, { recursive: true, force: true });
});

function make(config: Partial<TestsConfig> = {}) {
  const delivered = new Map<string, string>();
  const started = new Set<string>();
  const c = new TestCoordinator({
    sessionId: "reuse-session",
    config: { gateRecheckSeconds: 0.2, ...config },
    deliver: (r, text) => delivered.set(r.requestId, text),
    probe: async () => ({ freeBytes: 64 * GB, load1: 0, cores: 8 }),
    rules: () => ({ rules: RULES, errors: [] }),
    onActivity: (e: FeedInput) => {
      if (e.kind === "exec_start") started.add(e.requestId);
    },
  });
  coordinators.push(c);
  return { c, delivered, started };
}

function ask(c: TestCoordinator, over: Partial<RequestInput> = {}): string {
  return c.submit({
    requester: "b1",
    replyTo: "x",
    cwd: repo,
    test: "true",
    ...over,
  }).requestId;
}

function result(id: string): TestResult {
  return JSON.parse(
    readFileSync(join(root, "results", id, "result.json"), "utf8"),
  );
}

async function drain(c: TestCoordinator): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await c.idle();
    if (!c.snapshot().active.length) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("coordinator did not drain");
}

async function pass(
  c: TestCoordinator,
  over: Partial<RequestInput> = {},
): Promise<string> {
  const id = ask(c, over);
  await drain(c);
  assert.equal(result(id).status, "passed");
  return id;
}

describe("coordinator reuses a recent pass", () => {
  it("reuses a pass at the same HEAD on a clean tree, for any requester, across restarts", async () => {
    const { c, delivered, started } = make();
    const first = await pass(c);
    assert.ok(started.has(first));
    const head = git("rev-parse", "HEAD");
    assert.equal(result(first).head, head);
    assert.equal(result(first).clean, true);

    const again = ask(c, { requester: "someone-else" });
    await drain(c);
    assert.ok(started.has(again));
    const res = result(again);
    assert.equal(res.status, "passed");
    assert.ok(res.reusedFrom);
    assert.match(res.detail ?? "", /reused/);
    assert.match(delivered.get(again) ?? "", /PASSED/);
    assert.match(delivered.get(again) ?? "", /Detail: reused/);

    await c.shutdown();
    const { c: c2, started: started2 } = make();
    const afterRestart = ask(c2, { requester: "b3" });
    await drain(c2);
    assert.ok(started2.has(afterRestart));
    assert.ok(result(afterRestart).reusedFrom);
  });

  it("reuses a pass on the same stable dirty tree", async () => {
    const { c, started } = make();
    await pass(c);
    writeFileSync(join(repo, "untracked.ts"), "x");
    const id = await pass(c);
    assert.ok(started.has(id));
    assert.equal(result(id).clean, false);
    assert.equal(result(id).reusedFrom, undefined);
    const next = await pass(c);
    assert.ok(started.has(next));
    assert.ok(result(next).reusedFrom);
  });

  it("runs again at a new HEAD", async () => {
    const { c, started } = make();
    await pass(c);
    commit("app.ts", "b");
    const id = await pass(c);
    assert.ok(started.has(id));
  });

  it("runs again with force: true", async () => {
    const { c, started } = make();
    await pass(c);
    const id = await pass(c, { force: true });
    assert.ok(started.has(id));
    assert.equal(result(id).reusedFrom, undefined);
  });

  it("runs again once the pass is older than tests.reusePassMs", async () => {
    const { c, started } = make({ reusePassMs: 100 });
    await pass(c);
    await new Promise((r) => setTimeout(r, 150));
    const id = await pass(c);
    assert.ok(started.has(id));
  });

  it("does not reuse a pass of another command or setup", async () => {
    const { c, started } = make();
    await pass(c);
    const other = await pass(c, { test: "true --other" });
    assert.ok(started.has(other));
    const withSetup = await pass(c, { setup: "true" });
    assert.ok(started.has(withSetup));
  });

  it("never reuses a FAIL", async () => {
    const { c, started } = make();
    const flag = join(root, "flag");
    const test = `test -f ${flag}`;
    const failed = ask(c, { test });
    await drain(c);
    assert.equal(result(failed).status, "failed");
    const failedAgain = ask(c, { test });
    await drain(c);
    assert.ok(started.has(failedAgain));
    assert.equal(result(failedAgain).status, "failed");

    writeFileSync(flag, "");
    const passed = await pass(c, { test });
    assert.ok(started.has(passed));
    const reused = ask(c, { test });
    await drain(c);
    assert.ok(result(reused).reusedFrom);
    assert.ok(existsSync(join(root, "results", reused, "result.json")));
  });

  it("tests.reusePassMs is read from config and 0 turns reuse off", async () => {
    assert.equal(parseTestsConfig({}).reusePassMs, 30 * 60_000);
    assert.equal(
      parseTestsConfig({ tests: { reusePassMs: 5_000 } }).reusePassMs,
      5_000,
    );
    assert.equal(
      parseTestsConfig({ tests: { reusePassMs: 0 } }).reusePassMs,
      0,
    );
    assert.equal(
      parseTestsConfig({ tests: { reusePassMs: -1 } }).reusePassMs,
      30 * 60_000,
    );
    const { c, started } = make({ reusePassMs: 0 });
    await pass(c);
    const id = await pass(c);
    assert.ok(started.has(id));
  });
});
