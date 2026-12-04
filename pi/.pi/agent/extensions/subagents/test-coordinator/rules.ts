/**
 * test-conflicts.yaml: the single source of conflict rules. The coordinator,
 * the child-side block, and the request_test description all read it.
 *
 *   groups:
 *     browser:
 *       commands: ["playwright", "cypress"]   # token patterns, or /regex/
 *       configFiles: ["playwright.config.*"]  # globs matched against command arguments
 *   safe:
 *     commands: ["tsc", "oxlint"]
 *   contention:
 *     - pattern: "EADDRINUSE"                  # JS regex, case-insensitive
 *   longRunning:
 *     seconds: 60
 *     nameHeuristic: "e2e|integration"
 *   testRunners: ["vitest", "jest"]           # commands whose duration is recorded
 *   reuse: true
 *   maxPassAge: 24h
 *   neverReuse: ["pnpm flaky"]
 *   produces: ["tsc -b"]
 *   keyEnv: [TEST_DATABASE_URL]
 *   extraKeyPaths: [node_modules/.modules.yaml]
 *
 * Global rules live next to the agent config; repo rules live in
 * ~/.pi/memory/repos/<key>/test-conflicts.yaml. Both are merged.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { memoryRoot, repoKey } from "../../memory/store.ts";

export type ContentionRule = { pattern: string; regex: RegExp };

export type GroupRule = { commands: string[]; configFiles: string[] };

export type TestRules = {
  groups: Record<string, GroupRule>;
  safe: string[];
  contention: ContentionRule[];
  longRunning: { seconds: number; nameHeuristic: RegExp };
  testRunners: string[];
  reuse: boolean;
  maxPassAgeMs: number;
  neverReuse: string[];
  produces: string[];
  keyEnv: string[];
  extraKeyPaths: string[];
};

type RulePresence = {
  longRunning: boolean;
  reuse: boolean;
  maxPassAge: boolean;
};

export const DEFAULT_LONG_RUNNING_SECONDS = 60;
export const DEFAULT_MAX_PASS_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_NAME_HEURISTIC = "e2e|integration|test:all|full";
/**
 * Keep in sync with DEFAULT_HEAVY_COMMANDS in pi-canopy's
 * packages/server/src/features/checks/heavy-command.ts; both share the pi-check lock.
 * `just` recipes with a body resolve to the runner inside, so only recipes made of
 * dependencies (`ci: check test`) need a pattern. `make` is opaque, so its test
 * targets are listed here. `e2e` stays exact: `e2e-ui` and `e2e-report` never exit.
 */
export const DEFAULT_TEST_RUNNERS = [
  "vitest",
  "jest",
  "mocha",
  "playwright",
  "cypress",
  "bun test",
  "pytest",
  "uv run pytest",
  "python -m pytest",
  "python3 -m pytest",
  "go test",
  "cargo test",
  "just ci",
  "make test",
  "/^make\\b.*\\stest[-:]\\S/",
  "make e2e",
  "make ci",
];

export const EMPTY_RULES: TestRules = {
  groups: {},
  safe: [],
  contention: [],
  longRunning: {
    seconds: DEFAULT_LONG_RUNNING_SECONDS,
    nameHeuristic: new RegExp(DEFAULT_NAME_HEURISTIC, "i"),
  },
  testRunners: DEFAULT_TEST_RUNNERS,
  reuse: true,
  maxPassAgeMs: DEFAULT_MAX_PASS_AGE_MS,
  neverReuse: [],
  produces: [],
  keyEnv: [],
  extraKeyPaths: [],
};

const TOP_LEVEL = new Set([
  "groups",
  "safe",
  "contention",
  "longRunning",
  "testRunners",
  "reuse",
  "maxPassAge",
  "neverReuse",
  "produces",
  "keyEnv",
  "extraKeyPaths",
]);
const GROUP_NAME = /^[a-z0-9][a-z0-9_.:-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown, where: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error(`${where} must be a list of strings`);
  }
  for (const pattern of value as string[]) checkPattern(pattern, where);
  return value as string[];
}

function checkPattern(pattern: string, where: string): void {
  if (!pattern.trim()) throw new Error(`${where}: empty pattern`);
  if (pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2) {
    try {
      new RegExp(pattern.slice(1, -1));
    } catch (error) {
      throw new Error(
        `${where}: bad regex ${pattern}: ${(error as Error).message}`,
      );
    }
  }
}

function regex(source: string, where: string): RegExp {
  try {
    return new RegExp(source, "i");
  } catch (error) {
    throw new Error(
      `${where}: bad regex ${source}: ${(error as Error).message}`,
    );
  }
}

