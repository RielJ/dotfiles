import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { repoKey } from "../../memory/store.ts";
import {
  canonicalJson,
  envFingerprint,
  isKeyedVar,
  LEDGER_VERSION,
  resetRuntimeProbeCache,
} from "../test-coordinator/ledger/env-key.ts";
import {
  isTreeSha,
  repoKeyOf,
  treeOf,
  treeOfCommit,
  UnmergedIndexError,
} from "../test-coordinator/ledger/tree-key.ts";
import { skipUnlessLive } from "./_live.ts";

const GIT_IDENTITY = [
  "-c",
  "user.name=t",
  "-c",
  "user.email=t@example.com",
  "-c",
  "commit.gpgsign=false",
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...GIT_IDENTITY, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function write(root: string, rel: string, content: string): void {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

let dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function newRepo(): string {
  const repo = tempDir("tc-tree-");
  git(repo, "init", "-q", "-b", "main");
  write(repo, ".gitignore", "ignored.log\n");
  write(repo, "a.txt", "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

beforeEach(() => {
  dirs = [];
  resetRuntimeProbeCache();
});
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("treeOf", () => {
  it("clean worktree equals HEAD^{tree}", async () => {
    const repo = newRepo();
    const tree = await treeOf({ cwd: repo });
    assert.equal(tree, git(repo, "rev-parse", "HEAD^{tree}").trim());
    assert.ok(isTreeSha(tree));
  });

  it("treeOfCommit returns a commit's tree", async () => {
    const repo = newRepo();
    assert.equal(
      await treeOfCommit({ cwd: repo, commit: "HEAD" }),
      git(repo, "rev-parse", "HEAD^{tree}").trim(),
    );
    await assert.rejects(treeOfCommit({ cwd: repo, commit: "nope" }));
  });

  it("dirty tree with an untracked file equals the tree of a commit adding it", async () => {
    const repo = newRepo();
    const clean = await treeOf({ cwd: repo });
    write(repo, "new/b.txt", "b\n");
    const dirty = await treeOf({ cwd: repo });
    assert.notEqual(dirty, clean);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add b");
    assert.equal(dirty, await treeOfCommit({ cwd: repo, commit: "HEAD" }));
  });

  it("includes modified and deleted tracked files", async () => {
    const repo = newRepo();
    write(repo, "a.txt", "changed\n");
    write(repo, "c.txt", "c\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "c");
    write(repo, "a.txt", "changed again\n");
    rmSync(join(repo, "c.txt"));
    const dirty = await treeOf({ cwd: repo });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "edit");
    assert.equal(dirty, await treeOfCommit({ cwd: repo, commit: "HEAD" }));
  });

  it("a linked worktree gives the same tree as the main one for the same content", async () => {
    const repo = newRepo();
    const linked = join(tempDir("tc-linked-"), "wt");
    git(repo, "worktree", "add", "-q", "--detach", linked, "HEAD");
    assert.equal(
      await treeOf({ cwd: linked }),
      await treeOf({ cwd: repo }),
      "clean",
    );
    write(repo, "x/new.txt", "same\n");
    write(linked, "x/new.txt", "same\n");
    assert.equal(
      await treeOf({ cwd: linked }),
      await treeOf({ cwd: repo }),
      "dirty",
    );
  });

  it("leaves the real index bytes and object store unchanged", async () => {
    const repo = newRepo();
    write(repo, "a.txt", "dirty\n");
    write(repo, "u.txt", "untracked\n");
    const indexPath = join(repo, ".git", "index");
    const indexBefore = readFileSync(indexPath);
    const countBefore = git(repo, "count-objects", "-v");
    await treeOf({ cwd: repo });
    assert.ok(readFileSync(indexPath).equals(indexBefore), "index bytes");
    assert.equal(git(repo, "count-objects", "-v"), countBefore);
    assert.ok(!existsSync(join(repo, ".git", "index.lock")));
  });

  it("is unchanged by edits to ignored files", async () => {
    const repo = newRepo();
    write(repo, "ignored.log", "one\n");
    const before = await treeOf({ cwd: repo });
    write(repo, "ignored.log", "two\n");
    assert.equal(await treeOf({ cwd: repo }), before);
    assert.equal(before, git(repo, "rev-parse", "HEAD^{tree}").trim());
  });

  it("works on a repo with no commits and no index", async () => {
    const repo = tempDir("tc-unborn-");
    git(repo, "init", "-q", "-b", "main");
    assert.equal(await treeOf({ cwd: repo }), EMPTY_TREE);
    write(repo, "f.txt", "f\n");
    const tree = await treeOf({ cwd: repo });
    assert.notEqual(tree, EMPTY_TREE);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "first");
    assert.equal(tree, await treeOfCommit({ cwd: repo, commit: "HEAD" }));
  });

  it("fails closed on an unmerged index", async () => {
    const repo = newRepo();
    git(repo, "checkout", "-q", "-b", "side");
    write(repo, "a.txt", "side\n");
    git(repo, "commit", "-q", "-am", "side");
    git(repo, "checkout", "-q", "main");
    write(repo, "a.txt", "main\n");
    git(repo, "commit", "-q", "-am", "main");
    assert.throws(() => git(repo, "merge", "side"));
    assert.ok(git(repo, "ls-files", "-u").length > 0, "setup: unmerged");
    const indexBefore = readFileSync(join(repo, ".git", "index"));
    await assert.rejects(treeOf({ cwd: repo }), (error: unknown) => {
      assert.ok(error instanceof UnmergedIndexError);
      assert.deepEqual(error.paths, ["a.txt"]);
      return true;
    });
    assert.ok(readFileSync(join(repo, ".git", "index")).equals(indexBefore));
  });

  it("rejects outside a git repo", async () => {
    await assert.rejects(treeOf({ cwd: tempDir("tc-nogit-") }));
  });

  it("repoKeyOf is the memory store's repoKey", () => {
    const repo = newRepo();
    assert.equal(repoKeyOf(repo), repoKey(repo));
    assert.equal(repoKeyOf(tempDir("tc-nogit-")), null);
  });
});

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

describe(
  "treeOf timing on real repos (read-only)",
  { skip: skipUnlessLive },
  () => {
    const targets = [
      ["dotfiles", join(homedir(), "dotfiles")],
      ["pi-chat", join(homedir(), "personal", "projects", "pi-chat")],
    ] as const;
    for (const [name, cwd] of targets) {
      it(`${name}: measures duration and leaves the repo untouched`, async (t) => {
        if (!existsSync(join(cwd, ".git"))) {
          t.skip(`${cwd} not present`);
          return;
        }
        const countBefore = git(cwd, "count-objects", "-v");
        const started = performance.now();
        const tree = await treeOf({ cwd });
        const ms = Math.round(performance.now() - started);
        t.diagnostic(`treeOf(${name}) = ${tree} in ${ms} ms`);
        assert.ok(isTreeSha(tree));
        assert.equal(git(cwd, "count-objects", "-v"), countBefore);
      });
    }
  },
);

// ── env key ─────────────────────────────────────────────────────────

function fakeTool(args: {
  dir: string;
  name: string;
  output: string;
  counter?: string;
}): void {
  const count = args.counter ? `echo x >> '${args.counter}'\n` : "";
  const path = join(args.dir, args.name);
  writeFileSync(path, `#!/bin/sh\n${count}echo '${args.output}'\n`);
  chmodSync(path, 0o755);
}

function envFor(args: {
  bin: string;
  extra?: Record<string, string>;
}): NodeJS.ProcessEnv {
  return {
    PATH: `${args.bin}:/usr/bin:/bin`,
    PWD: "/somewhere",
    TERM_SESSION_ID: "s1",
    ...args.extra,
  };
}

async function hashOf(args: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  chain?: readonly (readonly string[])[];
  keyEnv?: readonly string[];
  extraKeyPaths?: readonly string[];
  repoRoot?: string;
}) {
  return envFingerprint({
    cwd: args.cwd,
    env: args.env,
    chain: args.chain ?? [["vitest", "run"]],
    repoRoot: args.repoRoot ?? args.cwd,
    keyEnv: args.keyEnv,
    extraKeyPaths: args.extraKeyPaths,
  });
}

describe("envFingerprint", () => {
  let cwd: string;
  let bin: string;
  beforeEach(() => {
    cwd = tempDir("tc-env-cwd-");
    bin = tempDir("tc-env-bin-");
    fakeTool({ dir: bin, name: "node", output: "v20.0.0" });
  });

  it("probes node on the given PATH and is stable", async () => {
    const a = await hashOf({ cwd, env: envFor({ bin }) });
    assert.equal(a.parts.runtimes.node, "v20.0.0");
    assert.equal(a.parts.version, LEDGER_VERSION);
    assert.equal(a.parts.platform, process.platform);
    assert.equal(a.parts.arch, process.arch);
    assert.deepEqual(Object.keys(a.parts.runtimes), ["node"]);
    resetRuntimeProbeCache();
    assert.equal((await hashOf({ cwd, env: envFor({ bin }) })).hash, a.hash);
  });

  it("changes when a different node comes first on PATH", async () => {
    const before = await hashOf({ cwd, env: envFor({ bin }) });
    const bin2 = tempDir("tc-env-bin2-");
    fakeTool({ dir: bin2, name: "node", output: "v22.1.0" });
    const after = await hashOf({ cwd, env: envFor({ bin: bin2 }) });
    assert.equal(after.parts.runtimes.node, "v22.1.0");
    assert.notEqual(after.hash, before.hash);
  });

  it("records a failed probe as missing", async () => {
    const empty = tempDir("tc-env-empty-");
    const r = await hashOf({ cwd, env: { PATH: empty } });
    assert.equal(r.parts.runtimes.node, "missing");
  });

  it("caches probes per (cwd, PATH)", async () => {
    const counter = join(bin, "count");
    fakeTool({ dir: bin, name: "node", output: "v20.0.0", counter });
    await hashOf({ cwd, env: envFor({ bin }) });
    await hashOf({ cwd, env: envFor({ bin }) });
    assert.equal(readFileSync(counter, "utf8").trim().split("\n").length, 1);
    await hashOf({ cwd: tempDir("tc-env-cwd2-"), env: envFor({ bin }) });
    assert.equal(readFileSync(counter, "utf8").trim().split("\n").length, 2);
  });

  it("probes python only for uv/python/python3/pytest chains", async () => {
    fakeTool({ dir: bin, name: "python", output: "Python 3.12.1" });
    const env = envFor({ bin });
    assert.equal((await hashOf({ cwd, env })).parts.runtimes.python, undefined);
    for (const first of ["uv", "python", "python3", "pytest"]) {
      const r = await hashOf({ cwd, env, chain: [["just", "x"], [first]] });
      assert.equal(r.parts.runtimes.python, "Python 3.12.1", first);
    }
    const missing = await hashOf({
      cwd,
      env: { PATH: tempDir("tc-env-nopy-") },
      chain: [["pytest"]],
    });
    assert.equal(missing.parts.runtimes.python, "missing");
  });

  it("probes bun only for bun/bunx chains, with missing on failure", async () => {
    fakeTool({ dir: bin, name: "bun", output: "1.2.3" });
    const env = envFor({ bin });
    assert.equal((await hashOf({ cwd, env })).parts.runtimes.bun, undefined);
    for (const first of ["bun", "bunx"]) {
      const r = await hashOf({ cwd, env, chain: [[first, "test"]] });
      assert.equal(r.parts.runtimes.bun, "1.2.3", first);
    }
    const bin2 = tempDir("tc-env-bin2-");
    fakeTool({ dir: bin2, name: "bun", output: "1.3.0" });
    const other = await hashOf({
      cwd,
      env: envFor({ bin: bin2 }),
      chain: [["bun", "test"]],
    });
    assert.equal(other.parts.runtimes.bun, "1.3.0");
    const none = await hashOf({
      cwd,
      env: { PATH: tempDir("tc-env-nobun-") },
      chain: [["bun", "test"]],
    });
    assert.equal(none.parts.runtimes.bun, "missing");
  });

  it("changes when an allowlisted variable changes", async () => {
    const base = await hashOf({ cwd, env: envFor({ bin }) });
    for (const name of ["CI", "NODE_ENV", "TEST_FOO", "PLAYWRIGHT_X"]) {
      const changed = await hashOf({
        cwd,
        env: envFor({ bin, extra: { [name]: "1" } }),
      });
      assert.notEqual(changed.hash, base.hash, name);
      assert.equal(changed.parts.vars[name], "1");
    }
  });

  it("includes keyEnv names only when listed", async () => {
    const env = envFor({ bin, extra: { MY_DB_URL: "a" } });
    const plain = await hashOf({ cwd, env });
    const keyed = await hashOf({ cwd, env, keyEnv: ["MY_DB_URL"] });
    assert.notEqual(plain.hash, keyed.hash);
    assert.equal(keyed.parts.vars.MY_DB_URL, "a");
    const other = await hashOf({
      cwd,
      env: envFor({ bin, extra: { MY_DB_URL: "b" } }),
      keyEnv: ["MY_DB_URL"],
    });
    assert.notEqual(other.hash, keyed.hash);
  });

  it("does not change with PWD, TERM_SESSION_ID, TEST_SLOTS, PI_CHECK_*, PI_LOCK_*", async () => {
    const base = await hashOf({ cwd, env: envFor({ bin }) });
    const noisy = await hashOf({
      cwd,
      env: envFor({
        bin,
        extra: {
          PWD: "/elsewhere",
          TERM_SESSION_ID: "s2",
          TEST_SLOTS: "9",
          PI_CHECK_FORCE: "1",
          PI_LOCK_DIR: "/x",
        },
      }),
    });
    assert.equal(noisy.hash, base.hash);
  });

  it("changes when node_modules/.modules.yaml changes", async () => {
    const env = envFor({ bin });
    const none = await hashOf({ cwd, env });
    write(cwd, "node_modules/.modules.yaml", "one\n");
    const one = await hashOf({ cwd, env });
    write(cwd, "node_modules/.modules.yaml", "two\n");
    const two = await hashOf({ cwd, env });
    assert.notEqual(one.hash, none.hash);
    assert.notEqual(two.hash, one.hash);
    assert.deepEqual(Object.keys(two.parts.markers), [
      "cwd:node_modules/.modules.yaml",
    ]);
  });

  it("hashes markers under the repo root and extraKeyPaths", async () => {
    const repoRoot = tempDir("tc-env-root-");
    const sub = join(repoRoot, "pkg");
    mkdirSync(sub);
    const env = envFor({ bin });
    write(repoRoot, ".venv/pyvenv.cfg", "cfg\n");
    write(repoRoot, "extra/key.txt", "k1\n");
    const a = await hashOf({
      cwd: sub,
      env,
      repoRoot,
      extraKeyPaths: ["extra/key.txt"],
    });
    assert.deepEqual(Object.keys(a.parts.markers).sort(), [
      "repo:.venv/pyvenv.cfg",
      "repo:extra/key.txt",
    ]);
    write(repoRoot, "extra/key.txt", "k2\n");
    const b = await hashOf({
      cwd: sub,
      env,
      repoRoot,
      extraKeyPaths: ["extra/key.txt"],
    });
    assert.notEqual(b.hash, a.hash);
  });
});

describe("env key helpers", () => {
  it("isKeyedVar applies the allowlist and exclusions", () => {
    const yes = ["CI", "NODE_ENV", "NODE_OPTIONS", "TEST_A", "VITEST_B"];
    const more = ["PLAYWRIGHT_C", "PYTEST_D", "E2E_E"];
    for (const name of [...yes, ...more]) {
      assert.equal(isKeyedVar({ name }), true, name);
    }
    const no = ["PWD", "HOME", "TERM_SESSION_ID", "TEST_SLOTS", "PI_CHECK_X"];
    for (const name of [...no, "PI_LOCK_X", "MYTEST_A"]) {
      assert.equal(isKeyedVar({ name }), false, name);
    }
    assert.equal(isKeyedVar({ name: "FOO", keyEnv: ["FOO"] }), true);
    assert.equal(
      isKeyedVar({ name: "TEST_SLOTS", keyEnv: ["TEST_SLOTS"] }),
      false,
    );
    assert.equal(
      isKeyedVar({ name: "PI_CHECK_X", keyEnv: ["PI_CHECK_X"] }),
      false,
    );
  });

  it("canonicalJson sorts keys at every level", () => {
    assert.equal(
      canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: "x" } }),
      canonicalJson({ a: { c: "x", d: [2, { y: 2, z: 1 }] }, b: 1 }),
    );
    assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  });
});
