#!/usr/bin/env node
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { parseDocument } from "yaml";

import { classifyChain } from "../classify.ts";
import { runCheck, type CheckResult } from "../ledger/pipeline.ts";
import { LedgerStore } from "../ledger/store.ts";
import {
  CHECK_PRIORITIES,
  type CheckPriority,
  lockStatus,
} from "../lock-run.ts";
import { resolveCommand } from "../resolve.ts";
import { globalRulesPath, loadRules, repoRulesPath } from "../rules.ts";

const RESULT_PREFIX = "pi-check: ";

type Parsed = {
  command: string;
  subcommand?: string;
  options: Map<string, string | true>;
  argv: string[];
};

function parseArgs(args: readonly string[]): Parsed {
  const [command = "help", ...rawRest] = args;
  const rest = [...rawRest];
  const subcommand =
    command === "config" && rest[0] && !rest[0].startsWith("--")
      ? rest.shift()
      : undefined;
  const options = new Map<string, string | true>();
  const separator = rest.indexOf("--");
  const before = separator >= 0 ? rest.slice(0, separator) : rest;
  const argv = separator >= 0 ? rest.slice(separator + 1) : [];
  for (let i = 0; i < before.length; i++) {
    const token = before[i];
    if (!token.startsWith("--"))
      throw new Error(`unexpected argument: ${token}`);
    if (token === "--json" || token === "--force" || token === "--no-rerun") {
      options.set(token.slice(2), true);
      continue;
    }
    const value = before[++i];
    if (value === undefined) throw new Error(`${token} needs a value`);
    options.set(token.slice(2), value);
  }
  return { command, subcommand, options, argv };
}

function option(
  parsed: Parsed,
  name: string,
  fallback?: string,
): string | undefined {
  const value = parsed.options.get(name);
  return typeof value === "string" ? value : fallback;
}

function statusPayload(result: CheckResult): Record<string, unknown> {
  const outcome = result.reused
    ? "reused"
    : (result.lock?.outcome ??
      (result.status === "passed"
        ? "pass"
        : result.status === "timed_out"
          ? "timeout"
          : "fail"));
  return {
    v: 1,
    outcome,
    exitCode: result.exitCode,
    key: result.key,
    reused: result.reused
      ? {
          at: result.reusedAt,
          callerRef: result.reusedCallerRef,
          label: result.reusedLabel,
          logPath: result.logPath,
          durationMs: result.reusedDurationMs,
        }
      : undefined,
    contended: result.contended
      ? {
          overlapped: result.contendedOverlapped ?? [],
          firstExitCode: result.contendedFirstExitCode,
        }
      : undefined,
    waitMs: result.lock?.waitMs ?? 0,
    logPath: result.logPath,
  };
}

function logTail(path: string, lines = 30): string {
  try {
    return readFileSync(path, "utf8")
      .trimEnd()
      .split("\n")
      .slice(-lines)
      .join("\n");
  } catch {
    return "";
  }
}

function isCheckPriority(value: string): value is CheckPriority {
  return CHECK_PRIORITIES.some((priority) => priority === value);
}

async function run(parsed: Parsed): Promise<number> {
  if (!parsed.argv.length) throw new Error("run needs -- <argv...>");
  const cwd = option(parsed, "cwd", process.cwd()) ?? process.cwd();
  const timeout = option(parsed, "timeout");
  const timeoutSeconds = timeout === undefined ? undefined : Number(timeout);
  if (
    timeoutSeconds !== undefined &&
    (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)
  ) {
    throw new Error("--timeout must be a positive number of seconds");
  }
  const priority = option(parsed, "priority");
  if (priority !== undefined && !isCheckPriority(priority)) {
    throw new Error(`--priority must be one of ${CHECK_PRIORITIES.join(", ")}`);
  }
  const result = await runCheck({
    argv: parsed.argv,
    cwd,
    env: process.env,
    caller: option(parsed, "caller", "unknown") ?? "unknown",
    callerRef: option(parsed, "caller-ref"),
    label: option(parsed, "label", basename(parsed.argv[0])) ?? parsed.argv[0],
    setup: option(parsed, "setup"),
    force: parsed.options.get("force") === true,
    timeoutMs:
      timeoutSeconds === undefined ? undefined : timeoutSeconds * 1_000,
    noRerun: parsed.options.get("no-rerun") === true,
    priority,
  });
  if (result.reused) {
    process.stdout.write(`${result.detail}\n`);
    if (result.logPath) {
      const tail = logTail(result.logPath);
      if (tail) process.stdout.write(`${tail}\n`);
    }
    process.stdout.write("PI_CHECK_FORCE=1 to rerun.\n");
  }
  process.stderr.write(
    `${RESULT_PREFIX}${JSON.stringify(statusPayload(result))}\n`,
  );
  return result.exitCode ?? 1;
}

function status(parsed: Parsed): number {
  const value = lockStatus();
  if (parsed.options.get("json") === true) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  } else if (!value.holders.length && !value.waiters.length) {
    process.stdout.write("No check holders or waiters.\n");
  } else {
    for (const holder of value.holders) {
      process.stdout.write(
        `HOLDER ${holder.label ?? holder.command} pid=${holder.pid} deadline=${holder.effectiveDeadline}\n`,
      );
    }
    for (const waiter of value.waiters) {
      process.stdout.write(
        `WAITER ${waiter.label ?? waiter.command} pid=${waiter.pid}\n`,
      );
    }
  }
  return 0;
}

function sinceMs(value: string): number {
  const match = value.match(/^(\d+(?:\.\d+)?)([smhd])$/);
  if (!match) throw new Error("--since must look like 30m, 24h, or 7d");
  const scale = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
    match[2] as "s" | "m" | "h" | "d"
  ];
  return Number(match[1]) * scale;
}

