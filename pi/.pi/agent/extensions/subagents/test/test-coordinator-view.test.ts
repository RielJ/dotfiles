import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { TestRequest } from "../test-coordinator/coordinator.ts";
import type { LockRecord } from "../test-coordinator/locks.ts";
import type { RuleLogEntry } from "../test-coordinator/rule-changes.ts";
import {
  MANUAL_RUNS_NOTE,
  renderRulesReport,
  renderTestsReport,
  testWidgetRows,
} from "../test-coordinator/view.ts";

const NOW = 1_000_000;

function req(over: Partial<TestRequest>): TestRequest {
  return {
    requestId: "t-1",
    requester: "builder-1",
    replyTo: "",
    cwd: "/repo",
    test: "pnpm test:e2e",
    sessionId: "me",
    submittedAt: NOW - 5_000,
    state: "waiting",
    key: "k",
    repo: null,
    scriptsHash: "",
    groups: ["browser"],
    exclusive: false,
    events: [],
    ...over,
  };
}

function lock(over: Partial<LockRecord>): LockRecord {
  return {
    requestId: "t-9",
    pid: 42,
    startTime: "x",
    sessionId: "other",
    repo: null,
    cwd: "/other",
    command: "playwright test",
    mode: "shared",
    groups: ["browser"],
    at: NOW - 60_000,
    ...over,
  };
}

describe("testWidgetRows", () => {
  it("shows running and queued requests, and other sessions' locks only", () => {
    const rows = testWidgetRows({
      sessionId: "me",
      active: [
        req({
          requestId: "a",
          state: "running",
          events: [{ at: NOW - 1_000, state: "running" }],
        }),
        req({
          requestId: "b",
          state: "waiting",
          waitReason: "browser held by t-9",
        }),
        req({ requestId: "c", state: "done" }),
      ],
      holders: [lock({ sessionId: "me" }), lock({})],
    });
    assert.equal(rows.length, 3);
    assert.equal(rows[0]?.detail, "running · browser");
    assert.equal(rows[0]?.startedAt, NOW - 1_000);
    assert.match(rows[1]?.detail ?? "", /^queued: browser held/);
    assert.equal(rows[2]?.tag, "other session");
    assert.equal(rows[2]?.detail, "holds browser");
  });

  it("labels exclusive and ungrouped runs", () => {
    const rows = testWidgetRows({
      sessionId: "me",
      active: [
        req({ state: "running", exclusive: true, groups: [] }),
        req({ state: "running", groups: [] }),
      ],
      holders: [],
    });
    assert.deepEqual(
      rows.map((r) => r.detail),
      ["running · exclusive", "running · parallel"],
    );
  });
});

describe("renderTestsReport", () => {
  const base = {
    sessionId: "me",
    active: [] as TestRequest[],
    recent: [] as TestRequest[],
    queues: [],
    holders: [] as LockRecord[],
    waiters: [] as LockRecord[],
    pendingDrafts: [],
    now: NOW,
  };

  it("empty state still carries the manual-runs note", () => {
    const text = renderTestsReport(base);
    assert.match(text, /Queue \(0\)\n {2}empty/);
    assert.match(text, /Locks held \(0\)/);
    assert.ok(text.endsWith(MANUAL_RUNS_NOTE));
  });

  it("lists other live sessions' queues, locks, recent results, and aborted runs from dead sessions", () => {
    const text = renderTestsReport({
      ...base,
      active: [
        req({
          requestId: "mine",
          state: "waiting",
          waitReason: "gate: load 9.1",
        }),
      ],
      recent: [
        req({
          requestId: "old",
          state: "done",
          result: {
            requestId: "old",
            status: "passed",
            durationMs: 75_000,
            groups: [],
            exclusive: false,
            logTail: "",
            resultDir: "/r",
            treeChanged: ["src/a.ts"],
            endedAt: NOW - 30_000,
          },
        }),
      ],
      queues: [
        {
          sessionId: "live",
          pid: 1,
          startTime: "",
          updatedAt: NOW,
          ended: false,
          live: true,
          requests: [req({ requestId: "theirs", state: "running" })],
        },
        {
          sessionId: "dead",
          pid: 2,
          startTime: "",
          updatedAt: NOW - 120_000,
          ended: false,
          live: false,
          requests: [req({ requestId: "lost", state: "aborted" })],
        },
      ],
      holders: [lock({ mode: "exclusive" })],
      waiters: [lock({ requestId: "t-w" })],
    });
    assert.match(text, /Queue \(2\)/);
    assert.match(text, /mine .*this session\] — gate: load 9.1/);
    assert.match(text, /theirs .*session live\]/);
    assert.match(text, /exclusive +t-9 .*pid 42, 60s ago/);
    assert.match(text, /waiting: t-w \(browser\)/);
    assert.match(
      text,
      /old +passed +1m15s .*30s ago\] \(tree changed: 1 file\(s\)\)/,
    );
    assert.match(text, /Aborted when their session ended \(1\)\n {2}lost/);
  });

  it("puts rule-file errors first", () => {
    const text = renderTestsReport({
      ...base,
      ruleErrors: ["/g.yaml: unknown key groupz"],
    });
    assert.match(
      text,
      /^Rule file errors \(the last good copy is in use\):\n {2}\/g\.yaml: unknown key groupz/,
    );
  });
});

describe("renderRulesReport", () => {
  it("shows applied, undone, and rejected changes with the diff of applied ones", () => {
    const decision = (
      id: string,
      decision: "approve" | "reject",
      at: number,
    ): RuleLogEntry =>
      ({
        kind: "decision",
        id,
        at,
        decision,
        reason: "dry run: 1 change, wanted",
        target: "global",
        path: "/g.yaml",
        existed: true,
        before: "",
        after: "",
        diff: "  groups:\n+   pg:\n+     commands: [x]",
      }) as RuleLogEntry;
    const text = renderRulesReport({
      now: NOW,
      drafts: [],
      log: [
        decision("r-a", "approve", NOW - 10_000),
        decision("r-b", "approve", NOW - 5_000),
        { kind: "undo", id: "r-b", at: NOW, path: "/g.yaml" },
        decision("r-c", "reject", NOW - 1_000),
      ],
    });
    assert.match(text, /Rule changes \(3\)/);
    assert.match(text, /r-c +rejected/);
    assert.match(text, /r-b +undone/);
    assert.match(text, /r-a +applied[\s\S]*\+ {3}pg:/);
    assert.match(text, /\/tests rules undo <id>/);
  });
});
