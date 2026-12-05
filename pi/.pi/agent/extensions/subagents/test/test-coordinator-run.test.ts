import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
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
  type ConsultFn,
  type ContentionEvidence,
  type TestCoordinator as Coordinator,
  TestCoordinator,
  type TestResult,
} from "../test-coordinator/coordinator.ts";
import type { FeedInput } from "../test-coordinator/feed.ts";
import { listLocks } from "../test-coordinator/locks.ts";
import { parseTestRules } from "../test-coordinator/rules.ts";

const GB = 1024 ** 3;
const RULES = parseTestRules(`
groups:
  browser:
    commands: ["/fake-browser/"]
safe:
  commands: ["sleep", "true", "/fake-safe/"]
contention:
  - pattern: "EADDRINUSE"
`);

let root: string;
let coordinator: Coordinator | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-run-"));
  process.env.PI_TEST_STATE_DIR = join(root, "state");
  process.env.PI_TEST_RESULTS_DIR = join(root, "results");
});
afterEach(async () => {
  await coordinator?.shutdown();
  coordinator = undefined;
  delete process.env.PI_TEST_STATE_DIR;
  delete process.env.PI_TEST_RESULTS_DIR;
  rmSync(root, { recursive: true, force: true });
});

function make(
  opts: {
    consult?: ConsultFn;
    onContention?: (e: ContentionEvidence) => void;
    onActivity?: (e: FeedInput) => void;
    rules?: typeof RULES;
  } = {},
) {
  const { rules = RULES, ...rest } = opts;
  const delivered = new Map<string, string>();
  const c = new TestCoordinator({
    sessionId: "test-session",
    config: { gateRecheckSeconds: 0.2 },
    deliver: (r, text) => delivered.set(r.requestId, text),
    probe: async () => ({ freeBytes: 64 * GB, load1: 0, cores: 8 }),
    rules: () => ({ rules, errors: [] }),
    ...rest,
  });
  coordinator = c;
  return { c, delivered };
}

function dir(name: string): string {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  return d;
}

function result(id: string): TestResult {
  return JSON.parse(
    readFileSync(join(root, "results", id, "result.json"), "utf8"),
  );
}

async function drain(c: Coordinator): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await c.idle();
    if (!c.snapshot().active.length) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("coordinator did not drain");
}

const overlaps = (a: TestResult, b: TestResult) =>
  (a.startedAt ?? 0) < (b.endedAt ?? 0) &&
  (b.startedAt ?? 0) < (a.endedAt ?? 0);