function report(parsed: Parsed): number {
  const duration = sinceMs(option(parsed, "since", "7d") ?? "7d");
  const store = new LedgerStore();
  try {
    const value = store.report({ since: Date.now() - duration });
    if (parsed.options.get("json") === true) {
      process.stdout.write(`${JSON.stringify(value)}\n`);
    } else {
      process.stdout.write(
        [
          `Contended reruns: ${value.contendedBrowser} browser, ${value.contendedNonBrowser} non-browser`,
          `Lock wait: p50 ${value.waitP50Ms} ms, p95 ${value.waitP95Ms} ms`,
          `Lease kills: ${value.leaseKills}`,
          `Orphan processes killed: ${value.orphanKills}`,
          `Runs saved by reuse: ${value.runsSavedByReuse}`,
        ].join("\n") + "\n",
      );
    }
    return 0;
  } finally {
    store.close();
  }
}

function setConfig(parsed: Parsed): number {
  const cwd =
    option(parsed, "repo") ??
    option(parsed, "cwd", process.cwd()) ??
    process.cwd();
  const path = repoRulesPath(cwd);
  if (!path) throw new Error(`not inside a git repository: ${cwd}`);
  const raw = option(parsed, "values");
  if (!raw) throw new Error("config set needs --values JSON");
  const values: unknown = JSON.parse(raw);
  if (typeof values !== "object" || values === null || Array.isArray(values))
    throw new Error("--values must be a JSON object");
  const allowed = new Set([
    "reuse",
    "neverReuse",
    "produces",
    "keyEnv",
    "extraKeyPaths",
  ]);
  let original = "{}\n";
  try {
    original = readFileSync(path, "utf8");
  } catch {
    // A repo override does not exist until its first edit.
  }
  const doc = parseDocument(original);
  if (doc.errors.length)
    throw new Error(`repo config does not parse: ${doc.errors[0]?.message}`);
  for (const [key, value] of Object.entries(values)) {
    if (!allowed.has(key)) throw new Error(`unsupported config key: ${key}`);
    doc.set(key, value);
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, String(doc), { mode: 0o600 });
  renameSync(temporary, path);
  return 0;
}

function readRepoConfig(path: string): Record<string, unknown> {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const doc = parseDocument(source);
  if (doc.errors.length) return {};
  const editable = [
    "reuse",
    "neverReuse",
    "produces",
    "keyEnv",
    "extraKeyPaths",
  ];
  return Object.fromEntries(
    editable.flatMap((key) => {
      const value = doc.get(key);
      return value === undefined ? [] : [[key, value]];
    }),
  );
}

function config(parsed: Parsed): number {
  if (parsed.subcommand === "set") return setConfig(parsed);
  if (parsed.subcommand && parsed.subcommand !== "get")
    throw new Error(`unknown config command: ${parsed.subcommand}`);
  const cwd =
    option(parsed, "repo") ??
    option(parsed, "cwd", process.cwd()) ??
    process.cwd();
  const loaded = loadRules(cwd);
  const repoPath = repoRulesPath(cwd);
  const value = {
    cwd,
    globalPath: globalRulesPath(),
    repoPath,
    repo: repoPath === null ? {} : readRepoConfig(repoPath),
    rules: {
      ...loaded.rules,
      contention: loaded.rules.contention.map((rule) => ({
        pattern: rule.pattern,
      })),
      longRunning: {
        seconds: loaded.rules.longRunning.seconds,
        nameHeuristic: loaded.rules.longRunning.nameHeuristic.source,
      },
    },
    errors: loaded.errors,
  };
  process.stdout.write(
    `${JSON.stringify(value, null, parsed.options.get("json") ? 0 : 2)}\n`,
  );
  return loaded.errors.length ? 1 : 0;
}

function resolve(parsed: Parsed): number {
  if (!parsed.argv.length) throw new Error("resolve needs -- <argv...>");
  const cwd = option(parsed, "cwd", process.cwd()) ?? process.cwd();
  const loaded = loadRules(cwd);
  const quote = (word: string) => `'${word.split("'").join(`'\\''`)}'`;
  const chain = resolveCommand(parsed.argv.map(quote).join(" "), cwd);
  process.stdout.write(
    `${JSON.stringify({ chain, classification: classifyChain(chain, loaded.rules), errors: loaded.errors })}\n`,
  );
  return loaded.errors.length ? 1 : 0;
}

function usage(): number {
  process.stdout.write(
    `pi-check commands:\n  run --caller NAME --label TEXT --cwd DIR [--timeout SEC] [--priority gate|rerun|adhoc] [--no-rerun] [--force] -- <argv...>\n  status [--json]\n  config get --repo DIR [--json]
  config set --repo DIR --values JSON
  report [--since 7d] [--json]
  resolve --cwd DIR -- <argv...>\n`,
  );
  return 0;
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.command === "run") return run(parsed);
  if (parsed.command === "status") return status(parsed);
  if (parsed.command === "config") return config(parsed);
  if (parsed.command === "report") return report(parsed);
  if (parsed.command === "resolve") return resolve(parsed);
  if (parsed.command === "help" || parsed.command === "--help") return usage();
  throw new Error(`unknown command: ${parsed.command}`);
}

function isInvoked(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isInvoked()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${message}\n`);
      process.stderr.write(
        `${RESULT_PREFIX}${JSON.stringify({ status: "failed", exitCode: 1, reused: false, detail: message, contended: false })}\n`,
      );
      process.exitCode = 1;
    },
  );
}
