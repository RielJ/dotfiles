import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { bashVerdict } from "../test-coordinator/child.ts";
import { DEFAULT_TESTS_CONFIG } from "../test-coordinator/coordinator.ts";
import { TestHost, testEnvForChild } from "../test-coordinator/host.ts";
import { processStartTime } from "../test-coordinator/locks.ts";
import {
  CHAIN_ENV,
  deliveryHop,
  INBOX_ENV,
  parseChain,
  type ReplyHop,
  takeRequests,
  takeResults,
  writeRequest,
  type WireRequest,
} from "../test-coordinator/protocol.ts";
import { parseTestRules } from "../test-coordinator/rules.ts";

const GB = 1024 ** 3;
const RULES = parseTestRules(`
groups:
  browser:
    commands: ["/fake-browser/"]
safe:
  commands: ["true", "echo"]
`);

let root: string;
let host: TestHost | undefined;
const savedEnv = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-wire-"));
  process.env.PI_TEST_STATE_DIR = join(root, "state");
  process.env.PI_TEST_RESULTS_DIR = join(root, "results");
});
afterEach(async () => {
  await host?.shutdown();
  host = undefined;
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function dir(name: string): string {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  return d;
}

function liveHop(name: string): ReplyHop {
  return {
    name,
    inbox: dir(`${name}.tests`),
    pid: process.pid,
    startTime: processStartTime(process.pid),
  };
}

function deadHop(name: string): ReplyHop {
  // PID far above any real one on macOS/Linux defaults.
  return {
    name,
    inbox: dir(`${name}.tests`),
    pid: 4_000_000,
    startTime: "gone",
  };
}

function request(
  chain: ReplyHop[],
  test = "true",
  id = `t${Math.random().toString(36).slice(2, 8)}`,
): WireRequest {
  return {
    requestId: id,
    requester: chain[0]?.name ?? "x",
    cwd: dir("repo"),
    test,
    chain,
    submittedAt: Date.now(),
  };
}

function makeHost() {
  const inProcess: Array<{ text: string; details: Record<string, unknown> }> =
    [];
  host = new TestHost({
    sessionId: "wire-session",
    config: { ...DEFAULT_TESTS_CONFIG, gateRecheckSeconds: 0.2 },
    deliverInProcess: (text, details) => inProcess.push({ text, details }),
    probe: async () => ({ freeBytes: 64 * GB, load1: 0, cores: 8 }),
    rules: () => ({ rules: RULES, errors: [] }),
  });
  return { host, inProcess };
}

async function waitFor<T>(fn: () => T | undefined, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out");
}

describe("bash verdict in a child", () => {
  it("blocks a conflict-group command with a ready request_test call when a coordinator is reachable", () => {
    const v = bashVerdict("fake-browser --spec login", root, {
      depth: 1,
      coordinatorReachable: true,
      rules: RULES,
    });
    assert.equal(v.block, true);
    assert.match(v.reason ?? "", /group browser/);
    assert.match(
      v.reason ?? "",
      /request_test\(\{"test":"fake-browser --spec login"/,
    );
  });

  it("lets the same command run when no coordinator is reachable", () => {
    const v = bashVerdict("fake-browser --spec login", root, {
      depth: 1,
      coordinatorReachable: false,
      rules: RULES,
    });
    assert.equal(v.block, false);
  });

  it("A6: pnpm test:e2e reaching playwright through one script hop is blocked at depth 1 only", () => {
    const repo = dir("app");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({
        scripts: {
          "test:e2e": "pnpm run e2e:raw",
          "e2e:raw": "playwright test",
        },
      }),
    );
    const rules = parseTestRules(
      `groups:\n  browser:\n    commands: ["playwright"]\n`,
    );
    const child = bashVerdict("pnpm test:e2e", repo, {
      depth: 1,
      coordinatorReachable: true,
      rules,
    });
    assert.equal(child.block, true);
    assert.deepEqual(child.groups, ["browser"]);
    const top = bashVerdict("pnpm test:e2e", repo, {
      depth: 0,
      coordinatorReachable: true,
      rules,
    });
    assert.equal(top.block, false);
    assert.deepEqual(top.groups, ["browser"]);
  });

  it("never blocks safe or unrelated commands", () => {
    for (const cmd of ["true", "echo hi", "ls -la", "git status"]) {
      assert.equal(
        bashVerdict(cmd, root, {
          depth: 1,
          coordinatorReachable: true,
          rules: RULES,
        }).block,
        false,
        cmd,
      );
    }
  });
});

describe("file protocol", () => {
  it("round-trips requests and drops malformed files", () => {
    const inbox = dir("inbox");
    const r = request([liveHop("a")]);
    writeRequest(inbox, r);
    writeFileSync(join(inbox, "junk.json"), "{not json");
    writeFileSync(join(inbox, "wrong.json"), JSON.stringify({ requestId: 1 }));
    const got = takeRequests(inbox);
    assert.deepEqual(
      got.map((x) => x.requestId),
      [r.requestId],
    );
    assert.deepEqual(readdirSync(inbox), [], "every file is consumed");
  });

  it("parses a chain defensively", () => {
    assert.deepEqual(parseChain(undefined), []);
    assert.deepEqual(parseChain("nope"), []);
    assert.equal(
      parseChain(JSON.stringify([liveHop("a"), { bad: true }])).length,
      1,
    );
  });

  it("picks the first live hop", () => {
    const chain = [deadHop("child"), liveHop("parent")];
    assert.equal(deliveryHop(chain)?.hop.name, "parent");
    assert.equal(deliveryHop([deadHop("only")]), null);
  });
});

describe("child env", () => {
  it("top level hands out its inbox and itself as the only hop", () => {
    const { host: h } = makeHost();
    const env = testEnvForChild(h);
    assert.equal(env[INBOX_ENV], h.inbox);
    assert.deepEqual(
      parseChain(env[CHAIN_ENV]).map((x) => x.inbox),
      [null],
    );
  });

  it("a subagent passes the inbox on and puts itself at the head of the chain", () => {
    process.env[INBOX_ENV] = "/x/inbox";
    process.env[CHAIN_ENV] = JSON.stringify([
      { name: "orchestrator", inbox: null, pid: 1, startTime: "s" },
    ]);
    process.env.PI_SUBAGENT_SESSION = "/s/child.jsonl";
    process.env.PI_SUBAGENT_NAME = "mid";
    const env = testEnvForChild(null);
    assert.equal(env[INBOX_ENV], "/x/inbox");
    assert.deepEqual(
      parseChain(env[CHAIN_ENV]).map((x) => [x.name, x.inbox]),
      [
        ["mid", "/s/child.jsonl.tests"],
        ["orchestrator", null],
      ],
    );
  });

  it("a subagent with no coordinator above it passes nothing", () => {
    delete process.env[INBOX_ENV];
    assert.deepEqual(testEnvForChild(null), {});
  });
});

describe("host delivery", () => {
  it("runs a request from the inbox and writes the result to the requester", async () => {
    const { host: h } = makeHost();
    const child = liveHop("builder");
    const r = request([child, h.hop]);
    writeRequest(h.inbox, r);
    assert.deepEqual(h.poll(), [r.requestId]);
    const [res] = await waitFor(() => {
      const got = takeResults(child.inbox ?? "");
      return got.length ? got : undefined;
    });
    assert.equal(res?.requestId, r.requestId);
    assert.match(res?.text ?? "", /passed/i);
    assert.equal(res?.forwardedFrom, undefined);
  });

  it("passes force from the wire request to the coordinator", () => {
    const { host: h } = makeHost();
    const child = liveHop("builder");
    const forced = { ...request([child, h.hop]), force: true };
    const plain = request([child, h.hop], "true # plain");
    writeRequest(h.inbox, forced);
    writeRequest(h.inbox, plain);
    h.poll();
    const all = [
      ...(h.coordinator?.snapshot().active ?? []),
      ...(h.coordinator?.snapshot().recent ?? []),
    ];
    const byId = new Map(all.map((r) => [r.requestId, r]));
    assert.equal(byId.get(forced.requestId)?.force, true);
    assert.equal(byId.get(plain.requestId)?.force, false);
  });

  it("forwards to the parent when the requester has closed, with a note", async () => {
    const { host: h } = makeHost();
    const parent = liveHop("lead");
    const r = request([deadHop("builder"), parent, h.hop]);
    writeRequest(h.inbox, r);
    h.poll();
    const [res] = await waitFor(() => {
      const got = takeResults(parent.inbox ?? "");
      return got.length ? got : undefined;
    });
    assert.equal(res?.forwardedFrom, "builder");
    assert.match(
      res?.text ?? "",
      /has closed; this result was delivered to you instead/,
    );
  });

  it("falls back to the orchestrator in-process when every subagent hop is gone", async () => {
    const { host: h, inProcess } = makeHost();
    writeRequest(
      h.inbox,
      request([deadHop("builder"), deadHop("lead"), h.hop]),
    );
    h.poll();
    const got = await waitFor(() => (inProcess.length ? inProcess : undefined));
    assert.match(got[0]?.text ?? "", /delivered to you instead/);
  });

  it("reports a rejected request back to the requester", async () => {
    const { host: h } = makeHost();
    const child = liveHop("builder");
    const bad = { ...request([child, h.hop]), cwd: join(root, "missing-dir") };
    writeRequest(h.inbox, bad);
    h.poll();
    const results = await waitFor(() => {
      const got = takeResults(child.inbox ?? "");
      return got.length ? got : undefined;
    });
    assert.equal(results[0]?.requestId, bad.requestId);
  });
});