describe("coordinator", () => {
  it("A1: two browser requests never overlap", async () => {
    const { c } = make();
    const a = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("w1"),
      test: "sleep 0.4 # fake-browser",
    });
    const b = c.submit({
      requester: "b2",
      replyTo: "x",
      cwd: dir("w2"),
      test: "sleep 0.4 # fake-browser",
    });
    await drain(c);
    const [ra, rb] = [result(a.requestId), result(b.requestId)];
    assert.equal(ra.status, "passed");
    assert.equal(rb.status, "passed");
    assert.ok(!overlaps(ra, rb), JSON.stringify({ ra, rb }));
    assert.ok(ra.groups.includes("browser"));
  });

  it("a test piped into a filter keeps its failing exit code", async () => {
    const { c } = make();
    const fail = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("w1"),
      test: "echo 1 failed; exit 1 | tail -1",
    });
    const pass = c.submit({
      requester: "b2",
      replyTo: "x",
      cwd: dir("w2"),
      test: "seq 1 200000 | head -1",
    });
    await drain(c);
    assert.equal(result(fail.requestId).status, "failed");
    assert.equal(result(pass.requestId).status, "passed");
  });

  it("A2: safe requests in different worktrees overlap", async () => {
    const { c } = make();
    const a = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("w1"),
      test: "sleep 0.5",
    });
    const b = c.submit({
      requester: "b2",
      replyTo: "x",
      cwd: dir("w2"),
      test: "sleep 0.5",
    });
    await drain(c);
    assert.ok(overlaps(result(a.requestId), result(b.requestId)));
  });

  it("A3: two requests in the same worktree never overlap", async () => {
    const { c } = make();
    const w = dir("w1");
    const a = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: w,
      test: "sleep 0.3",
    });
    const b = c.submit({
      requester: "b2",
      replyTo: "x",
      cwd: w,
      test: "sleep 0.3",
    });
    await drain(c);
    assert.ok(!overlaps(result(a.requestId), result(b.requestId)));
  });

  it("A7: a timed-out run is killed with its children and its lock released", async () => {
    const { c, delivered } = make();
    // Sleep durations unique to this test process, so pgrep below cannot see
    // another test run's sleeps on the same machine.
    const base = 60_000 + (process.pid % 30_000);
    const r = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("w1"),
      test: `sleep ${base}1 & sleep ${base}2; wait`,
      timeoutMinutes: 0.02,
    });
    await drain(c);
    assert.equal(result(r.requestId).status, "timed out");
    assert.match(delivered.get(r.requestId) ?? "", /TIMED OUT/);
    // Killed children can still be listed for a moment while the OS reaps
    // them, so poll for up to ~2 s before asserting none are left.
    const pgrep = (): string => {
      try {
        return execFileSync("pgrep", ["-f", `sleep ${base}[12]`], {
          encoding: "utf8",
        }).trim();
      } catch {
        return ""; // pgrep exits 1 when nothing matches
      }
    };
    let left = pgrep();
    for (let i = 0; left !== "" && i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      left = pgrep();
    }
    assert.equal(left, "");
    assert.deepEqual(listLocks().holders, []);
  });

  it("a running holder records its test's process group", async () => {
    const { c } = make();
    const r = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("w1"),
      test: "sleep 6003",
      timeoutMinutes: 0.02,
    });
    let procs: number[] = [];
    for (let i = 0; i < 100 && !procs.length; i++) {
      await new Promise((res) => setTimeout(res, 20));
      const holder = listLocks().holders.find(
        (h) => h.requestId === r.requestId,
      );
      procs = (holder?.procs ?? []).map((p) => p.pgid);
    }
    assert.equal(procs.length, 1);
    process.kill(-(procs[0] ?? 0), 0); // throws if no such group
    await drain(c);
  });

  it("A9: a queued duplicate is superseded and keeps its position", async () => {
    const { c, delivered } = make();
    const w = dir("w1");
    const blocker = c.submit({
      requester: "z",
      replyTo: "x",
      cwd: dir("w0"),
      test: "sleep 0.6 # fake-browser",
    });
    await new Promise((r) => setTimeout(r, 100));
    const first = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: w,
      test: "sleep 0.1 # fake-browser",
    });
    const other = c.submit({
      requester: "b2",
      replyTo: "x",
      cwd: dir("w2"),
      test: "sleep 0.1 # fake-browser",
    });
    await new Promise((r) => setTimeout(r, 50));
    const again = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: w,
      test: "sleep 0.1 # fake-browser",
    });
    assert.equal(again.superseded, first.requestId);
    assert.match(delivered.get(first.requestId) ?? "", /SUPERSEDED/);
    const order = c.snapshot().active.map((r) => r.requestId);
    assert.ok(
      order.indexOf(again.requestId) < order.indexOf(other.requestId),
      order.join(","),
    );
    await drain(c);
    assert.ok(
      (result(again.requestId).startedAt ?? 0) <
        (result(other.requestId).startedAt ?? 0),
    );
    assert.equal(result(blocker.requestId).status, "passed");
  });

  it("A13: editing a file during the run is flagged", async () => {
    const { c, delivered } = make();
    const w = dir("repo");
    execFileSync("git", ["init", "-q", w]);
    writeFileSync(join(w, "app.ts"), "a");
    const r = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: w,
      test: "sleep 0.8",
    });
    await new Promise((res) => setTimeout(res, 400));
    writeFileSync(join(w, "app.ts"), "b");
    await drain(c);
    assert.deepEqual(result(r.requestId).treeChanged, ["app.ts"]);
    assert.match(
      delivered.get(r.requestId) ?? "",
      /tree changed during run: app\.ts/,
    );
  });

  it("unmatched with no consult runs exclusive; consult verdicts are cached", async () => {
    let calls = 0;
    const consult: ConsultFn = async () => {
      calls++;
      return { groups: ["db"], reason: "uses the shared postgres" };
    };
    const { c } = make({ consult });
    const r1 = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("w1"),
      test: "echo seed",
    });
    await drain(c);
    const r2 = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("w1"),
      test: "echo seed",
    });
    await drain(c);
    assert.equal(calls, 1);
    assert.ok(result(r1.requestId).groups.includes("db"));
    assert.ok(result(r2.requestId).groups.includes("db"));

    await c.shutdown();
    const { c: c2 } = make();
    const r3 = c2.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("w3"),
      test: "echo other",
    });
    await drain(c2);
    assert.equal(result(r3.requestId).exclusive, true);
  });

  it("A11: contention failure while overlapping is rerun alone and reported", async () => {
    const evidence: ContentionEvidence[] = [];
    const everythingSafe = { ...RULES, safe: ["/.*/"] };
    const { c, delivered } = make({
      onContention: (e) => evidence.push(e),
      rules: everythingSafe,
    });
    const w = dir("w1");
    const script = `if [ -f ${w}/marker ]; then echo ok; else touch ${w}/marker; echo "listen EADDRINUSE :::3000"; sleep 0.3; exit 1; fi`;
    c.submit({
      requester: "other",
      replyTo: "x",
      cwd: dir("w2"),
      test: "sleep 1",
    });
    const r = c.submit({ requester: "b1", replyTo: "x", cwd: w, test: script });
    await drain(c);
    const res = result(r.requestId);
    assert.equal(res.status, "passed");
    assert.equal(res.contention?.signature, "EADDRINUSE");
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].overlapped.length, 1);
    assert.match(delivered.get(r.requestId) ?? "", /rerun alone: passed/);
  });

  it("shutdown aborts queued requests, tells their requesters, and releases locks", async () => {
    const { c, delivered } = make();
    c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("w1"),
      test: "sleep 30 # fake-browser",
    });
    const q = c.submit({
      requester: "b2",
      replyTo: "x",
      cwd: dir("w2"),
      test: "sleep 30 # fake-browser",
    });
    await new Promise((r) => setTimeout(r, 300));
    await c.shutdown();
    assert.equal(
      c.snapshot().recent.find((r) => r.requestId === q.requestId)?.state,
      "aborted",
    );
    // A child waiting on this request must hear about it, or it parks forever.
    assert.match(delivered.get(q.requestId) ?? "", /abort/i);
    assert.deepEqual(listLocks().holders, []);
  });

  it("reports activity for the tester window, in order", async () => {
    const seen: FeedInput[] = [];
    const { c } = make({ onActivity: (e) => seen.push(e) });
    const a = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("act-a"),
      test: "sleep 0.3 # fake-browser",
    });
    const b = c.submit({
      requester: "b2",
      replyTo: "x",
      cwd: dir("act-b"),
      test: "sleep 0.1 # fake-browser",
    });
    await drain(c);
    const of = (id: string) =>
      seen
        .filter((e) => "requestId" in e && e.requestId === id)
        .map((e) => (e.kind === "state" ? `state:${e.state}` : e.kind));
    assert.deepEqual(of(a.requestId).slice(0, 2), [
      "request",
      "state:classifying",
    ]);
    assert.ok(of(a.requestId).includes("exec_start"));
    assert.ok(of(a.requestId).includes("state:running"));
    assert.equal(of(a.requestId).at(-1), "state:done");
    // b waited on a's lock, said why once, then ran after a ended.
    const waits = seen.filter(
      (e) => e.kind === "wait" && e.requestId === b.requestId,
    );
    assert.equal(waits.length, 1);
    assert.match(waits[0].kind === "wait" ? waits[0].reason : "", /browser/);
    const order = seen.map(
      (e) => `${e.kind}:${"requestId" in e ? e.requestId : ""}`,
    );
    assert.ok(
      order.indexOf(`exec_end:${a.requestId}`) <
        order.indexOf(`exec_start:${b.requestId}`),
    );
    const start = seen.find((e) => e.kind === "exec_start");
    assert.ok(
      start?.kind === "exec_start" && start.logPath.endsWith("output.log"),
    );
  });

  it("a throwing activity hook never breaks a run", async () => {
    const { c } = make({
      onActivity: () => {
        throw new Error("viewer gone");
      },
    });
    const a = c.submit({
      requester: "b1",
      replyTo: "x",
      cwd: dir("throw"),
      test: "true",
    });
    await drain(c);
    assert.equal(result(a.requestId).status, "passed");
  });
});
