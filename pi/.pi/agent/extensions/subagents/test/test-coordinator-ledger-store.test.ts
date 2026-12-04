import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

// @ts-ignore -- TS LSP cache misses this newly added module; tsc and runtime resolve it.
import {
  LedgerStore,
  type ResultRecord,
  type RunRecord,
} from "../test-coordinator/ledger/store.ts";
import {
  DEFAULT_MAX_PASS_AGE_MS,
  globalRulesPath,
  parseTestRules,
  rulesFromTexts,
} from "../test-coordinator/rules.ts";

const DAY = 24 * 60 * 60 * 1000;
let root: string;
let dbPath: string;
let logsRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-ledger-store-"));
  dbPath = join(root, "state", "ledger.sqlite");
  logsRoot = join(root, "results", "runs");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function result(overrides: Partial<ResultRecord> = {}): ResultRecord {
  return {
    repo: "example/repo",
    tree: "a".repeat(40),
    argv: ["pnpm", "test"],
    subdir: "",
    setup: "",
    env: "env-1",
    scope: "",
    outcome: "pass",
    exitCode: 0,
    durationMs: 1200,
    at: 1_700_000_000_000,
    logPath: join(logsRoot, "run.log"),
    caller: "subagent",
    callerRef: "thread:t1",
    label: "unit",
    commitSha: "b".repeat(40),
    ...overrides,
  };
}

function open(): LedgerStore {
  return new LedgerStore({ path: dbPath, logsRoot });
}

function runRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  const now = 1_800_000_000_000;
  return {
    id: `run-${Math.random()}`,
    label: "check",
    caller: "test",
    cwd: root,
    argv: ["pnpm", "test"],
    groups: ["unit"],
    queuedAt: now,
    startedAt: now,
    endedAt: now + 100,
    waitMs: 0,
    exitCode: 0,
    outcome: "pass",
    overlapped: [],
    load1AtStart: 1,
    freeGbAtStart: 8,
    logPath: join(logsRoot, `run-${Math.random()}.log`),
    orphansKilled: 0,
    ...overrides,
  };
}

