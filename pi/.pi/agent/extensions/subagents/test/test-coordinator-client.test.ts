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

import { installTestClient } from "../test-coordinator/child.ts";
import { processStartTime } from "../test-coordinator/locks.ts";
import {
  CHAIN_ENV,
  INBOX_ENV,
  type ReplyHop,
} from "../test-coordinator/protocol.ts";

type Tool = {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: undefined,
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
  return { pi, tools, sent, shutdown };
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
