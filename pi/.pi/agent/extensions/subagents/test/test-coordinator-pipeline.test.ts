import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";

import { lockRun, lockStatus } from "../test-coordinator/lock-run.ts";

const pipelineModulePath = "../test-coordinator/ledger/pipeline.ts";
const { runCheck } = await import(pipelineModulePath);
type CheckResult = Awaited<ReturnType<typeof runCheck>>;

let root: string;
let repo: string;
let counter: string;
let rules: string;
const originalEnv = new Map<string, string | undefined>();
const ENV_KEYS = [
  "PI_TEST_STATE_DIR",
  "PI_TEST_RESULTS_DIR",
  "PI_TEST_RULES_GLOBAL",
  "PI_MEMORY_DIR",
];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-pipeline-"));
  repo = join(root, "repo");
  counter = join(root, "counter.txt");
  rules = join(root, "test-conflicts.yaml");
  for (const key of ENV_KEYS) originalEnv.set(key, process.env[key]);
  process.env.PI_TEST_STATE_DIR = join(root, "state");
  process.env.PI_TEST_RESULTS_DIR = join(root, "results");
  process.env.PI_TEST_RULES_GLOBAL = rules;
  process.env.PI_MEMORY_DIR = join(root, "memory");
  writeFileSync(
    rules,
    `groups:\n  browser:\n    commands: [${JSON.stringify(basename(process.execPath))}]\n`,
  );
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  writeFileSync(join(repo, "app.txt"), "one\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const sink = () => new Writable({ write: (_chunk, _encoding, done) => done() });

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error("condition did not become true");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function count(): number {
  try {
    return readFileSync(counter, "utf8").trim().split("\n").filter(Boolean)
      .length;
  } catch {
    return 0;
  }
}

function countingArgv(extra = ""): string[] {
  return [
    process.execPath,
    "-e",
    `require("node:fs").appendFileSync(${JSON.stringify(counter)}, "x\\n"); ${extra}`,
  ];
}

function run(
  argv: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    force?: boolean;
    label?: string;
    timeoutMs?: number;
    noRerun?: boolean;
    output?: NodeJS.WritableStream;
  } = {},
): Promise<CheckResult> {
  return runCheck({
    argv,
    cwd: repo,
    env: { ...process.env, ...options.env },
    caller: "test",
    callerRef: "pipeline:test",
    label: options.label ?? "test command",
    force: options.force,
    timeoutMs: options.timeoutMs,
    noRerun: options.noRerun,
    stdout: options.output ?? sink(),
    stderr: options.output ?? sink(),
  });
}

function captureOutput(): {
  stream: NodeJS.WritableStream;
  text: () => string;
} {
  let value = "";
  const stream = new Writable({
    write: (chunk, _encoding, done) => {
      value += chunk.toString();
      done();
    },
  });
  return { stream, text: () => value };
}

async function startBlocker(
  durationMs = 1_800,
): Promise<{ running: ReturnType<typeof lockRun> }> {
  const running = lockRun({
    argv: [
      process.execPath,
      "-e",
      `setTimeout(() => process.exit(0), ${durationMs})`,
    ],
    cwd: repo,
    env: process.env,
    groups: ["unit"],
    exclusiveGroups: ["browser"],
    label: "overlap blocker",
    caller: "test",
    stdout: sink(),
    stderr: sink(),
  });
  await waitUntil(() =>
    lockStatus().holders.some((holder) => holder.label === "overlap blocker"),
  );
  return { running };
}

function runOutcomes(): string[] {
  const db = new DatabaseSync(join(root, "state", "ledger.sqlite"));
  try {
    return db
      .prepare("select outcome from runs order by started_at")
      .all()
      .map((row) => String(row.outcome));
  } finally {
    db.close();
  }
}

function cliPath(): string {
  return join(
    import.meta.dirname,
    "..",
    "test-coordinator",
    "cli",
    "pi-check.ts",
  );
}

