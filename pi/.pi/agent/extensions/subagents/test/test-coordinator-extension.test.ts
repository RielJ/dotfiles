/**
 * Top-level wiring across session restarts. Children keep the env they were
 * spawned with, so /reload must not move the inbox they write to, and a
 * child spawned during teardown must not resurrect a host nobody shuts down.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { installTestCoordination } from "../test-coordinator/extension.ts";
import { INBOX_ENV } from "../test-coordinator/protocol.ts";

type Handler = (...a: unknown[]) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    registerTool: () => undefined,
    registerCommand: () => undefined,
    sendMessage: () => undefined,
    on: (name: string, fn: Handler) =>
      handlers.set(name, [...(handlers.get(name) ?? []), fn]),
  };
  const emit = async (name: string) => {
    for (const fn of handlers.get(name) ?? []) await fn({}, {});
  };
  return { pi, emit };
}

let root: string;
const saved = { ...process.env };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-ext-"));
  process.env.PI_TEST_STATE_DIR = root;
  delete process.env.TMUX; // no tester window from a test
  delete process.env[INBOX_ENV];
});
afterEach(() => {
  process.env = { ...saved };
  rmSync(root, { recursive: true, force: true });
});

function install() {
  const { pi, emit } = fakePi();
  const tc = installTestCoordination(pi as never, {
    configPaths: [],
    depth: 0,
  });
  return { tc, emit };
}

describe("test coordination across session restarts", () => {
  it("keeps the same inbox after /reload, so existing children still reach it", async () => {
    const first = install();
    await first.emit("session_start");
    const before = first.tc.envForChild()[INBOX_ENV];
    await first.emit("session_shutdown");

    // /reload loads the extension afresh in the same process.
    const second = install();
    await second.emit("session_start");
    try {
      assert.ok(before);
      assert.equal(second.tc.envForChild()[INBOX_ENV], before);
    } finally {
      await second.emit("session_shutdown");
    }
  });

  it("does not start a new host for a child spawned after shutdown", async () => {
    const { tc, emit } = install();
    await emit("session_start");
    await emit("session_shutdown");
    assert.deepEqual(tc.envForChild(), {});
    assert.equal(tc.host(), null);
  });

  it("starts again on the next session_start", async () => {
    const { tc, emit } = install();
    await emit("session_start");
    await emit("session_shutdown");
    await emit("session_start");
    try {
      assert.ok(tc.host());
    } finally {
      await emit("session_shutdown");
    }
  });
});
