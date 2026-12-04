import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  gateAllows,
  parseMeminfo,
  parseVmStat,
} from "../test-coordinator/gate.ts";
import {
  abandon,
  corruptRecords,
  effectiveDeadline,
  type LockSpec,
  listLocks,
  processStartTime,
  recordProcessGroup,
  release,
  tryAcquire,
  withMutex,
} from "../test-coordinator/locks.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tc-locks-"));
  process.env.PI_TEST_STATE_DIR = dir;
});
afterEach(() => {
  delete process.env.PI_TEST_STATE_DIR;
  rmSync(dir, { recursive: true, force: true });
});

function spec(
  requestId: string,
  groups: string[],
  mode: LockSpec["mode"] = "shared",
): LockSpec {
  return {
    requestId,
    sessionId: "s1",
    repo: null,
    cwd: "/tmp/x",
    command: "x",
    mode,
    groups,
  };
}

describe("locks", () => {
  it("serializes the same group, allows different groups", () => {
    assert.equal(tryAcquire(spec("a", ["browser"])).ok, true);
    const b = tryAcquire(spec("b", ["browser"]));
    assert.equal(b.ok, false);
    assert.match(b.ok ? "" : b.reason, /browser/);
    assert.equal(tryAcquire(spec("c", ["worktree:/other"])).ok, true);
    release("a");
    assert.equal(tryAcquire(spec("b", ["browser"])).ok, true);
  });

  it("A5: exclusive waits for holders and blocks new shared (writer priority)", () => {
    assert.equal(tryAcquire(spec("a", ["g1"])).ok, true);
    assert.equal(tryAcquire(spec("u", ["unknown"], "exclusive")).ok, false);
    const late = tryAcquire(spec("late", ["g2"]));
    assert.equal(late.ok, false);
    assert.match(late.ok ? "" : late.reason, /writer priority/);
    release("a");
    assert.equal(tryAcquire(spec("u", ["unknown"], "exclusive")).ok, true);
    assert.equal(tryAcquire(spec("late", ["g2"])).ok, false);
    release("u");
    assert.equal(tryAcquire(spec("late", ["g2"])).ok, true);
    assert.deepEqual(listLocks().waiters, []);
  });

  it("release of a waiting exclusive request clears its claim", () => {
    tryAcquire(spec("a", ["g1"]));
    tryAcquire(spec("u", [], "exclusive"));
    release("u");
    assert.equal(tryAcquire(spec("b", ["g2"])).ok, true);
  });

  it("A8: a holder with a dead PID is removed and the next request starts", () => {
    const holders = join(dir, "locks", "holders");
    mkdirSync(holders, { recursive: true });
    writeFileSync(
      join(holders, "dead.json"),
      JSON.stringify({
        ...spec("dead", ["browser"]),
        pid: 999_999,
        startTime: "x",
        at: 0,
      }),
    );
    assert.equal(tryAcquire(spec("next", ["browser"])).ok, true);
    assert.deepEqual(
      listLocks().holders.map((h) => h.requestId),
      ["next"],
    );
  });

  it("a crashed owner's lock lasts until its run's process group is gone", async () => {
    const run = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const pgid = run.pid ?? 0;
    const gone = new Promise((r) => run.once("exit", r));
    try {
      assert.equal(tryAcquire(spec("crashed", ["browser"])).ok, true);
      recordProcessGroup("crashed", pgid);
      // Simulate the coordinator dying without cleanup.
      const path = join(dir, "locks", "holders", "crashed.json");
      const record = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...record, pid: 999_999 }));

      const next = tryAcquire(spec("next", ["browser"]));
      assert.equal(next.ok, false, "must not overlap the orphaned run");
      await gone; // the orphan group was killed
      assert.equal(tryAcquire(spec("next", ["browser"])).ok, true);
    } finally {
      run.kill("SIGKILL");
    }
  });

  it("abandon keeps the lock while the run's group lives, even if this process lives on", async () => {
    const run = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const pgid = run.pid ?? 0;
    const gone = new Promise((r) => run.once("exit", r));
    try {
      assert.equal(tryAcquire(spec("stuck", ["browser"])).ok, true);
      recordProcessGroup("stuck", pgid);
      // Shutdown gave up waiting; this process (the owner) stays alive, as on /reload.
      abandon("stuck");
      assert.equal(
        tryAcquire(spec("next", ["browser"])).ok,
        false,
        "must not overlap the run that outlived shutdown",
      );
      await gone;
      assert.equal(tryAcquire(spec("next", ["browser"])).ok, true);
    } finally {
      run.kill("SIGKILL");
    }
  });

  it("abandon frees the lock at once when no group is alive", () => {
    assert.equal(tryAcquire(spec("done", ["browser"])).ok, true);
    abandon("done");
    assert.equal(tryAcquire(spec("next", ["browser"])).ok, true);
  });

  it("reads a v1 holder and gives it the compatibility lease", () => {
    const at = Date.now();
    const holders = join(dir, "locks", "holders");
    mkdirSync(holders, { recursive: true });
    writeFileSync(
      join(holders, "v1.json"),
      JSON.stringify({
        ...spec("v1", ["browser"]),
        pid: process.pid,
        startTime: processStartTime(process.pid),
        at,
      }),
    );
    const [record] = listLocks().holders;
    assert.ok(record);
    assert.equal(record.version, undefined);
    assert.equal(effectiveDeadline(record), at + 630_000);
  });

  it("quarantines a corrupt holder instead of blocking", () => {
    const holders = join(dir, "locks", "holders");
    mkdirSync(holders, { recursive: true });
    writeFileSync(join(holders, "broken.json"), "{not json");
    assert.deepEqual(listLocks().holders, []);
    assert.deepEqual(corruptRecords(), ["holders/corrupt-broken.json"]);
  });

  it("records blocked shared callers as waiters without blocking unrelated work", () => {
    assert.equal(tryAcquire(spec("browser-1", ["browser"])).ok, true);
    assert.equal(tryAcquire(spec("browser-2", ["browser"])).ok, false);
    assert.deepEqual(
      listLocks().waiters.map((record) => record.requestId),
      ["browser-2"],
    );
    assert.equal(tryAcquire(spec("typecheck", [])).ok, true);
  });

  describe("mutex", () => {
    let sleeper: ChildProcess | undefined;
    afterEach(() => sleeper?.kill("SIGKILL"));

    /** Leave a .mutex as if `pid` held it, created `ageMs` ago. */
    function fakeMutex(pid: number, ageMs: number): string {
      const mutex = join(dir, "locks", ".mutex");
      mkdirSync(mutex, { recursive: true });
      writeFileSync(
        join(mutex, "owner.json"),
        JSON.stringify({ pid, startTime: processStartTime(pid) }),
      );
      const t = (Date.now() - ageMs) / 1000;
      utimesSync(mutex, t, t);
      return mutex;
    }

    it("never breaks a mutex whose owner is alive, however old", () => {
      sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
      const mutex = fakeMutex(sleeper.pid ?? 0, 60_000);
      let entered = false;
      assert.throws(
        () => withMutex(() => (entered = true), { waitMs: 300 }),
        /mutex stuck/,
      );
      assert.equal(entered, false);
      assert.equal(existsSync(mutex), true);
    });

    it("breaks a mutex whose owner is dead at once", () => {
      fakeMutex(999_999, 0);
      assert.equal(
        withMutex(() => 7, { waitMs: 300 }),
        7,
      );
    });

    it("does not remove a mutex another process took over", () => {
      sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
      const pid = sleeper.pid ?? 0;
      const mutex = join(dir, "locks", ".mutex");
      withMutex(() => {
        // Simulate a breaker that replaced our mutex with its own.
        rmSync(mutex, { recursive: true, force: true });
        fakeMutex(pid, 0);
      });
      assert.equal(existsSync(mutex), true);
    });
  });

  it("A4: two processes never hold the same group at once", async () => {
    const fixture = join(import.meta.dirname, "fixtures", "lock-holder.ts");
    const runOne = (id: string) =>
      new Promise<{ start: number; end: number }>((resolve, reject) => {
        const child = spawn("bun", [fixture, id, "browser", "300"], {
          env: { ...process.env, PI_TEST_STATE_DIR: dir },
          stdio: ["ignore", "pipe", "inherit"],
        });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.on("exit", (code) =>
          code === 0
            ? resolve(JSON.parse(out))
            : reject(new Error(`exit ${code}: ${out}`)),
        );
      });
    const [a, b] = await Promise.all([runOne("p1"), runOne("p2")]);
    const [first, second] = a.start <= b.start ? [a, b] : [b, a];
    assert.ok(
      second.start >= first.end,
      `overlap: ${JSON.stringify({ a, b })}`,
    );
  });
});

describe("gate", () => {
  const cfg = { minFreeMemoryGb: 4, maxLoadPerCore: 0.8 };
  const GB = 1024 ** 3;

  it("A14: refuses a second run below the memory threshold but always allows one", () => {
    const low = { freeBytes: 2 * GB, load1: 0, cores: 10 };
    assert.equal(gateAllows(0, low, cfg).ok, true);
    assert.equal(gateAllows(1, low, cfg).ok, false);
    assert.equal(gateAllows(1, { ...low, freeBytes: 8 * GB }, cfg).ok, true);
  });

  it("ignores load average when memory remains above the floor", () => {
    const busy = { freeBytes: 16 * GB, load1: 15, cores: 10 };
    assert.equal(gateAllows(2, busy, cfg).ok, true);
  });

  it("parses vm_stat and meminfo", () => {
    const vm = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   100.
Pages active:                                 999.
Pages inactive:                               200.
Pages speculative:                             10.
Pages purgeable:                                1.
`;
    assert.equal(parseVmStat(vm), 311 * 16384);
    assert.equal(
      parseMeminfo("MemTotal: 10 kB\nMemAvailable:    2048 kB\n"),
      2048 * 1024,
    );
  });
});
