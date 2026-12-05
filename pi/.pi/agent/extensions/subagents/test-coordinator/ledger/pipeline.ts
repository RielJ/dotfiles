import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  createWriteStream,
  mkdirSync,
  readFileSync,
  rmSync,
  type WriteStream,
} from "node:fs";
import { loadavg, freemem } from "node:os";
import { basename, dirname, join } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";

import { classifyChain, patternMatches } from "../classify.ts";
import {
  type CheckPriority,
  lockRun,
  type LockRunSummary,
} from "../lock-run.ts";
import { isStale, processStartTime, withMutex } from "../locks.ts";
import { preserveArgvPipeExit } from "../pipe-exit.ts";
import { resolveCommand } from "../resolve.ts";
import { loadRules, resultsRoot, stateRoot, type TestRules } from "../rules.ts";
import { writeJsonAtomic } from "../store.ts";
import { envFingerprint } from "./env-key.ts";
import {
  LedgerStore,
  type LedgerKey,
  type LedgerOutcome,
  type ResultRecord,
  type RunOutcome,
} from "./store.ts";
import { repoKeyOf, treeOf, type TreeSha } from "./tree-key.ts";

const execFileAsync = promisify(execFile);
const FLIGHT_POLL_MS = 100;
const FLIGHT_REPORT_MS = 10_000;

export type CheckStatus = "passed" | "failed" | "timed_out";

export type CheckResult = {
  id: string;
  status: CheckStatus;
  exitCode: number | null;
  reused: boolean;
  reusedFrom?: string;
  reusedAt?: number;
  reusedCallerRef?: string;
  reusedLabel?: string;
  reusedDurationMs?: number;
  key?: string;
  logPath?: string;
  detail: string;
  tree?: string;
  env: string;
  lock?: LockRunSummary;
  contended?: boolean;
  contendedOverlapped?: readonly string[];
  contendedFirstExitCode?: number | null;
};

export type RunCheckArgs = {
  argv: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  caller: string;
  callerRef?: string;
  label: string;
  setup?: string;
  force?: boolean;
  timeoutMs?: number;
  noRerun?: boolean;
  priority?: CheckPriority;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
};