function waitFor(child: ReturnType<typeof spawn>): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("check pipeline", () => {
  it("runs once and reuses a fresh pass on identical files and environment", async () => {
    const argv = countingArgv();
    const first = await run(argv);
    const second = await run(argv);
    assert.equal(first.status, "passed");
    assert.equal(first.reused, false);
    assert.equal(second.status, "passed");
    assert.equal(second.reused, true);
    assert.equal(second.reusedFrom, first.id);
    assert.equal(count(), 1);
  });

  it("records a piped failing check as failed and never caches it", async () => {
    const argv = [
      "bash",
      "-c",
      `${countingArgv("process.exit(1)")
        .map((w) => `'${w}'`)
        .join(" ")} | tail -1`,
    ];
    const first = await run(argv);
    const second = await run(argv);
    assert.equal(first.status, "failed");
    assert.equal(first.exitCode, 1);
    assert.equal(second.reused, false);
    assert.equal(count(), 2);
  });

  it("single-flights identical concurrent calls across pipeline instances", async () => {
    const argv = countingArgv("setTimeout(() => process.exit(0), 250)");
    const [a, b] = await Promise.all([
      run(argv, { label: "a" }),
      run(argv, { label: "b" }),
    ]);
    assert.equal(count(), 1);
    assert.equal([a.reused, b.reused].filter(Boolean).length, 1);
  });

  it("an allowlisted environment change misses the pass", async () => {
    const argv = countingArgv();
    await run(argv, { env: { TEST_VARIANT: "a" } });
    const changed = await run(argv, { env: { TEST_VARIANT: "b" } });
    assert.equal(changed.reused, false);
    assert.equal(count(), 2);
  });

  it("does not cache a result when tracked files changed during the run", async () => {
    const argv = countingArgv(
      `require("node:fs").writeFileSync(${JSON.stringify(join(repo, "app.txt"))}, "two\\n")`,
    );
    const first = await run(argv);
    const second = await run(argv);
    const third = await run(argv);
    assert.equal(first.reused, false);
    assert.match(first.detail, /not cached: files changed/);
    assert.equal(second.reused, false);
    assert.equal(
      third.reused,
      true,
      JSON.stringify({ first, second, third }, null, 2),
    );
    assert.equal(count(), 2);
  });

  it("PI_CHECK=off bypasses reuse and single-flight", async () => {
    const argv = countingArgv();
    const first = await run(argv, { env: { PI_CHECK: "off" } });
    const second = await run(argv, { env: { PI_CHECK: "off" } });
    assert.equal(first.reused, false);
    assert.equal(second.reused, false);
    assert.equal(count(), 2);
  });

  it("reruns a timed-out contended attempt exclusively and records only the pass", async () => {
    const { running: blocker } = await startBlocker();
    const output = captureOutput();
    const argv = countingArgv(
      `const n = require("node:fs").readFileSync(${JSON.stringify(counter)}, "utf8").trim().split("\\n").filter(Boolean).length; if (n === 1) setInterval(() => {}, 1000)`,
    );
    const result = await run(argv, { timeoutMs: 100, output: output.stream });
    await blocker;

    assert.equal(result.status, "passed");
    assert.equal(result.exitCode, 0);
    assert.equal(count(), 2);
    assert.match(output.text(), /failed under contention/);
    assert.match(output.text(), /rerunning alone/);
    assert.deepEqual(runOutcomes(), ["contended", "pass"]);
  });

  it("does not rerun a timeout with no overlap", async () => {
    const result = await run(countingArgv("setInterval(() => {}, 1000)"), {
      timeoutMs: 100,
    });
    assert.equal(result.status, "timed_out");
    assert.equal(count(), 1);
    assert.deepEqual(runOutcomes(), ["timeout"]);
  });

  it("labels contention but does not rerun with noRerun", async () => {
    const { running: blocker } = await startBlocker();
    const output = captureOutput();
    const result = await run(countingArgv("setInterval(() => {}, 1000)"), {
      timeoutMs: 100,
      noRerun: true,
      output: output.stream,
    });
    await blocker;

    assert.equal(result.status, "timed_out");
    assert.equal(count(), 1);
    assert.match(output.text(), /failed under contention/);
    assert.doesNotMatch(output.text(), /rerunning alone/);
    assert.deepEqual(runOutcomes(), ["contended"]);
  });

  it("reruns a failure matching a contention log pattern", async () => {
    writeFileSync(
      rules,
      `groups:\n  browser:\n    commands: [${JSON.stringify(basename(process.execPath))}]\ncontention:\n  - pattern: EADDRINUSE\n`,
    );
    const { running: blocker } = await startBlocker();
    const argv = countingArgv(
      `const n = require("node:fs").readFileSync(${JSON.stringify(counter)}, "utf8").trim().split("\\n").filter(Boolean).length; if (n === 1) { console.error("EADDRINUSE"); process.exit(1) }`,
    );
    const result = await run(argv, { timeoutMs: 1_000 });
    await blocker;

    assert.equal(result.status, "passed");
    assert.equal(count(), 2);
    assert.deepEqual(runOutcomes(), ["contended", "pass"]);
  });

  it("neverReuse runs every time but still records results", async () => {
    writeFileSync(
      rules,
      `groups:\n  browser:\n    commands: [${JSON.stringify(basename(process.execPath))}]\nneverReuse: [${JSON.stringify(basename(process.execPath))}]\n`,
    );
    const argv = countingArgv();
    const first = await run(argv);
    const second = await run(argv);
    assert.equal(first.reused, false);
    assert.equal(second.reused, false);
    assert.equal(count(), 2);
  });
});

