/**
 * The child side of request_test when the coordinator's owner goes away.
 * A child with a pending request parks until its result arrives, so a dead
 * owner must turn into a message, not a silent wait.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  installTestClient,
  isLongSleep,
  SLEEP_BLOCKED_REASON,
} from "../test-coordinator/child.ts";
import { processStartTime } from "../test-coordinator/locks.ts";
import {
  CHAIN_ENV,
  childResultInbox,
  INBOX_ENV,
  type ReplyHop,
  writeResult,
} from "../test-coordinator/protocol.ts";

type Tool = {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    update: undefined,
    ctx: { cwd: string },
  ) => Promise<unknown>;
};
type Sent = { content: string; details?: Record<string, unknown> };

function fakePi() {
  const tools = new Map<string, Tool>();
  const sent: Sent[] = [];
  const handlers = new Map<string, ((...a: unknown[]) => unknown)[]>();
  const pi = {
    registerTool: (t: Tool & { name: string }) => tools.set(t.name, t),
    on: (name: string, fn: (...a: unknown[]) => unknown) =>
      handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    sendMessage: (m: Sent) => sent.push(m),
  };
  const shutdown = () => {
    for (const fn of handlers.get("session_shutdown") ?? []) fn();
  };
  const fire = (name: string, ...args: unknown[]) =>
    (handlers.get(name) ?? []).map((fn) => fn(...args));
  return { pi, tools, sent, shutdown, fire };
}

let root: string;
const saved = { ...process.env };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-client-"));
  process.env.PI_TEST_STATE_DIR = root;
  process.env[INBOX_ENV] = join(root, "inbox", "s1");
  mkdirSync(process.env[INBOX_ENV] ?? "", { recursive: true });
  process.env.PI_SUBAGENT_SESSION = join(root, "child.jsonl");
  process.env.PI_SUBAGENT_NAME = "builder";
});
afterEach(() => {
  process.env = { ...saved };
  rmSync(root, { recursive: true, force: true });
});

function ownerHop(pid: number): ReplyHop {
  return {
    name: "orchestrator",
    inbox: null,
    pid,
    startTime: processStartTime(pid),
  };
}

async function waitFor<T>(fn: () => T | undefined, ms = 5_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("request_test client", () => {
  it("refuses a new request when the coordinator's owner is dead", async () => {
    process.env[CHAIN_ENV] = JSON.stringify([
      { name: "orchestrator", inbox: null, pid: 4_000_000, startTime: "gone" },
    ]);
    const { pi, tools, shutdown } = fakePi();
    installTestClient(pi as never);
    try {
      await assert.rejects(
        () =>
          tools
            .get("request_test")
            ?.execute("t1", { test: "echo hi" }, undefined, undefined, {
              cwd: root,
            }) ?? Promise.resolve(),
        /coordinator.*(ended|gone)/i,
      );
    } finally {
      shutdown();
    }
  });

  it("tells the agent and stops waiting when the owner dies with a request pending", async () => {
    const owner = spawn("sleep", ["30"], { stdio: "ignore" });
    const exited = new Promise((r) => owner.once("exit", r));
    process.env[CHAIN_ENV] = JSON.stringify([ownerHop(owner.pid ?? 0)]);
    const { pi, tools, sent, shutdown } = fakePi();
    const client = installTestClient(pi as never);
    try {
      await tools
        .get("request_test")
        ?.execute("t1", { test: "echo hi" }, undefined, undefined, {
          cwd: root,
        });
      assert.equal(client.pendingCount(), 1);
      owner.kill("SIGKILL");
      await exited;
      const msg = await waitFor(() =>
        sent.find((m) => /coordinator/i.test(m.content)),
      );
      assert.match(msg.content, /not run|rerun|run it directly/i);
      assert.equal(client.pendingCount(), 0);
    } finally {
      owner.kill("SIGKILL");
      shutdown();
    }
  });
});

function call(
  tools: Map<string, Tool>,
  name: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const tool = tools.get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.execute("c1", params, signal, undefined, { cwd: root }) as Promise<{
    content: { text: string }[];
    details: { requestId?: string };
  }>;
}

async function queue(tools: Map<string, Tool>): Promise<string> {
  const res = await call(tools, "request_test", { test: "echo hi" });
  const id = /Queued test (\S+)\./.exec(res.content[0]?.text ?? "")?.[1];
  if (!id) throw new Error("no request id");
  return id;
}

function deliverResult(requestId: string, text: string) {
  writeResult(childResultInbox(process.env.PI_SUBAGENT_SESSION ?? ""), {
    requestId,
    text,
  });
}

describe("wait_for_test", () => {
  it("returns the result as its output, not as a follow-up", async () => {
    const { pi, tools, sent, shutdown, fire } = fakePi();
    installTestClient(pi as never);
    try {
      fire("agent_start");
      const id = await queue(tools);
      const waiting = call(tools, "wait_for_test", {});
      setTimeout(() => deliverResult(id, "PASS just ci"), 200);
      const res = await waiting;
      assert.equal(res.content[0]?.text, "PASS just ci");
      assert.equal(res.details.requestId, id);
      await new Promise((r) => setTimeout(r, 1_500));
      assert.equal(sent.length, 0);
    } finally {
      shutdown();
    }
  });

  it("holds a result that lands mid-turn and hands it to a later wait at once", async () => {
    const { pi, tools, sent, shutdown, fire } = fakePi();
    const client = installTestClient(pi as never);
    try {
      fire("agent_start");
      const id = await queue(tools);
      deliverResult(id, "FAIL 2 tests");
      await new Promise((r) => setTimeout(r, 1_500));
      assert.equal(sent.length, 0, "not queued as a follow-up mid-turn");
      assert.equal(client.pendingCount(), 1, "a held result keeps the child parked");
      const res = await call(tools, "wait_for_test", { requestId: id });
      assert.equal(res.content[0]?.text, "FAIL 2 tests");
      assert.equal(client.pendingCount(), 0);
    } finally {
      shutdown();
    }
  });

  it("sends a held result as a follow-up once the turn ends", async () => {
    const { pi, tools, sent, shutdown, fire } = fakePi();
    installTestClient(pi as never);
    try {
      fire("agent_start");
      const id = await queue(tools);
      deliverResult(id, "PASS");
      await new Promise((r) => setTimeout(r, 1_500));
      assert.equal(sent.length, 0);
      fire("agent_end");
      const msg = await waitFor(() => sent[0]);
      assert.equal(msg.content, "PASS");
    } finally {
      shutdown();
    }
  });

  it("says so when nothing is pending, and times out without losing the result", async () => {
    const { pi, tools, sent, shutdown, fire } = fakePi();
    installTestClient(pi as never);
    try {
      const none = await call(tools, "wait_for_test", {});
      assert.match(none.content[0]?.text ?? "", /No test results are pending/);
      fire("agent_start");
      const id = await queue(tools);
      const res = await call(tools, "wait_for_test", { timeoutMinutes: 0.01 });
      assert.match(res.content[0]?.text ?? "", /still queued or running/);
      fire("agent_end");
      deliverResult(id, "PASS late");
      const msg = await waitFor(() => sent[0]);
      assert.equal(msg.content, "PASS late");
    } finally {
      shutdown();
    }
  });

  it("returns at once when the wait is cancelled", async () => {
    const { pi, tools, shutdown, fire } = fakePi();
    installTestClient(pi as never);
    try {
      fire("agent_start");
      await queue(tools);
      const ctrl = new AbortController();
      const waiting = call(tools, "wait_for_test", {}, ctrl.signal);
      ctrl.abort();
      const res = await waiting;
      assert.match(res.content[0]?.text ?? "", /cancelled/);
    } finally {
      shutdown();
    }
  });
});

describe("sleep block", () => {
  it("finds long sleeps and lets short ones pass", () => {
    for (const cmd of [
      "sleep 240",
      "sleep 4m; git log -1",
      "cd x && sleep 30 && cat out",
      "while true; do sleep 10; done",
      "sleep 5.5",
    ]) {
      assert.equal(isLongSleep(cmd), true, cmd);
    }
    for (const cmd of [
      "sleep 2; git commit -m x",
      "sleep 0.5",
      "echo nosleep 99",
      "pnpm test",
    ]) {
      assert.equal(isLongSleep(cmd), false, cmd);
    }
  });

  it("refuses a long sleep only while a test is pending", async () => {
    const { pi, tools, shutdown, fire } = fakePi();
    installTestClient(pi as never);
    const bash = (command: string) =>
      fire("tool_call", { toolName: "bash", input: { command }, toolCallId: "b" }, { cwd: root })[0];
    try {
      assert.equal(bash("sleep 240"), undefined);
      fire("agent_start");
      await queue(tools);
      assert.deepEqual(bash("sleep 240"), { block: true, reason: SLEEP_BLOCKED_REASON });
      assert.equal(bash("sleep 2"), undefined);
    } finally {
      shutdown();
    }
  });
});
