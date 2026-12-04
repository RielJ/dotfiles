import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  classifyChain,
  isLongRunning,
  isTestChain,
  patternMatches,
  scriptsHash,
  testKey,
} from "../test-coordinator/classify.ts";
import {
  chainKey,
  resolveCommand,
  splitCommands,
  stripRedirections,
  stripWrappers,
  tokenize,
} from "../test-coordinator/resolve.ts";
import {
  EMPTY_RULES,
  mergeRules,
  parseTestRules,
  type TestRules,
} from "../test-coordinator/rules.ts";

const GLOBAL_YAML = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "test-conflicts.yaml"),
  "utf8",
);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tc-classify-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function pkg(scripts: Record<string, string>, at = dir): void {
  writeFileSync(join(at, "package.json"), JSON.stringify({ scripts }));
}

describe("rule file", () => {
  it("parses the shipped global rules", () => {
    const rules = parseTestRules(GLOBAL_YAML);
    assert.ok(rules.groups.browser.commands.includes("playwright"));
    assert.ok(rules.contention.some((c) => c.regex.test("EADDRINUSE :::3000")));
    assert.equal(rules.longRunning.seconds, 60);
  });

  it("rejects unknown keys so a typo cannot disable a rule", () => {
    assert.throws(() => parseTestRules("grups: {}"), /unknown key "grups"/);
    assert.throws(
      () => parseTestRules("groups:\n  browser:\n    comands: [x]"),
      /unknown key "comands"/,
    );
  });

  it("rejects reserved group names and bad regexes", () => {
    assert.throws(
      () => parseTestRules("groups:\n  unknown:\n    commands: [x]"),
      /reserved/,
    );
    assert.throws(
      () => parseTestRules("groups:\n  a:\n    commands: ['/(/']"),
      /bad regex/,
    );
  });

  it("merges repo groups into global ones", () => {
    const g = parseTestRules(GLOBAL_YAML);
    const r = parseTestRules(
      "groups:\n  browser:\n    commands: [webdriverio]\n  pg:\n    commands: ['vitest --project integration']",
    );
    const m = mergeRules(g, r);
    assert.ok(m.groups.browser.commands.includes("webdriverio"));
    assert.ok(m.groups.browser.commands.includes("playwright"));
    assert.deepEqual(m.groups.pg.commands, ["vitest --project integration"]);
  });
});