describe("pi-check CLI", () => {
  it("prints one pi-check status line and exits with the command code", async () => {
    const child = spawn(
      "node",
      [
        cliPath(),
        "run",
        "--caller",
        "test",
        "--label",
        "cli failure",
        "--cwd",
        repo,
        "--",
        process.execPath,
        "-e",
        "process.exit(3)",
      ],
      { env: process.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const result = await waitFor(child);
    assert.equal(result.code, 3);
    const statusLines = result.stderr
      .split("\n")
      .filter((line) => line.startsWith("pi-check: "));
    assert.equal(statusLines.length, 1, result.stderr);
    const parsed = JSON.parse(statusLines[0].slice("pi-check: ".length));
    assert.equal(parsed.v, 1);
    assert.equal(parsed.outcome, "fail");
    assert.equal(parsed.exitCode, 3);
  });

  it("records --priority on the run so gates and agent reruns differ", async () => {
    const runWith = (priority: string) =>
      waitFor(
        spawn(
          "node",
          [
            cliPath(),
            "run",
            "--caller",
            "test",
            "--label",
            `priority ${priority}`,
            "--priority",
            priority,
            "--force",
            "--cwd",
            repo,
            "--",
            process.execPath,
            "-e",
            "0",
          ],
          { env: process.env, stdio: ["ignore", "pipe", "pipe"] },
        ),
      );
    assert.equal((await runWith("gate")).code, 0);
    assert.equal((await runWith("adhoc")).code, 0);
    const bad = await runWith("urgent");
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /--priority must be one of gate, rerun, adhoc/);
    const db = new DatabaseSync(join(root, "state", "ledger.sqlite"));
    try {
      const rows = db
        .prepare("select label, priority from runs order by started_at")
        .all()
        .map((row) => `${String(row.label)}=${String(row.priority)}`);
      assert.deepEqual(rows, ["priority gate=gate", "priority adhoc=adhoc"]);
    } finally {
      db.close();
    }
  });

  it("single-flights the same key across two CLI processes", async () => {
    const argv = countingArgv("setTimeout(() => process.exit(0), 250)");
    const spawnRun = (label: string) =>
      spawn(
        "node",
        [
          cliPath(),
          "run",
          "--caller",
          "test",
          "--label",
          label,
          "--cwd",
          repo,
          "--",
          ...argv,
        ],
        { env: process.env, stdio: ["ignore", "pipe", "pipe"] },
      );
    const [a, b] = await Promise.all([
      waitFor(spawnRun("process-a")),
      waitFor(spawnRun("process-b")),
    ]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    assert.equal(count(), 1);
    const payload = (stderr: string) => {
      const line = stderr
        .split("\n")
        .find((item) => item.startsWith("pi-check: "));
      assert.ok(line, stderr);
      return JSON.parse(line.slice("pi-check: ".length));
    };
    assert.equal(
      [payload(a.stderr).reused, payload(b.stderr).reused].filter(Boolean)
        .length,
      1,
    );
  });

  it("supports status, config and resolve JSON contracts", async () => {
    const invoke = (...args: string[]) =>
      waitFor(
        spawn("node", [cliPath(), ...args], {
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
    const status = await invoke("status", "--json");
    assert.equal(status.code, 0, status.stderr);
    assert.deepEqual(JSON.parse(status.stdout), { holders: [], waiters: [] });

    const config = await invoke("config", "get", "--repo", repo, "--json");
    assert.equal(config.code, 0, config.stderr);
    const initialConfig = JSON.parse(config.stdout);
    assert.equal(initialConfig.rules.reuse, true);
    assert.deepEqual(initialConfig.repo, {});
    const set = await invoke(
      "config",
      "set",
      "--repo",
      repo,
      "--values",
      JSON.stringify({ reuse: false, produces: ["dist/**"] }),
    );
    assert.equal(set.code, 0, set.stderr);
    writeFileSync(
      initialConfig.repoPath,
      `# keep this comment\n${readFileSync(initialConfig.repoPath, "utf8")}`,
    );
    const update = await invoke(
      "config",
      "set",
      "--repo",
      repo,
      "--values",
      JSON.stringify({ extraKeyPaths: ["fixtures/config.json"] }),
    );
    assert.equal(update.code, 0, update.stderr);
    assert.match(
      readFileSync(initialConfig.repoPath, "utf8"),
      /^# keep this comment/,
    );
    const updated = await invoke("config", "get", "--repo", repo, "--json");
    const updatedConfig = JSON.parse(updated.stdout);
    assert.equal(updatedConfig.rules.reuse, false);
    assert.deepEqual(updatedConfig.rules.produces, ["dist/**"]);
    assert.deepEqual(updatedConfig.repo, {
      reuse: false,
      produces: ["dist/**"],
      extraKeyPaths: ["fixtures/config.json"],
    });

    const resolved = await invoke(
      "resolve",
      "--cwd",
      repo,
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    );
    assert.equal(resolved.code, 0, resolved.stderr);
    assert.equal(
      JSON.parse(resolved.stdout).classification.groups[0],
      "browser",
    );
  });
});
