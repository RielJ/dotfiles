import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { classifyChain } from "../test-coordinator/classify.ts";
import { release, tryAcquire } from "../test-coordinator/locks.ts";
import { resolveCommand } from "../test-coordinator/resolve.ts";
import { loadRules } from "../test-coordinator/rules.ts";

const topLevelModulePath = "../test-coordinator/top-level.ts";
const { topLevelBashVerdict } = await import(topLevelModulePath);

let root = "";
let repo = "";
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-top-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ scripts: { "test:e2e": "playwright test" } }),
  );
  writeFileSync(
    join(root, "rules.yml"),
    "groups:\n  browser:\n    commands: [playwright]\nsafe:\n  commands: [oxlint, rg]\n",
  );
  saved.set("PI_CHECK_BIN", process.env.PI_CHECK_BIN);
  delete process.env.PI_CHECK_BIN;
  for (const [key, value] of Object.entries({
    PI_TEST_STATE_DIR: join(root, "state"),
    PI_TEST_RESULTS_DIR: join(root, "results"),
    PI_TEST_RULES_GLOBAL: join(root, "rules.yml"),
    PI_MEMORY_DIR: join(root, "memory"),
  })) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(root, { recursive: true, force: true });
});

describe("top-level bash checks", () => {
  it("wraps browser checks but leaves rg and oxlint alone", () => {
    const wrapped = topLevelBashVerdict("pnpm test:e2e", repo, {
      depth: 0,
      timeoutSeconds: 120,
      callerRef: "session-1",
    });
    assert.equal(wrapped.action, "wrap");
    if (wrapped.action !== "wrap") return;
    assert.match(wrapped.command, /\.pi\/agent\/bin\/pi-check.*run/);
    assert.match(wrapped.command, /bash.*-c/);
    assert.equal(
      topLevelBashVerdict("rg foo .", repo, { depth: 0 }).action,
      "none",
    );
    assert.equal(
      topLevelBashVerdict("oxlint .", repo, { depth: 0 }).action,
      "none",
    );
  });

  it("refuses before a 120 second caller timeout when a 600 second browser lease is held", () => {
    const held = tryAcquire({
      requestId: "busy-browser",
      sessionId: "other",
      repo: null,
      cwd: repo,
      command: "playwright test",
      mode: "shared",
      groups: ["browser"],
      deadline: Date.now() + 600_000,
      label: "spotter e2e",
    });
    assert.equal(held.ok, true);
    try {
      const verdict = topLevelBashVerdict("pnpm test:e2e", repo, {
        depth: 0,
        timeoutSeconds: 120,
      });
      assert.equal(verdict.action, "block");
      if (verdict.action === "block")
        assert.match(verdict.reason, /spotter e2e.*120/);
    } finally {
      release("busy-browser");
    }
  });

  it("resolves just recipes before classification", () => {
    writeFileSync(join(repo, "Justfile"), "e2e:\n  pnpm test:e2e\n");
    const chain = resolveCommand("just e2e", repo);
    assert.equal(
      classifyChain(chain, loadRules(repo).rules).groups.includes("browser"),
      true,
    );
    assert.equal(
      chain.scripts.some((entry) => entry.name === "just:e2e"),
      true,
    );
  });
});