type RepoContext = { root: string; subdir: string; commitSha?: string };
type FlightOwner = {
  pid: number;
  startTime: string;
  token: string;
  at: number;
  label: string;
  caller: string;
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class TeeWritable extends Writable {
  private readonly primary: NodeJS.WritableStream;
  private readonly log: WriteStream;

  constructor(primary: NodeJS.WritableStream, log: WriteStream) {
    super();
    this.primary = primary;
    this.log = log;
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    done: (error?: Error | null) => void,
  ): void {
    this.primary.write(chunk);
    if (typeof chunk === "string") this.log.write(chunk, encoding, done);
    else this.log.write(chunk, done);
  }
}

function shellQuote(word: string): string {
  return `'${word.split("'").join(`'\\''`)}'`;
}

function commandText(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

async function repoContext(cwd: string): Promise<RepoContext | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel", "--show-prefix"],
      { cwd, encoding: "utf8", timeout: 10_000 },
    );
    const [root, subdir = ""] = stdout.trimEnd().split("\n");
    if (!root) return undefined;
    let commitSha: string | undefined;
    try {
      const head = await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
      });
      commitSha = head.stdout.trim();
    } catch {
      // Unborn repositories still get a tree key.
    }
    return { root, subdir, commitSha };
  } catch {
    return undefined;
  }
}

function matchesAny(
  patterns: readonly string[],
  chain: ReturnType<typeof resolveCommand>,
): boolean {
  return chain.segments.some((segment) =>
    patterns.some((pattern) => patternMatches(pattern, segment.words)),
  );
}

function ledgerKeyHash(key: LedgerKey): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        key.repo,
        key.tree,
        key.argv,
        key.subdir,
        key.setup,
        key.env,
        key.scope,
      ]),
    )
    .digest("hex");
}

function flightFile(hash: string): string {
  return join(stateRoot(), "flights", `${hash}.json`);
}

function isFlightOwner(value: unknown): value is FlightOwner {
  if (typeof value !== "object" || value === null) return false;
  return (
    "pid" in value &&
    typeof value.pid === "number" &&
    "startTime" in value &&
    typeof value.startTime === "string" &&
    "token" in value &&
    typeof value.token === "string" &&
    "at" in value &&
    typeof value.at === "number" &&
    "label" in value &&
    typeof value.label === "string" &&
    "caller" in value &&
    typeof value.caller === "string"
  );
}

function readFlight(path: string): FlightOwner | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isFlightOwner(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function tryAcquireFlight(args: {
  hash: string;
  token: string;
  label: string;
  caller: string;
}): { acquired: boolean; owner?: FlightOwner } {
  return withMutex(() => {
    const path = flightFile(args.hash);
    mkdirSync(dirname(path), { recursive: true });
    const current = readFlight(path);
    if (current && !isStale(current)) {
      return { acquired: false, owner: current };
    }
    rmSync(path, { force: true });
    const owner: FlightOwner = {
      pid: process.pid,
      startTime: processStartTime(process.pid),
      token: args.token,
      at: Date.now(),
      label: args.label,
      caller: args.caller,
    };
    writeJsonAtomic(path, owner);
    return { acquired: true };
  });
}

function releaseFlight(hash: string, token: string): void {
  withMutex(() => {
    const path = flightFile(hash);
    if (readFlight(path)?.token === token) rmSync(path, { force: true });
  });
}

async function acquireFlight(args: {
  hash: string;
  label: string;
  caller: string;
  stderr: NodeJS.WritableStream;
}): Promise<string> {
  const token = randomUUID();
  let nextReportAt = 0;
  for (;;) {
    const attempt = tryAcquireFlight({ ...args, token });
    if (attempt.acquired) return token;
    if (attempt.owner && Date.now() >= nextReportAt) {
      const elapsed = Math.max(
        0,
        Math.floor((Date.now() - attempt.owner.at) / 1000),
      );
      args.stderr.write(
        `joining ${attempt.owner.label} (${attempt.owner.caller}, pid ${attempt.owner.pid}, ${elapsed}s)\n`,
      );
      nextReportAt = Date.now() + FLIGHT_REPORT_MS;
    }
    await delay(FLIGHT_POLL_MS);
  }
}

function originalId(record: ResultRecord): string {
  return basename(record.logPath).replace(/\.log$/, "");
}

function checkStatus(outcome: LedgerOutcome): CheckStatus {
  if (outcome === "pass") return "passed";
  if (outcome === "timeout") return "timed_out";
  return "failed";
}

function ledgerOutcome(summary: LockRunSummary): LedgerOutcome {
  if (summary.outcome === "timeout" || summary.outcome === "lease-killed") {
    return "timeout";
  }
  return summary.exitCode === 0 ? "pass" : "fail";
}

function runOutcome(summary: LockRunSummary): RunOutcome {
  if (summary.outcome === "timeout") return "timeout";
  return summary.outcome;
}

function recordRun(args: {
  store: LedgerStore;
  summary: LockRunSummary;
  input: RunCheckArgs;
  logPath: string;
}): void {
  args.store.recordRun({
    id: args.summary.id,
    label: args.summary.label,
    caller: args.summary.caller,
    callerRef: args.summary.callerRef,
    cwd: args.input.cwd,
    argv: args.input.argv,
    groups: args.summary.groups,
    queuedAt: args.summary.queuedAt,
    startedAt: args.summary.startedAt,
    endedAt: args.summary.endedAt,
    waitMs: args.summary.waitMs,
    exitCode: args.summary.exitCode,
    outcome: runOutcome(args.summary),
    overlapped: args.summary.overlapped,
    load1AtStart: args.summary.load1AtStart,
    freeGbAtStart: args.summary.freeGbAtStart,
    logPath: args.logPath,
    orphansKilled: args.summary.orphansKilled,
    rerunOf: args.summary.rerunOf,
    priority: args.summary.rerunOf ? "rerun" : args.input.priority,
  });
}

function recordReuse(args: {
  store: LedgerStore;
  input: RunCheckArgs;
  id: string;
  from: ResultRecord;
}): void {
  const now = Date.now();
  args.store.recordRun({
    id: args.id,
    label: args.input.label,
    caller: args.input.caller,
    callerRef: args.input.callerRef,
    cwd: args.input.cwd,
    argv: args.input.argv,
    groups: [],
    queuedAt: now,
    startedAt: now,
    endedAt: now,
    waitMs: 0,
    exitCode: 0,
    outcome: "reused",
    overlapped: [],
    reusedFrom: originalId(args.from),
    load1AtStart: loadavg()[0] ?? 0,
    freeGbAtStart: freemem() / 1024 ** 3,
    logPath: args.from.logPath,
    orphansKilled: 0,
    priority: args.input.priority,
  });
}

function reusedResult(args: {
  id: string;
  record: ResultRecord;
  env: string;
  key: string;
}): CheckResult {
  const from = originalId(args.record);
  return {
    id: args.id,
    status: "passed",
    exitCode: 0,
    reused: true,
    reusedFrom: from,
    reusedAt: args.record.at,
    reusedCallerRef: args.record.callerRef,
    reusedLabel: args.record.label,
    reusedDurationMs: args.record.durationMs,
    key: args.key,
    logPath: args.record.logPath,
    detail: `reused ${from} (same files and environment)`,
    tree: args.record.tree,
    env: args.env,
  };
}

function canReuse(args: {
  input: RunCheckArgs;
  rules: TestRules;
  neverReuse: boolean;
  env: NodeJS.ProcessEnv;
}): boolean {
  return (
    args.env.PI_CHECK !== "off" &&
    !args.input.force &&
    args.env.PI_CHECK_FORCE !== "1" &&
    args.env.PI_CHECK_REUSE !== "off" &&
    args.rules.reuse &&
    !args.neverReuse
  );
}

function findPass(args: {
  store: LedgerStore;
  key: LedgerKey;
  maxAgeMs: number;
  stderr: NodeJS.WritableStream;
}): ResultRecord | undefined {
  try {
    return args.store.findFreshPass({
      key: args.key,
      maxAgeMs: args.maxAgeMs,
    });
  } catch (error) {
    args.stderr.write(
      `pi-check: ledger lookup failed: ${(error as Error).message}\n`,
    );
    return undefined;
  }
}

function safely(action: () => void, stderr: NodeJS.WritableStream): void {
  try {
    action();
  } catch (error) {
    stderr.write(
      `pi-check: ledger write failed: ${(error as Error).message}\n`,
    );
  }
}

async function closeLog(log: WriteStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    log.once("error", reject);
    log.end(resolve);
  });
}

async function executeAttempt(args: {
  input: RunCheckArgs;
  env: NodeJS.ProcessEnv;
  groups: readonly string[];
  flightHash?: string;
  logPath: string;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  exclusive?: boolean;
  priority?: CheckPriority;
  rerunOf?: string;
  label?: string;
}): Promise<LockRunSummary> {
  const log = createWriteStream(args.logPath, { flags: "a", mode: 0o600 });
  const logOut = new TeeWritable(args.stdout, log);
  const logErr = new TeeWritable(args.stderr, log);
  try {
    return await lockRun({
      argv: preserveArgvPipeExit(args.input.argv),
      cwd: args.input.cwd,
      env: args.env,
      groups: args.groups,
      exclusiveGroups: ["browser"],
      exclusive: args.exclusive,
      priority: args.priority ?? args.input.priority,
      rerunOf: args.rerunOf,
      timeoutSeconds:
        args.input.timeoutMs === undefined
          ? undefined
          : args.input.timeoutMs / 1000,
      label: args.label ?? args.input.label,
      caller: args.input.caller,
      callerRef: args.input.callerRef,
      key: args.flightHash,
      lock: args.exclusive || args.groups.length > 0,
      stdout: logOut,
      stderr: logErr,
    });
  } finally {
    if (!log.closed) await closeLog(log);
  }
}

function isContended(args: {
  summary: LockRunSummary;
  logPath: string;
  rules: TestRules;
}): boolean {
  if (args.summary.exitCode === 0 || !args.summary.overlapped.length)
    return false;
  if (
    args.summary.exitCode === 124 ||
    args.summary.outcome === "timeout" ||
    args.summary.outcome === "lease-killed"
  ) {
    return true;
  }
  const log = readFileSync(args.logPath, "utf8");
  return args.rules.contention.some((rule) => rule.regex.test(log));
}

/** Content-addressed check pipeline shared by CLI and in-process callers. */
export async function runCheck(input: RunCheckArgs): Promise<CheckResult> {
  if (!input.argv.length) throw new Error("pi-check: command argv is empty");
  const id = `check-${randomUUID()}`;
  const env = { ...process.env, ...input.env };
  const stderr = input.stderr ?? process.stderr;
  const stdout = input.stdout ?? process.stdout;
  const loaded = loadRules(input.cwd);
  for (const error of loaded.errors) stderr.write(`pi-check rules: ${error}\n`);
  const rules = loaded.rules;
  const chain = resolveCommand(commandText(input.argv), input.cwd);
  const classification = classifyChain(chain, rules);
  const context = await repoContext(input.cwd);
  const repo = repoKeyOf(input.cwd);
  let tree: TreeSha | undefined;
  try {
    tree = await treeOf({ cwd: input.cwd });
  } catch (error) {
    stderr.write(
      `pi-check: tree key unavailable: ${(error as Error).message}\n`,
    );
  }
  const fingerprint = await envFingerprint({
    cwd: input.cwd,
    env,
    chain: chain.segments.map((segment) => segment.words),
    repoRoot: context?.root ?? input.cwd,
    keyEnv: rules.keyEnv,
    extraKeyPaths: rules.extraKeyPaths,
  });
  const scope = matchesAny(rules.produces, chain)
    ? (context?.root ?? input.cwd)
    : "";
  const key =
    repo && tree
      ? {
          repo,
          tree,
          // Executed argv: passes recorded before the pipe fix stop matching.
          argv: preserveArgvPipeExit(input.argv),
          subdir: context?.subdir ?? "",
          setup: input.setup ?? "",
          env: fingerprint.hash,
          scope,
        }
      : undefined;
  const neverReuse = matchesAny(rules.neverReuse, chain);
  const reuse = canReuse({ input, rules, neverReuse, env });
  const bypassed = env.PI_CHECK === "off";
  let store: LedgerStore | undefined;
  try {
    store = new LedgerStore();
  } catch (error) {
    stderr.write(`pi-check: ledger unavailable: ${(error as Error).message}\n`);
  }

  if (key && reuse && store) {
    const pass = findPass({
      store,
      key,
      maxAgeMs: rules.maxPassAgeMs,
      stderr,
    });
    if (pass) {
      safely(() => recordReuse({ store, input, id, from: pass }), stderr);
      store.close();
      return reusedResult({
        id,
        record: pass,
        env: fingerprint.hash,
        key: ledgerKeyHash(key),
      });
    }
  }

  let flightHash: string | undefined;
  let flightToken: string | undefined;
  if (key && store && !bypassed) {
    flightHash = ledgerKeyHash(key);
    flightToken = await acquireFlight({
      hash: flightHash,
      label: input.label,
      caller: input.caller,
      stderr,
    });
    if (reuse) {
      const pass = findPass({
        store,
        key,
        maxAgeMs: rules.maxPassAgeMs,
        stderr,
      });
      if (pass) {
        safely(() => recordReuse({ store, input, id, from: pass }), stderr);
        releaseFlight(flightHash, flightToken);
        store.close();
        return reusedResult({
          id,
          record: pass,
          env: fingerprint.hash,
          key: ledgerKeyHash(key),
        });
      }
    }
  }

  const logPath = join(resultsRoot(), "runs", `${id}.log`);
  mkdirSync(dirname(logPath), { recursive: true });
  try {
    let summary = await executeAttempt({
      input,
      env,
      groups: classification.groups,
      flightHash,
      logPath,
      stdout,
      stderr,
    });
    let outcome = ledgerOutcome(summary);
    let cacheable = true;
    const contended = isContended({ summary, logPath, rules });
    let contendedOverlapped: readonly string[] | undefined;
    let contendedFirstExitCode: number | null | undefined;
    if (contended) {
      contendedOverlapped = summary.overlapped;
      contendedFirstExitCode = summary.exitCode;
      summary = { ...summary, outcome: "contended" };
      if (store)
        safely(() => recordRun({ store, summary, input, logPath }), stderr);
      const overlap = summary.overlapped.join(", ");
      const marker = input.noRerun
        ? `failed under contention (overlapped: ${overlap})\n`
        : `failed under contention (overlapped: ${overlap}), rerunning alone\n`;
      appendFileSync(logPath, marker);
      stderr.write(marker);
      if (input.noRerun) {
        cacheable = false;
      } else {
        summary = await executeAttempt({
          input,
          env,
          groups: classification.groups,
          flightHash,
          logPath,
          stdout,
          stderr,
          exclusive: true,
          priority: "rerun",
          rerunOf: summary.id,
          label: `${input.label} (contention rerun)`,
        });
        outcome = ledgerOutcome(summary);
      }
    }
    let stable = false;
    if (tree) {
      try {
        stable = (await treeOf({ cwd: input.cwd })) === tree;
      } catch {
        stable = false;
      }
    }
    if (store) {
      safely(() => recordRun({ store, summary, input, logPath }), stderr);
      if (key && stable && cacheable && summary.outcome !== "bypassed") {
        safely(
          () =>
            store.recordResult({
              ...key,
              outcome,
              exitCode: summary.exitCode,
              durationMs: summary.endedAt - summary.startedAt,
              at: summary.endedAt,
              logPath,
              caller: input.caller,
              callerRef: input.callerRef,
              label: input.label,
              commitSha: context?.commitSha,
            }),
          stderr,
        );
      }
    }
    const detail = stable
      ? `${outcome} (${summary.endedAt - summary.startedAt} ms)`
      : "not cached: files changed during the run";
    return {
      id,
      status: checkStatus(outcome),
      exitCode: summary.exitCode,
      reused: false,
      key: key ? ledgerKeyHash(key) : undefined,
      logPath,
      detail,
      tree,
      env: fingerprint.hash,
      lock: summary,
      contended,
      contendedOverlapped,
      contendedFirstExitCode,
    };
  } finally {
    if (flightHash && flightToken) releaseFlight(flightHash, flightToken);
    store?.close();
  }
}
