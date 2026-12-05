#!/usr/bin/env node
/**
 * One default test command for the agent directory: `npm test`.
 *
 * Finds every folder under extensions/ and evals/ that has *.test.ts files (skipping *.off
 * folders and node_modules) and runs its tests, one folder at a time so the machine stays usable.
 * A folder with a `test` script in its package.json runs that script; any other folder runs
 * `node --test test/*.test.ts`. So a new test folder is picked up without registering it anywhere.
 *
 * Each folder's output goes to a log file. The exit code is the runner's own (never piped through
 * a filter), and a failing folder prints the end of its log.
 *
 *   node scripts/run-tests.ts [folder-substring...]
 *
 * Opt-in tiers: PI_TEST_LIVE=1 also runs tests that need Docker or the network.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

/** PI_TESTS_ROOT points the runner at another tree (its own tests use a fixture). */
const ROOT = process.env.PI_TESTS_ROOT ?? join(import.meta.dirname, "..");
/** Each subfolder of these is one suite. */
const SEARCH = ["extensions", "evals"];
/** These folders are one suite each. */
const SINGLE = ["scripts"];
const TAIL_LINES = 40;

type Suite = { dir: string; files: string[]; command: string[] };

function testFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...testFiles(path));
    else if (entry.name.endsWith(".test.ts")) found.push(path);
  }
  return found;
}

function hasTestScript(dir: string): boolean {
  const pkg = join(dir, "package.json");
  if (!existsSync(pkg)) return false;
  const parsed: { scripts?: { test?: unknown } } = JSON.parse(
    readFileSync(pkg, "utf8"),
  );
  return typeof parsed.scripts?.test === "string";
}

function suiteAt(dir: string): Suite | undefined {
  const files = testFiles(dir);
  if (files.length === 0) return undefined;
  const command = hasTestScript(dir)
    ? ["npm", "run", "-s", "test"]
    : ["node", "--test", ...files.map((file) => relative(dir, file))];
  return { dir, files, command };
}

function findSuites(root: string): Suite[] {
  const dirs: string[] = [];
  for (const top of SEARCH) {
    const base = join(root, top);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort((a, b) => a.localeCompare(b))) {
      const dir = join(base, name);
      if (!name.endsWith(".off") && statSync(dir).isDirectory()) dirs.push(dir);
    }
  }
  for (const name of SINGLE) {
    if (existsSync(join(root, name))) dirs.push(join(root, name));
  }
  return dirs.flatMap((dir) => suiteAt(dir) ?? []);
}

function tail(text: string): string {
  return text.trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
}

/**
 * Inherited NODE_TEST_CONTEXT makes a nested `node --test` report to a parent test runner and exit
 * 0 even when its tests fail, so each suite starts without it.
 */
function suiteEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function main(): number {
  const filters = process.argv.slice(2);
  const suites = findSuites(ROOT).filter(
    (suite) =>
      filters.length === 0 ||
      filters.some((f) => relative(ROOT, suite.dir).includes(f)),
  );
  if (suites.length === 0) {
    process.stderr.write(`no test folders match: ${filters.join(" ")}\n`);
    return 1;
  }
  const logs = mkdtempSync(join(tmpdir(), "pi-agent-tests-"));
  const failed: string[] = [];
  for (const suite of suites) {
    const name = relative(ROOT, suite.dir);
    const started = Date.now();
    const result = spawnSync(suite.command[0], suite.command.slice(1), {
      cwd: suite.dir,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: suiteEnv(),
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const logPath = join(logs, `${name.replaceAll("/", "__")}.log`);
    writeFileSync(logPath, output);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const ok = result.status === 0 && result.error === undefined;
    process.stdout.write(
      `${ok ? "pass" : "FAIL"}  ${name}  (${suite.files.length} files, ${seconds}s)\n`,
    );
    if (!ok) {
      failed.push(name);
      const reason =
        result.error?.message ?? `exit ${result.status ?? result.signal}`;
      process.stdout.write(`  ${reason}; log: ${logPath}\n${tail(output)}\n\n`);
    }
  }
  process.stdout.write(
    failed.length === 0
      ? `\nall ${suites.length} test folders passed (logs: ${logs})\n`
      : `\n${failed.length} of ${suites.length} test folders failed: ${failed.join(", ")}\n`,
  );
  return failed.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = main();
