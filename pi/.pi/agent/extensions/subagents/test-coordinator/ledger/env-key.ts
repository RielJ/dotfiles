/**
 * Ledger key, env part (check-runner spec R3.4).
 *
 * A SHA-256 over a canonical JSON object of everything outside the tree that
 * can change a check's result: tool versions, allowlisted environment
 * variables, install markers, platform and arch. `PWD`, session ids and
 * slot counts are deliberately left out so they never split the key.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Bump to invalidate every stored result when the key's shape changes. */
export const LEDGER_VERSION = 1;

const PROBE_TIMEOUT_MS = 5_000;

const EXACT_VARS: ReadonlySet<string> = new Set([
  "CI",
  "NODE_ENV",
  "NODE_OPTIONS",
]);
const VAR_PREFIXES = [
  "TEST_",
  "VITEST_",
  "PLAYWRIGHT_",
  "PYTEST_",
  "E2E_",
] as const;
const EXCLUDED_VARS: ReadonlySet<string> = new Set(["TEST_SLOTS"]);
const EXCLUDED_PREFIXES = ["PI_CHECK_", "PI_LOCK_"] as const;

const MARKER_PATHS = [
  "node_modules/.modules.yaml",
  "node_modules/.package-lock.json",
  ".venv/pyvenv.cfg",
  ".venv/.lock",
] as const;

const PYTHON_COMMANDS: ReadonlySet<string> = new Set([
  "uv",
  "python",
  "python3",
  "pytest",
]);
const BUN_COMMANDS: ReadonlySet<string> = new Set(["bun", "bunx"]);

export type EnvParts = {
  runtimes: Record<string, string>;
  vars: Record<string, string>;
  markers: Record<string, string>;
  platform: string;
  arch: string;
  version: number;
};

/** Does an environment variable name take part in the env key? */
export function isKeyedVar(args: {
  name: string;
  keyEnv?: readonly string[];
}): boolean {
  const { name } = args;
  if (EXCLUDED_VARS.has(name)) return false;
  if (EXCLUDED_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  if (EXACT_VARS.has(name)) return true;
  if (VAR_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return args.keyEnv?.includes(name) ?? false;
}

/** The keyed variables of `env` that are set, as a plain record. */
export function keyedVars(args: {
  env: NodeJS.ProcessEnv;
  keyEnv?: readonly string[];
}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(args.env)) {
    if (value === undefined) continue;
    if (isKeyedVar({ name, keyEnv: args.keyEnv })) out[name] = value;
  }
  return out;
}

/** JSON with object keys sorted at every level, so equal data hashes equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const compareKeys = ([a]: [string, unknown], [b]: [string, unknown]) =>
      a.localeCompare(b);
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(compareKeys)
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// ── Runtime probes ──────────────────────────────────────────────────

const probeCache = new Map<string, Promise<string>>();

/** Forget cached runtime probes (tests only). */
export function resetRuntimeProbeCache(): void {
  probeCache.clear();
}

function probe(args: {
  tool: string;
  argv: readonly string[];
  cwd: string;
  path: string | undefined;
}): Promise<string> {
  const cacheKey = `${args.tool}\0${args.cwd}\0${args.path ?? ""}`;
  const cached = probeCache.get(cacheKey);
  if (cached) return cached;
  const result = execFileAsync(args.tool, [...args.argv], {
    cwd: args.cwd,
    env: args.path === undefined ? {} : { PATH: args.path },
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  }).then(
    // Python 2 prints its version on stderr.
    ({ stdout, stderr }) => stdout.trim() || stderr.trim() || "missing",
    () => "missing",
  );
  probeCache.set(cacheKey, result);
  return result;
}

function firstWords(chain: readonly (readonly string[])[]): Set<string> {
  const words = new Set<string>();
  for (const command of chain) {
    const first = command[0];
    if (first !== undefined) words.add(first);
  }
  return words;
}

function anyIn(words: ReadonlySet<string>, wanted: ReadonlySet<string>) {
  for (const word of words) if (wanted.has(word)) return true;
  return false;
}

async function runtimesOf(args: {
  cwd: string;
  path: string | undefined;
  chain: readonly (readonly string[])[];
}): Promise<Record<string, string>> {
  const words = firstWords(args.chain);
  const base = { cwd: args.cwd, path: args.path };
  const probes: [string, Promise<string>][] = [
    ["node", probe({ ...base, tool: "node", argv: ["-v"] })],
  ];
  if (anyIn(words, PYTHON_COMMANDS)) {
    probes.push([
      "python",
      probe({ ...base, tool: "python", argv: ["--version"] }),
    ]);
  }
  if (anyIn(words, BUN_COMMANDS)) {
    probes.push(["bun", probe({ ...base, tool: "bun", argv: ["--version"] })]);
  }
  const out: Record<string, string> = {};
  for (const [name, pending] of probes) out[name] = await pending;
  return out;
}

// ── Markers ─────────────────────────────────────────────────────────

async function hashFile(path: string): Promise<string | null> {
  try {
    return createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  } catch {
    return null; // missing, or a directory
  }
}

async function markersOf(args: {
  cwd: string;
  repoRoot: string;
  extraKeyPaths?: readonly string[];
}): Promise<Record<string, string>> {
  // When cwd is the repo root, one base is enough.
  const bases: (readonly [string, string])[] = [["cwd", args.cwd]];
  if (resolve(args.repoRoot) !== resolve(args.cwd)) {
    bases.push(["repo", args.repoRoot]);
  }
  const out: Record<string, string> = {};
  for (const rel of [...MARKER_PATHS, ...(args.extraKeyPaths ?? [])]) {
    for (const [label, base] of bases) {
      const hash = await hashFile(join(base, rel));
      if (hash !== null) out[`${label}:${rel}`] = hash;
    }
  }
  return out;
}

// ── Fingerprint ─────────────────────────────────────────────────────

export async function envFingerprint(args: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Resolved argv chain: one argv per command the check runs. */
  chain: readonly (readonly string[])[];
  repoRoot: string;
  keyEnv?: readonly string[];
  extraKeyPaths?: readonly string[];
}): Promise<{ hash: string; parts: EnvParts }> {
  const parts: EnvParts = {
    runtimes: await runtimesOf({
      cwd: args.cwd,
      path: args.env.PATH,
      chain: args.chain,
    }),
    vars: keyedVars({ env: args.env, keyEnv: args.keyEnv }),
    markers: await markersOf({
      cwd: args.cwd,
      repoRoot: args.repoRoot,
      extraKeyPaths: args.extraKeyPaths,
    }),
    platform: process.platform,
    arch: process.arch,
    version: LEDGER_VERSION,
  };
  const hash = createHash("sha256").update(canonicalJson(parts)).digest("hex");
  return { hash, parts };
}