describe("resolver", () => {
  it("splits and tokenizes outside quotes", () => {
    assert.deepEqual(splitCommands(`a && b "x && y" ; c | d`), [
      "a",
      `b "x && y"`,
      "c",
      "d",
    ]);
    assert.deepEqual(tokenize(`FOO=1 npx 'play wright' "a b"`), [
      "FOO=1",
      "npx",
      "play wright",
      "a b",
    ]);
  });

  it("strips env, npx and node_modules/.bin wrappers", () => {
    assert.deepEqual(
      stripWrappers(["CI=1", "npx", "--yes", "playwright", "test"]),
      ["playwright", "test"],
    );
    assert.deepEqual(
      stripWrappers(["cross-env", "A=1", "pnpm", "exec", "cypress", "run"]),
      ["cypress", "run"],
    );
    assert.deepEqual(stripWrappers(["./node_modules/.bin/vitest"]), ["vitest"]);
  });

  it("follows pnpm/npm/yarn/bun scripts through one and two indirections", () => {
    pkg({
      "test:e2e": "playwright test",
      e2e: "pnpm test:e2e --headed",
      ci: "npm run e2e",
    });
    for (const cmd of [
      "pnpm test:e2e",
      "pnpm run test:e2e",
      "npm run test:e2e",
      "yarn test:e2e",
      "bun run test:e2e",
    ]) {
      const chain = resolveCommand(cmd, dir);
      assert.equal(chainKey(chain), "playwright test", cmd);
    }
    const deep = resolveCommand("npm run ci", dir);
    assert.equal(chainKey(deep), "playwright test --headed");
    assert.deepEqual(
      deep.scripts.map((s) => s.name),
      ["ci", "e2e", "test:e2e"],
    );
  });

  it("runs pre/post hooks and npm test", () => {
    pkg({ pretest: "tsc", test: "vitest run", posttest: "echo done" });
    assert.equal(
      chainKey(resolveCommand("npm test", dir)),
      "tsc && vitest run && echo done",
    );
  });

  it("caps recursion and marks the chain opaque", () => {
    pkg({ a: "npm run b", b: "npm run a" });
    const chain = resolveCommand("npm run a", dir, 5);
    assert.equal(chain.opaque, true);
  });

  it("marks turbo and shell scripts opaque", () => {
    pkg({ e2e: "turbo run e2e", s: "./scripts/e2e.sh" });
    assert.equal(resolveCommand("pnpm e2e", dir).opaque, true);
    assert.equal(resolveCommand("pnpm s", dir).opaque, true);
  });

  it("does not treat pnpm builtins as scripts", () => {
    pkg({ install: "playwright install" });
    assert.equal(chainKey(resolveCommand("pnpm install", dir)), "pnpm install");
  });

  it("follows cd and bash -c", () => {
    const sub = mkdtempSync(join(dir, "app-"));
    pkg({ e2e: "playwright test" }, sub);
    const chain = resolveCommand(`cd ${sub} && bash -c "pnpm e2e"`, dir);
    assert.equal(chainKey(chain), "playwright test");
  });

  it("follows package-manager location flags into another package", () => {
    mkdirSync(join(dir, "web"));
    pkg({});
    writeFileSync(
      join(dir, "web", "package.json"),
      JSON.stringify({ name: "frontend", scripts: { e2e: "playwright test" } }),
    );
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - 'web'\n");
    for (const cmd of [
      "pnpm --filter frontend e2e",
      "pnpm -F frontend run e2e",
      "pnpm --filter=frontend e2e",
      "pnpm --filter ./web e2e",
      "pnpm --dir web e2e",
      "pnpm -C web e2e",
      "npm --prefix web run e2e",
      "yarn --cwd web e2e",
      "pnpm --dir web exec playwright test",
      "pnpm --filter frontend exec playwright test",
    ]) {
      const chain = resolveCommand(cmd, dir);
      assert.equal(chainKey(chain), "playwright test", cmd);
      assert.equal(chain.segments[0].cwd, join(dir, "web"), cmd);
    }
  });

  it("leaves an unknown or multi-package filter unresolved and opaque", () => {
    pkg({});
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - 'web'\n");
    for (const cmd of ["pnpm --filter nope e2e", "pnpm --filter 'web...' e2e"]) {
      assert.equal(resolveCommand(cmd, dir).opaque, true, cmd);
    }
  });
});

describe("redirections", () => {
  it("2>&1, >&2 and &>file do not split the command", () => {
    assert.deepEqual(splitCommands("vitest run 2>&1 | tail -5"), [
      "vitest run 2>&1",
      "tail -5",
    ]);
    assert.deepEqual(splitCommands("echo x >&2; vitest &>log & echo hi"), [
      "echo x >&2",
      "vitest &>log",
      "echo hi",
    ]);
  });

  it("strips operators and their targets, keeps look-alike words", () => {
    assert.deepEqual(
      stripRedirections([
        "vitest",
        "run",
        "2>&1",
        ">",
        "out.log",
        "2>/dev/null",
      ]),
      ["vitest", "run"],
    );
    assert.deepEqual(stripRedirections(["echo", "a>b", "--x=>y"]), [
      "echo",
      "a>b",
      "--x=>y",
    ]);
  });

  it("a real-world piped test command resolves to clean segments", () => {
    const chain = resolveCommand(
      'cat a.ts | head -40; pnpm exec vitest run x.test.tsx 2>&1 | grep -E "FAIL" | head',
      dir,
    );
    assert.deepEqual(
      chain.segments.map((s) => s.words),
      [
        ["cat", "a.ts"],
        ["head", "-40"],
        ["vitest", "run", "x.test.tsx"],
        ["grep", "-E", "FAIL"],
        ["head"],
      ],
    );
  });
});

describe("testKey", () => {
  const rules = parseTestRules(GLOBAL_YAML);
  it("keeps only test-runner segments so piped and plain runs share history", () => {
    const piped = resolveCommand(
      "cat a | head; vitest run x.test.ts 2>&1 | grep FAIL",
      dir,
    );
    const plain = resolveCommand("vitest run x.test.ts", dir);
    assert.equal(testKey(piped, rules), "vitest run x.test.ts");
    assert.equal(testKey(piped, rules), testKey(plain, rules));
  });

  it("falls back to the whole chain when no runner matches", () => {
    const chain = resolveCommand("make check | tail", dir);
    assert.equal(testKey(chain, rules), chainKey(chain));
  });
});