function waitFor(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child exited ${code}: ${stderr}`));
    });
  });
}

describe("LedgerStore results", () => {
  it("returns a fresh matching pass and misses every key dimension", () => {
    const store = open();
    try {
      const entry = result();
      store.recordResult(entry);
      assert.deepEqual(
        store.findFreshPass({ key: entry, maxAgeMs: DAY, now: entry.at }),
        entry,
      );
      for (const changed of [
        result({ repo: "other/repo" }),
        result({ tree: "c".repeat(40) }),
        result({ argv: ["pnpm", "test:e2e"] }),
        result({ subdir: "packages/web/" }),
        result({ setup: "pnpm build" }),
        result({ env: "env-2" }),
        result({ scope: "/tmp/other-worktree" }),
      ]) {
        assert.equal(
          store.findFreshPass({ key: changed, maxAgeMs: DAY, now: entry.at }),
          undefined,
          JSON.stringify(changed.argv),
        );
      }
    } finally {
      store.close();
    }
  });

  it("does not return failures or expired passes", () => {
    const store = open();
    try {
      const entry = result();
      store.recordResult(entry);
      assert.equal(
        store.findFreshPass({
          key: entry,
          maxAgeMs: DAY,
          now: entry.at + DAY + 1,
        }),
        undefined,
      );
      store.recordResult(
        result({ outcome: "fail", exitCode: 1, at: entry.at + 10 }),
      );
      assert.equal(
        store.findFreshPass({ key: entry, maxAgeMs: DAY, now: entry.at + 10 }),
        undefined,
      );
    } finally {
      store.close();
    }
  });

  it("newer results replace older results for the same key", () => {
    const store = open();
    try {
      const old = result({ at: 100, label: "old" });
      const latest = result({ at: 200, label: "latest", durationMs: 2 });
      store.recordResult(old);
      store.recordResult(latest);
      assert.deepEqual(
        store.findFreshPass({ key: latest, maxAgeMs: DAY, now: 200 }),
        latest,
      );
      assert.equal(store.resultCount(), 1);
    } finally {
      store.close();
    }
  });

  it("creates a 0600 WAL database", () => {
    const store = open();
    try {
      assert.equal(statSync(dbPath).mode & 0o777, 0o600);
      assert.equal(store.journalMode(), "wal");
    } finally {
      store.close();
    }
  });

  it("two processes can record concurrently", async () => {
    const moduleUrl = pathToFileURL(
      join(import.meta.dirname, "..", "test-coordinator", "ledger", "store.ts"),
    ).href;
    const script = `
      import { LedgerStore } from ${JSON.stringify(moduleUrl)};
      const store = new LedgerStore({ path: process.env.DB_PATH, logsRoot: process.env.LOGS_ROOT });
      store.recordResult({
        repo: "r", tree: process.env.TREE, argv: ["test"], subdir: "", setup: "",
        env: "e", scope: "", outcome: "pass", exitCode: 0, durationMs: 1,
        at: Date.now(), logPath: process.env.LOGS_ROOT + "/" + process.env.TREE + ".log",
        caller: "unknown"
      });
      store.close();
    `;
    const run = (tree: string) =>
      spawn(process.execPath, ["-e", script], {
        env: {
          ...process.env,
          DB_PATH: dbPath,
          LOGS_ROOT: logsRoot,
          TREE: tree,
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
    await Promise.all([
      waitFor(run("a".repeat(40))),
      waitFor(run("b".repeat(40))),
    ]);
    const store = open();
    try {
      assert.equal(store.resultCount(), 2);
    } finally {
      store.close();
    }
  });
});

describe("LedgerStore report", () => {
  it("summarizes contention, waits, lease and orphan cleanup, and reuse", () => {
    const store = open();
    try {
      const at = 1_800_000_000_000;
      for (const record of [
        runRecord({
          id: "c-browser",
          groups: ["browser"],
          outcome: "contended",
          waitMs: 10,
          endedAt: at,
          orphansKilled: 1,
        }),
        runRecord({
          id: "r-browser",
          groups: ["browser"],
          rerunOf: "c-browser",
          waitMs: 20,
          endedAt: at,
        }),
        runRecord({
          id: "c-unit",
          outcome: "contended",
          waitMs: 30,
          endedAt: at,
        }),
        runRecord({ id: "r-unit", rerunOf: "c-unit", waitMs: 40, endedAt: at }),
        runRecord({
          id: "lease",
          outcome: "lease-killed",
          waitMs: 50,
          endedAt: at,
          orphansKilled: 2,
        }),
        runRecord({
          id: "reuse",
          outcome: "reused",
          waitMs: 0,
          endedAt: at,
          reusedFrom: "r-unit",
        }),
      ])
        store.recordRun(record);
      assert.deepEqual(store.report({ since: at - 1 }), {
        contendedBrowser: 1,
        contendedNonBrowser: 1,
        waitP50Ms: 30,
        waitP95Ms: 50,
        leaseKills: 1,
        orphanKills: 3,
        runsSavedByReuse: 1,
      });
      const cli = join(
        import.meta.dirname,
        "..",
        "test-coordinator",
        "cli",
        "pi-check.ts",
      );
      const output = execFileSync(
        process.execPath,
        [cli, "report", "--since", "7d"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PI_TEST_STATE_DIR: join(root, "state"),
            PI_TEST_RESULTS_DIR: join(root, "results"),
          },
        },
      );
      assert.match(output, /Contended reruns: 1 browser, 1 non-browser/);
      assert.match(output, /Lock wait: p50 30 ms, p95 50 ms/);
      assert.match(output, /Lease kills: 1/);
      assert.match(output, /Orphan processes killed: 3/);
      assert.match(output, /Runs saved by reuse: 1/);
    } finally {
      store.close();
    }
  });
});

describe("LedgerStore pruning", () => {
  it("removes rows and their logs after 30 days", () => {
    mkdirSync(logsRoot, { recursive: true });
    const oldResultLog = join(logsRoot, "old-result.log");
    const oldRunLog = join(logsRoot, "old-run.log");
    const freshLog = join(logsRoot, "fresh.log");
    for (const file of [oldResultLog, oldRunLog, freshLog])
      writeFileSync(file, "x");
    const now = 50 * DAY;
    const store = open();
    try {
      store.recordResult(result({ at: now - 31 * DAY, logPath: oldResultLog }));
      store.recordResult(
        result({ tree: "c".repeat(40), at: now - DAY, logPath: freshLog }),
      );
      store.recordRun({
        id: "old-run",
        label: "old",
        caller: "subagent",
        cwd: root,
        argv: ["pnpm", "test"],
        groups: ["browser"],
        queuedAt: now - 31 * DAY,
        startedAt: now - 31 * DAY,
        endedAt: now - 31 * DAY,
        waitMs: 0,
        exitCode: 0,
        outcome: "pass",
        overlapped: [],
        load1AtStart: 1,
        freeGbAtStart: 8,
        logPath: oldRunLog,
        orphansKilled: 0,
      });
      assert.deepEqual(store.prune({ now }), {
        resultsDeleted: 1,
        runsDeleted: 1,
        logsDeleted: 2,
      });
      assert.equal(existsSync(oldResultLog), false);
      assert.equal(existsSync(oldRunLog), false);
      assert.equal(existsSync(freshLog), true);
      assert.equal(store.resultCount(), 1);
      assert.equal(store.runCount(), 0);
    } finally {
      store.close();
    }
  });
});

describe("ledger rule fields", () => {
  it("old rule files parse with safe defaults", () => {
    const rules = parseTestRules(
      "groups:\n  browser:\n    commands: [playwright]\n",
    );
    assert.equal(rules.reuse, true);
    assert.equal(rules.maxPassAgeMs, DEFAULT_MAX_PASS_AGE_MS);
    assert.deepEqual(rules.neverReuse, []);
    assert.deepEqual(rules.produces, []);
    assert.deepEqual(rules.keyEnv, []);
    assert.deepEqual(rules.extraKeyPaths, []);
  });

  it("parses and merges repo ledger settings", () => {
    const rules = rulesFromTexts(
      `reuse: true\nmaxPassAge: 12h\nneverReuse: ["pnpm flaky"]\nproduces: ["tsc -b"]\nkeyEnv: [GLOBAL_TEST_DB]\nextraKeyPaths: [global.marker]\n`,
      `reuse: false\nmaxPassAge: 30m\nneverReuse: ["pnpm release"]\nproduces: ["vite build"]\nkeyEnv: [REPO_TEST_DB]\nextraKeyPaths: [repo.marker]\n`,
    );
    assert.equal(rules.reuse, false);
    assert.equal(rules.maxPassAgeMs, 30 * 60 * 1000);
    assert.deepEqual(rules.neverReuse, ["pnpm flaky", "pnpm release"]);
    assert.deepEqual(rules.produces, ["tsc -b", "vite build"]);
    assert.deepEqual(rules.keyEnv, ["GLOBAL_TEST_DB", "REPO_TEST_DB"]);
    assert.deepEqual(rules.extraKeyPaths, ["global.marker", "repo.marker"]);
  });

  it("rejects malformed settings and unknown keys", () => {
    assert.throws(
      () => parseTestRules("reuse: yes\n"),
      /reuse must be a boolean/,
    );
    assert.throws(() => parseTestRules("maxPassAge: forever\n"), /maxPassAge/);
    assert.throws(
      () => parseTestRules("neverReuse: nope\n"),
      /list of strings/,
    );
    assert.throws(() => parseTestRules("keyEnv: [TEST_SLOTS]\n"), /TEST_SLOTS/);
    assert.throws(
      () => parseTestRules("extraKeyPaths: [../secret]\n"),
      /relative/,
    );
    assert.throws(() => parseTestRules("newSetting: 1\n"), /unknown key/);
  });

  it("serialized old YAML remains accepted after the schema change", () => {
    const old = readFileSync(globalRulesPath(), "utf8");
    assert.doesNotThrow(() => parseTestRules(old));
  });
});
