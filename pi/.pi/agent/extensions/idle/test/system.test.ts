import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type { Heartbeat } from "../logic.ts";
import {
  closeInstances,
  heartbeatPath,
  isLivePi,
  readHeartbeats,
  writeHeartbeat,
} from "../system.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-idle-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function heartbeat(pid: number): Heartbeat {
  return {
    version: 1,
    pid,
    cwd: "/x",
    startedAt: 1,
    busy: false,
    isSubagent: false,
    updatedAt: 1,
  };
}

describe("heartbeat files", () => {
  it("writes atomically with no tmp leftovers and reads back", () => {
    writeHeartbeat(heartbeat(111), dir);
    writeHeartbeat({ ...heartbeat(111), busy: true }, dir);
    assert.deepEqual(readdirSync(dir), ["111.json"]);
    assert.equal(readHeartbeats(dir).get(111)?.busy, true);
  });

  it("ignores corrupt files and files whose name does not match the pid", () => {
    writeFileSync(join(dir, "222.json"), "{");
    writeFileSync(heartbeatPath(333, dir), JSON.stringify(heartbeat(444)));
    const heartbeats = readHeartbeats(dir);
    assert.equal(heartbeats.has(222), false);
    assert.equal(heartbeats.has(333), false);
    assert.equal(heartbeats.has(444), false);
  });
});

describe("liveness", () => {
  it("rejects a live non-pi process and a dead pid", async () => {
    const child = spawn("sleep", ["30"]);
    try {
      assert.equal(isLivePi(child.pid ?? 0), false);
    } finally {
      child.kill("SIGKILL");
    }
    assert.equal(isLivePi(999_999), false);
  });

  it("never signals a non-pi process", async () => {
    const child = spawn("sleep", ["30"]);
    try {
      const result = await closeInstances([child.pid ?? 0], 200);
      assert.deepEqual(result.skipped, [child.pid]);
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("never signals itself", async () => {
    const result = await closeInstances([process.pid], 50);
    assert.deepEqual(result.skipped, [process.pid]);
    assert.ok(existsSync("/"));
  });
});