function durationMs(value: unknown, where: string): number {
  if (typeof value !== "string") {
    throw new Error(`${where} must be a duration such as 24h`);
  }
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value.trim());
  if (!match) throw new Error(`${where}: invalid duration ${value}`);
  const amount = Number(match[1]);
  const unit = match[2];
  const multipliers: Readonly<Record<string, number>> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  const multiplier = multipliers[unit];
  if (multiplier === undefined)
    throw new Error(`${where}: invalid duration ${value}`);
  const result = amount * multiplier;
  if (!(result > 0) || !Number.isFinite(result)) {
    throw new Error(`${where} must be positive`);
  }
  return result;
}

function keyEnvList(value: unknown): string[] {
  const names = stringList(value, "keyEnv");
  for (const name of names) {
    if (
      name === "TEST_SLOTS" ||
      name.startsWith("PI_CHECK_") ||
      name.startsWith("PI_LOCK_")
    ) {
      throw new Error(`keyEnv: ${name} is runtime state and cannot be keyed`);
    }
  }
  return names;
}

function extraPathList(value: unknown): string[] {
  const paths = stringList(value, "extraKeyPaths");
  for (const path of paths) {
    const parts = path.split(/[\\/]+/);
    if (isAbsolute(path) || parts.includes("..")) {
      throw new Error(
        `extraKeyPaths: ${path} must be relative and stay inside the repo`,
      );
    }
  }
  return paths;
}

function presenceOf(text: string): RulePresence {
  const doc: unknown = parse(text) ?? {};
  if (!isRecord(doc)) throw new Error("rule file must be a mapping");
  return {
    longRunning: Object.hasOwn(doc, "longRunning"),
    reuse: Object.hasOwn(doc, "reuse"),
    maxPassAge: Object.hasOwn(doc, "maxPassAge"),
  };
}

/** Parse one rule file. Unknown keys are errors so a typo cannot disable a rule. */
export function parseTestRules(text: string): TestRules {
  const doc: unknown = parse(text) ?? {};
  if (!isRecord(doc)) throw new Error("rule file must be a mapping");
  for (const key of Object.keys(doc)) {
    if (!TOP_LEVEL.has(key)) throw new Error(`unknown key "${key}"`);
  }

  const groups: Record<string, GroupRule> = {};
  if (doc.groups !== undefined && doc.groups !== null) {
    if (!isRecord(doc.groups)) throw new Error("groups must be a mapping");
    for (const [name, body] of Object.entries(doc.groups)) {
      if (!GROUP_NAME.test(name)) throw new Error(`bad group name "${name}"`);
      if (name === "unknown" || name.startsWith("worktree:")) {
        throw new Error(`group name "${name}" is reserved`);
      }
      if (!isRecord(body)) throw new Error(`groups.${name} must be a mapping`);
      for (const key of Object.keys(body)) {
        if (key !== "commands" && key !== "configFiles") {
          throw new Error(`groups.${name}: unknown key "${key}"`);
        }
      }
      groups[name] = {
        commands: stringList(body.commands, `groups.${name}.commands`),
        configFiles: stringList(body.configFiles, `groups.${name}.configFiles`),
      };
    }
  }

  let safe: string[] = [];
  if (doc.safe !== undefined && doc.safe !== null) {
    if (!isRecord(doc.safe)) throw new Error("safe must be a mapping");
    for (const key of Object.keys(doc.safe)) {
      if (key !== "commands") throw new Error(`safe: unknown key "${key}"`);
    }
    safe = stringList(doc.safe.commands, "safe.commands");
  }

  const contention: ContentionRule[] = [];
  if (doc.contention !== undefined && doc.contention !== null) {
    if (!Array.isArray(doc.contention)) {
      throw new Error("contention must be a list");
    }
    for (const [i, item] of doc.contention.entries()) {
      if (!isRecord(item) || typeof item.pattern !== "string") {
        throw new Error(`contention[${i}] needs a string pattern`);
      }
      contention.push({
        pattern: item.pattern,
        regex: regex(item.pattern, `contention[${i}]`),
      });
    }
  }

  let longRunning = EMPTY_RULES.longRunning;
  if (doc.longRunning !== undefined && doc.longRunning !== null) {
    const lr = doc.longRunning;
    if (!isRecord(lr)) throw new Error("longRunning must be a mapping");
    const seconds = lr.seconds ?? DEFAULT_LONG_RUNNING_SECONDS;
    if (typeof seconds !== "number" || !(seconds > 0)) {
      throw new Error("longRunning.seconds must be a positive number");
    }
    const heuristic = lr.nameHeuristic ?? DEFAULT_NAME_HEURISTIC;
    if (typeof heuristic !== "string") {
      throw new Error("longRunning.nameHeuristic must be a string");
    }
    longRunning = {
      seconds,
      nameHeuristic: regex(heuristic, "longRunning.nameHeuristic"),
    };
  }

  const testRunners =
    doc.testRunners === undefined
      ? DEFAULT_TEST_RUNNERS
      : stringList(doc.testRunners, "testRunners");
  const reuse = doc.reuse ?? true;
  if (typeof reuse !== "boolean") throw new Error("reuse must be a boolean");
  const maxPassAgeMs =
    doc.maxPassAge === undefined
      ? DEFAULT_MAX_PASS_AGE_MS
      : durationMs(doc.maxPassAge, "maxPassAge");
  const neverReuse = stringList(doc.neverReuse, "neverReuse");
  const produces = stringList(doc.produces, "produces");
  const keyEnv = keyEnvList(doc.keyEnv);
  const extraKeyPaths = extraPathList(doc.extraKeyPaths);

  return {
    groups,
    safe,
    contention,
    longRunning,
    testRunners,
    reuse,
    maxPassAgeMs,
    neverReuse,
    produces,
    keyEnv,
    extraKeyPaths,
  };
}

