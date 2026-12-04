import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import {
  lockRun,
  lockStatus,
  type LockRunSummary,
} from "../test-coordinator/lock-run.ts";
import {
  listLocks,
  recordProcessGroup,
  release,
  tryAcquire,
} from "../test-coordinator/locks.ts";

let root: string;
let oldState: string | undefined;
const strayPids = new Set<number>();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-lock-run-"));
  oldState = process.env.PI_TEST_STATE_DIR;
  process.env.PI_TEST_STATE_DIR = join(root, "state");
});

afterEach(() => {
  if (oldState === undefined) delete process.env.PI_TEST_STATE_DIR;
  else process.env.PI_TEST_STATE_DIR = oldState;
  for (const pid of strayPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  strayPids.clear();
  rmSync(root, { recursive: true, force: true });
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("condition timed out");
    await delay(25);
  }
}

function run(
  label: string,
  script: string,
  options: {
    groups?: string[];
    exclusiveGroups?: string[];
    env?: NodeJS.ProcessEnv;
    timeoutSeconds?: number;
  } = {},
): Promise<LockRunSummary> {
  return lockRun({
    argv: [process.execPath, "-e", script],
    cwd: root,
    env: { ...process.env, ...options.env },
    groups: options.groups ?? ["unit"],
    exclusiveGroups: options.exclusiveGroups ?? ["browser"],
    label,
    caller: "test",
    callerRef: `case:${label}`,
    timeoutSeconds: options.timeoutSeconds,
  });
}

function lines(
  path: string,
): Array<{ name: string; event: string; at: number }> {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function intervalScript(path: string, name: string, ms: number): string {
  return `
    const fs = require("node:fs");
    const p = ${JSON.stringify(path)};
    const put = event => fs.appendFileSync(p, JSON.stringify({ name: ${JSON.stringify(name)}, event, at: Date.now() }) + "\\n");
    put("start"); setTimeout(() => { put("end"); process.exit(0); }, ${ms});
  `;
}

describe("lockRun", () => {
  it("never overlaps two browser-group runs", async () => {
    const events = join(root, "events.jsonl");
    const [a, b] = await Promise.all([
      run("a", intervalScript(events, "a", 180), { groups: ["browser"] }),
      run("b", intervalScript(events, "b", 180), { groups: ["browser"] }),
    ]);
    assert.equal(a.outcome, "pass");
    assert.equal(b.outcome, "pass");
    const all = lines(events);
    const aEnd = all.find(
      (event) => event.name === "a" && event.event === "end",
    );
    const bStart = all.find(
      (event) => event.name === "b" && event.event === "start",
    );
    const bEnd = all.find(
      (event) => event.name === "b" && event.event === "end",
    );
    const aStart = all.find(
      (event) => event.name === "a" && event.event === "start",
    );
    assert.ok(aStart && aEnd && bStart && bEnd);
    assert.ok(
      aEnd.at <= bStart.at || bEnd.at <= aStart.at,
      JSON.stringify(all),
    );
  });

  it("allows non-browser heavy work beside browser and reports overlap", async () => {
    const events = join(root, "events.jsonl");
    const browser = run("browser", intervalScript(events, "browser", 300), {
      groups: ["browser"],
    });
    await until(() =>
      listLocks().holders.some((holder) => holder.label === "browser"),
    );
    const heavy = await run(
      "typecheck",
      intervalScript(events, "typecheck", 120),
      {
        groups: ["typescript"],
      },
    );
    await browser;
    assert.ok(heavy.overlapped.includes("browser"), JSON.stringify(heavy));
    const all = lines(events);
    const browserStart = all.find(
      (event) => event.name === "browser" && event.event === "start",
    );
    const browserEnd = all.find(
      (event) => event.name === "browser" && event.event === "end",
    );
    const heavyStart = all.find(
      (event) => event.name === "typecheck" && event.event === "start",
    );
    assert.ok(browserStart && browserEnd && heavyStart);
    assert.ok(
      browserStart.at <= heavyStart.at && heavyStart.at < browserEnd.at,
    );
  });

  it("PI_CHECK=off bypasses the holder but preserves the command exit code", async () => {
    const summary = await run("bypass", "process.exit(7)", {
      env: { PI_CHECK: "off" },
    });
    assert.equal(summary.outcome, "bypassed");
    assert.equal(summary.exitCode, 7);
    assert.deepEqual(lockStatus().holders, []);
  });

  it("a live ancestor PI_CHECK_HOLDER nests without taking another lock", async () => {
    const acquired = tryAcquire({
      requestId: "outer",
      sessionId: "test",
      repo: null,
      cwd: root,
      command: "outer",
      mode: "shared",
      groups: ["browser"],
      deadline: Date.now() + 30_000,
      label: "outer",
      caller: "test",
    });
    assert.equal(acquired.ok, true);
    try {
      const summary = await run("nested", "process.exit(0)", {
        groups: ["browser"],
        env: { PI_CHECK_HOLDER: "outer" },
      });
      assert.equal(summary.outcome, "pass");
      assert.deepEqual(
        listLocks().holders.map((holder) => holder.requestId),
        ["outer"],
      );
    } finally {
      release("outer");
    }
  });

  it("ignores a stale PI_CHECK_HOLDER", async () => {
    const summary = await run("stale", "process.exit(0)", {
      groups: ["browser"],
      env: { PI_CHECK_HOLDER: "gone" },
    });
    assert.equal(summary.outcome, "pass");
    assert.ok(summary.id !== "gone");
    assert.deepEqual(lockStatus().holders, []);
  });

  it("times out with 124 and releases its holder", async () => {
    const summary = await run("timeout", "setInterval(() => {}, 1000)", {
      groups: ["browser"],
      timeoutSeconds: 0.1,
    });
    assert.equal(summary.outcome, "timeout");
    assert.equal(summary.exitCode, 124);
    assert.deepEqual(lockStatus().holders, []);
  });

  it("kills a detached child in a new process group when the command exits", async () => {
    const pidFile = join(root, "detached.pid");
    const script = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      child.unref(); fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      setTimeout(() => process.exit(0), 400);
    `;
    const summary = await run("detached", script, { groups: ["browser"] });
    const pid = Number(readFileSync(pidFile, "utf8"));
    strayPids.add(pid);
    await until(() => !alive(pid));
    strayPids.delete(pid);
    assert.equal(summary.outcome, "pass");
    assert.ok(summary.orphansKilled >= 1);
  });

  it("the next caller reclaims a crashed wrapper and kills its child", async () => {
    const moduleUrl = pathToFileURL(
      join(import.meta.dirname, "..", "test-coordinator", "lock-run.ts"),
    ).href;
    const childPidFile = join(root, "crashed-child.pid");
    const script = `
      import { lockRun } from ${JSON.stringify(moduleUrl)};
      await lockRun({
        argv: [process.execPath, "-e", ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid)); setInterval(() => {}, 1000)`)}],
        cwd: ${JSON.stringify(root)}, env: process.env, groups: ["browser"], exclusiveGroups: ["browser"],
        label: "crashed", caller: "test", timeoutSeconds: 30
      });
    `;
    const wrapper = spawn(process.execPath, ["-e", script], {
      env: { ...process.env, PI_TEST_STATE_DIR: process.env.PI_TEST_STATE_DIR },
      stdio: "ignore",
    });
    await until(() => existsSync(childPidFile));
    const childPid = Number(readFileSync(childPidFile, "utf8"));
    strayPids.add(childPid);
    await until(() =>
      listLocks().holders.some((holder) => holder.label === "crashed"),
    );
    wrapper.kill("SIGKILL");
    await new Promise((resolve) => wrapper.once("exit", resolve));

    const next = await run("next", "process.exit(0)", { groups: ["browser"] });
    assert.equal(next.outcome, "pass");
    await until(() => !alive(childPid));
    strayPids.delete(childPid);
  });

  it("reclaims a holder whose lease expired", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        detached: true,
        stdio: "ignore",
      },
    );
    const pid = child.pid;
    assert.ok(pid);
    child.unref();
    strayPids.add(pid);
    assert.equal(
      tryAcquire({
        requestId: "expired",
        sessionId: "test",
        repo: null,
        cwd: root,
        command: "expired",
        mode: "shared",
        groups: ["browser"],
        deadline: Date.now() - 1,
        label: "expired",
        caller: "test",
      }).ok,
      true,
    );
    recordProcessGroup("expired", pid);
    const next = await run("after-expiry", "process.exit(0)", {
      groups: ["browser"],
    });
    assert.equal(next.outcome, "pass");
    await until(() => !alive(pid));
    strayPids.delete(pid);
  });
});