describe("classifier", () => {
  const rules: TestRules = parseTestRules(GLOBAL_YAML);

  it("A6: pnpm test:e2e via one indirection is browser", () => {
    pkg({ "test:e2e": "playwright test", e2e: "pnpm test:e2e" });
    const c = classifyChain(resolveCommand("pnpm e2e", dir), rules);
    assert.equal(c.kind, "conflict");
    assert.deepEqual(c.groups, ["browser"]);
  });

  it("matches config file arguments", () => {
    const c = classifyChain(
      resolveCommand("node run.js --config=playwright.config.ts", dir),
      rules,
    );
    assert.deepEqual(c.groups, ["browser"]);
  });

  it("puts vitest browser mode in the browser group, plain vitest stays safe", () => {
    const shipped = parseTestRules(GLOBAL_YAML);
    for (const cmd of [
      "vitest --browser",
      "vitest run --browser=chromium",
      "npx vitest --browser.enabled --browser.name=firefox",
    ]) {
      assert.deepEqual(
        classifyChain(resolveCommand(cmd, dir), shipped).groups,
        ["browser"],
        cmd,
      );
    }
    assert.equal(
      classifyChain(resolveCommand("vitest run src/a.test.ts", dir), shipped)
        .kind,
      "safe",
    );
  });

  it("safe only when every segment is safe and nothing is opaque", () => {
    assert.equal(
      classifyChain(resolveCommand("tsc --noEmit && vitest run", dir), rules)
        .kind,
      "safe",
    );
    assert.equal(
      classifyChain(resolveCommand("tsc && node seed.js", dir), rules).kind,
      "unmatched",
    );
    pkg({ t: "turbo run test" });
    assert.equal(
      classifyChain(resolveCommand("pnpm t", dir), rules).kind,
      "unmatched",
    );
  });

  it("token patterns need arguments in order, program by basename", () => {
    assert.ok(
      patternMatches("vitest --project integration", [
        "vitest",
        "run",
        "--project",
        "integration",
      ]),
    );
    assert.ok(
      !patternMatches("vitest --project integration", [
        "vitest",
        "integration",
        "--project",
      ]),
    );
    assert.ok(
      patternMatches("playwright", ["/usr/local/bin/playwright", "test"]),
    );
    assert.ok(!patternMatches("playwright", ["echo", "playwright"]));
  });

  it("scriptsHash changes when a script body changes", () => {
    pkg({ e2e: "playwright test" });
    const a = scriptsHash(resolveCommand("pnpm e2e", dir));
    pkg({ e2e: "playwright test --project chromium" });
    const b = scriptsHash(resolveCommand("pnpm e2e", dir));
    assert.notEqual(a, b);
  });

  it("long-running: history wins, name heuristic otherwise", () => {
    pkg({ "test:e2e": "node x.js", unit: "node y.js" });
    const e2e = resolveCommand("pnpm test:e2e", dir);
    const unit = resolveCommand("pnpm unit", dir);
    assert.equal(isLongRunning(e2e, rules, undefined), true);
    assert.equal(isLongRunning(e2e, rules, 5_000), false);
    assert.equal(isLongRunning(unit, rules, undefined), false);
    assert.equal(isLongRunning(unit, rules, 120_000), true);
  });
});

describe("isTestChain defaults", () => {
  // An empty dir: nothing resolves, so only the runner patterns decide.
  const dir = tmpdir();
  const isTest = (command: string) =>
    isTestChain(resolveCommand(command, dir), EMPTY_RULES);

  for (const command of [
    "uv run pytest -x",
    "python -m pytest",
    "python3 -m pytest tests",
    "just ci",
    "make test",
    "make -C frontend test",
    "make test-backend",
    "make test:unit",
    "make e2e",
    "make ci",
  ]) {
    it(`counts ${command}`, () => assert.equal(isTest(command), true));
  }

  for (const command of [
    "make testdata",
    "make build",
    "uv pip install pytest",
    "just lint",
  ]) {
    it(`does not count ${command}`, () => assert.equal(isTest(command), false));
  }
});