/** Repo list settings extend global settings; explicit repo scalars win. */
export function mergeRules(
  global: TestRules,
  repo: TestRules | null,
  repoPresence: Partial<RulePresence> = {},
): TestRules {
  if (!repo) return global;
  const groups: Record<string, GroupRule> = { ...global.groups };
  for (const [name, rule] of Object.entries(repo.groups)) {
    const base = groups[name] ?? { commands: [], configFiles: [] };
    groups[name] = {
      commands: [...base.commands, ...rule.commands],
      configFiles: [...base.configFiles, ...rule.configFiles],
    };
  }
  return {
    groups,
    safe: [...global.safe, ...repo.safe],
    contention: [...global.contention, ...repo.contention],
    longRunning: repoPresence.longRunning
      ? repo.longRunning
      : global.longRunning,
    testRunners: [...new Set([...global.testRunners, ...repo.testRunners])],
    reuse: repoPresence.reuse ? repo.reuse : global.reuse,
    maxPassAgeMs: repoPresence.maxPassAge
      ? repo.maxPassAgeMs
      : global.maxPassAgeMs,
    neverReuse: [...new Set([...global.neverReuse, ...repo.neverReuse])],
    produces: [...new Set([...global.produces, ...repo.produces])],
    keyEnv: [...new Set([...global.keyEnv, ...repo.keyEnv])],
    extraKeyPaths: [
      ...new Set([...global.extraKeyPaths, ...repo.extraKeyPaths]),
    ],
  };
}

/** Merge rules from raw file texts (null: no file), as loadRules does. Throws on a parse error. */
export function rulesFromTexts(
  globalText: string | null,
  repoText: string | null,
): TestRules {
  const global = globalText === null ? EMPTY_RULES : parseTestRules(globalText);
  const repo = repoText === null ? null : parseTestRules(repoText);
  return mergeRules(
    global,
    repo,
    repoText === null ? {} : presenceOf(repoText),
  );
}

/** ~/.pi/agent/test-conflicts.yaml, three levels above this file. */
export function globalRulesPath(): string {
  if (process.env.PI_TEST_RULES_GLOBAL) return process.env.PI_TEST_RULES_GLOBAL;
  return join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
    "test-conflicts.yaml",
  );
}

export function repoRulesPath(cwd: string): string | null {
  const key = repoKey(cwd);
  if (!key) return null;
  return join(memoryRoot(), "repos", key, "test-conflicts.yaml");
}

/** Where coordinator state (locks, queues, history, rule log) lives. */
export function stateRoot(): string {
  return process.env.PI_TEST_STATE_DIR || join(homedir(), ".pi", "test-locks");
}

export function resultsRoot(): string {
  return (
    process.env.PI_TEST_RESULTS_DIR || join(homedir(), ".pi", "test-results")
  );
}

type CacheEntry = {
  mtimeMs: number;
  rules: TestRules;
  presence: RulePresence;
};
const lastGood = new Map<string, CacheEntry>();

export type LoadedRules = { rules: TestRules; errors: string[] };

function loadFile(path: string, errors: string[]): CacheEntry | null {
  if (!existsSync(path)) {
    lastGood.delete(path);
    return null;
  }
  try {
    const text = readFileSync(path, "utf8");
    const rules = parseTestRules(text);
    const presence = presenceOf(text);
    const entry = { mtimeMs: Date.now(), rules, presence };
    lastGood.set(path, entry);
    return entry;
  } catch (error) {
    errors.push(`${path}: ${(error as Error).message}`);
    // A broken file keeps its last good copy in use.
    return lastGood.get(path) ?? null;
  }
}

/** Load and merge global + repo rules for `cwd`. Errors never throw. */
export function loadRules(cwd: string): LoadedRules {
  const errors: string[] = [];
  const global = loadFile(globalRulesPath(), errors)?.rules ?? EMPTY_RULES;
  const repoPath = repoRulesPath(cwd);
  const repo = repoPath ? loadFile(repoPath, errors) : null;
  return {
    rules: mergeRules(global, repo?.rules ?? null, repo?.presence ?? {}),
    errors,
  };
}
