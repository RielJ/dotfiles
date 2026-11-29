/**
 * The test coordinator: deterministic code in the top-level pi session.
 *
 * submit() → classify (rules, then cached or fresh consult) → wait (FIFO among
 * conflicting requests in this session, resource gate, machine-wide locks)
 * → run (code runner) → [contention rerun alone] → deliver.
 *
 * LLMs are only reached through the `consult` callback (unmatched commands);
 * contention evidence goes to `onContention`, which drafts a rule.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

import { repoKey } from "../../memory/store.ts";
import { type Classification, classifyChain, scriptsHash } from "./classify.ts";
import type { FeedInput } from "./feed.ts";
import {
  type GateConfig,
  type Probe,
  gateAllows,
  systemProbe,
} from "./gate.ts";
import {
  abandon,
  listLocks,
  processStartTime,
  recordProcessGroup,
  release,
  tryAcquire,
} from "./locks.ts";
import { type ResolvedChain, chainKey, resolveCommand } from "./resolve.ts";
import {
  type LoadedRules,
  loadRules,
  resultsRoot,
  type TestRules,
} from "./rules.ts";
import {
  type RunHandle,
  type RunOutcome,
  type RunStatus,
  currentTree,
  runLogPaths,
  startRun,
} from "./runner.ts";
import {
  findReusablePass,
  type HistoryEntry,
  queuePath,
  readHistory,
  readVerdict,
  recordRun,
  writeJsonAtomic,
  writeVerdict,
} from "./store.ts";

export type TestsConfig = GateConfig & {
  defaultTimeoutMinutes: number;
  gateRecheckSeconds: number;
  resolveDepth: number;
  consultTimeoutSeconds: number;
  /** A clean PASS at the same HEAD this recent is returned instead of rerun. 0 = never. */
  reusePassMs: number;
};

export const DEFAULT_TESTS_CONFIG: TestsConfig = {
  minFreeMemoryGb: 4,
  maxLoadPerCore: 0.8,
  defaultTimeoutMinutes: 20,
  gateRecheckSeconds: 15,
  resolveDepth: 5,
  consultTimeoutSeconds: 120,
  reusePassMs: 30 * 60_000,
};

/** Lock waits are polled faster than the resource gate. */
const LOCK_POLL_MS = 2_000;
const RECENT_KEEP = 50;

export type RequestInput = {
  /** Chosen by the requester so it can return the ID before the coordinator sees the file. */
  requestId?: string;
  requester: string;
  /** Opaque routing for the wiring layer (where to deliver the result). */
  replyTo: string;
  cwd: string;
  test: string;
  setup?: string;
  readyUrl?: string;
  timeoutMinutes?: number;
  branch?: string;
  /** Run even when a recent clean PASS at the same HEAD could be reused. */
  force?: boolean;
};

export type RequestState =
  | "classifying"
  | "waiting"
  | "running"
  | "done"
  | "superseded"
  | "aborted";

export type ClassifiedBy = HistoryEntry["classifiedBy"];

export type ResultStatus = RunStatus | "superseded";

export type ContentionNote = {
  signature: string;
  overlapped: string[];
  firstStatus: RunStatus;
  firstLogPath: string;
};

export type Window = { startedAt: number; endedAt: number };

export type StoredContention = ContentionNote & { firstWindow: Window };

export type TestResult = {
  requestId: string;
  status: ResultStatus;
  durationMs: number;
  groups: string[];
  exclusive: boolean;
  logTail: string;
  logPath?: string;
  resultDir: string;
  treeChanged: string[];
  startedAt?: number;
  endedAt?: number;
  detail?: string;
  contention?: ContentionNote;
  /** Commit the run tested, and whether the tree matched it throughout. */
  head?: string;
  clean?: boolean;
  /** Set when nothing ran: the request ID whose PASS was returned. */
  reusedFrom?: string;
};

export type TestRequest = RequestInput & {
  requestId: string;
  sessionId: string;
  submittedAt: number;
  state: RequestState;
  key: string;
  repo: string | null;
  scriptsHash: string;
  /** cwd relative to its worktree root; undefined outside git. */
  subdir?: string;
  groups: string[];
  exclusive: boolean;
  classifiedBy?: ClassifiedBy;
  classifyNote?: string;
  waitReason?: string;
  waitKind?: "fifo" | "gate" | "lock";
  contention?: StoredContention;
  events: Array<{ at: number; state: RequestState | "rerun"; note?: string }>;
  result?: TestResult;
};

export type ConsultVerdict = { groups: string[] | "unknown"; reason: string };

export type ConsultFn = (args: {
  request: TestRequest;
  chain: ResolvedChain;
  classification: Classification;
}) => Promise<ConsultVerdict>;

export type ContentionEvidence = {
  request: TestRequest;
  signature: string;
  overlapped: Array<
    Pick<
      HistoryEntry,
      "requestId" | "command" | "cwd" | "groups" | "startedAt" | "endedAt"
    >
  >;
  firstLogPath: string;
  rerunLogPath: string;
  window: { startedAt: number; endedAt: number };
};

export type CoordinatorOptions = {
  sessionId: string;
  config?: Partial<TestsConfig>;
  deliver: (request: TestRequest, text: string) => void;
  consult?: ConsultFn;
  onContention?: (evidence: ContentionEvidence) => void;
  onChange?: () => void;
  /** Activity for the tester window. Must not throw; errors are ignored. */
  onActivity?: (event: FeedInput) => void;
  probe?: Probe;
  rules?: (cwd: string) => LoadedRules;
};

export function newRequestId(): string {
  return `t${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
}

export function worktreeOf(cwd: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  } catch {
    return resolvePath(cwd);
  }
}

function conflicts(a: TestRequest, b: TestRequest): boolean {
  if (a.exclusive || b.exclusive) return true;
  return a.groups.some((g) => b.groups.includes(g));
}

function readLogText(path: string): string {
  try {
    const size = statSync(path).size;
    const text = readFileSync(path, "utf8");
    return size > 1024 * 1024 ? text.slice(-1024 * 1024) : text;
  } catch {
    return "";
  }
}

export function formatResult(request: TestRequest, result: TestResult): string {
  const secs = (result.durationMs / 1000).toFixed(1);
  const lines = [
    `Test result ${result.requestId}: ${result.status.toUpperCase()}${result.durationMs ? ` (${secs} s)` : ""}`,
    `Command: ${request.test}`,
    `Cwd: ${request.cwd}`,
  ];
  const named = result.groups.filter((g) => !g.startsWith("worktree:"));
  lines.push(
    `Conflict groups: ${result.exclusive ? "unknown (ran alone)" : named.join(", ") || "none"}`,
  );
  if (result.detail) lines.push(`Detail: ${result.detail}`);
  if (result.treeChanged.length) {
    lines.push(
      `WARNING tree changed during run: ${result.treeChanged.join(", ")}. The result may match neither version; rerun before trusting it.`,
    );
  }
  if (result.contention) {
    const c = result.contention;
    lines.push(
      `Contention: first run ${c.firstStatus} matching /${c.signature}/ while ${c.overlapped.join(", ")} overlapped; rerun alone: ${result.status}. First log: ${c.firstLogPath}`,
    );
  }
  if (result.logPath) lines.push(`Full log: ${result.logPath}`);
  if (result.logTail) lines.push("--- last lines ---", result.logTail);
  return lines.join("\n");
}

export class TestCoordinator {
  readonly sessionId: string;
  readonly config: TestsConfig;
  private requests: TestRequest[] = [];
  private finished: TestRequest[] = [];
  private running = new Map<string, RunHandle>();
  private pumping = false;
  private pumpAgain = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private readonly opts: CoordinatorOptions;
  private readonly probe: Probe;
  private readonly startTime = processStartTime(process.pid);
  private settled = new Set<Promise<unknown>>();

  constructor(opts: CoordinatorOptions) {
    this.opts = opts;
    this.sessionId = opts.sessionId;
    this.config = { ...DEFAULT_TESTS_CONFIG, ...opts.config };
    this.probe = opts.probe ?? systemProbe;
  }

  private rules(cwd: string): LoadedRules {
    return (this.opts.rules ?? loadRules)(cwd);
  }

  submit(input: RequestInput): {
    requestId: string;
    superseded?: string;
    reused?: string;
  } {
    if (this.stopped) throw new Error("test coordinator is shut down");
    const cwd = resolvePath(input.cwd);
    const chain = resolveCommand(input.test, cwd, this.config.resolveDepth);
    const tree = currentTree(cwd);
    const request: TestRequest = {
      ...input,
      cwd,
      requestId: input.requestId ?? newRequestId(),
      sessionId: this.sessionId,
      submittedAt: Date.now(),
      state: "classifying",
      key: chainKey(chain) || input.test,
      repo: repoKey(cwd),
      scriptsHash: scriptsHash(chain),
      subdir: tree?.subdir,
      groups: [],
      exclusive: false,
      events: [],
    };
    this.activity({
      kind: "request",
      requestId: request.requestId,
      requester: request.requester,
      test: request.test,
      cwd,
    });
    this.event(request, "classifying");

    const pass = tree?.clean ? this.reusablePass(request, tree.head) : null;
    if (pass) {
      this.finish(request, this.reusedResult(request, pass), "done");
      return { requestId: request.requestId, reused: pass.from };
    }

    let superseded: string | undefined;
    const dup = this.requests.findIndex(
      (r) =>
        (r.state === "classifying" || r.state === "waiting") &&
        r.requester === request.requester &&
        r.cwd === request.cwd &&
        r.key === request.key,
    );
    if (dup >= 0) {
      const old = this.requests[dup];
      superseded = old.requestId;
      this.requests[dup] = request;
      release(old.requestId);
      this.finish(
        old,
        {
          requestId: old.requestId,
          status: "superseded",
          durationMs: 0,
          groups: old.groups,
          exclusive: old.exclusive,
          logTail: "",
          resultDir: join(resultsRoot(), old.requestId),
          treeChanged: [],
          detail: `superseded by ${request.requestId}`,
        },
        "superseded",
      );
    } else {
      this.requests.push(request);
    }
    this.track(this.classify(request, chain));
    this.persist();
    return { requestId: request.requestId, superseded };
  }

  /** A recent clean PASS of this command at `head`, unless forced or disabled. */
  private reusablePass(
    r: TestRequest,
    head: string,
  ): { entry: HistoryEntry; from: string } | null {
    if (r.force || this.config.reusePassMs <= 0) return null;
    if (r.repo === null || r.subdir === undefined) return null;
    const entry = findReusablePass({
      repo: r.repo,
      key: r.key,
      subdir: r.subdir,
      head,
      scriptsHash: r.scriptsHash,
      setup: r.setup,
      since: Date.now() - this.config.reusePassMs,
    });
    if (!entry) return null;
    // A contention rerun is recorded as `<id>:rerun`; report the request.
    return { entry, from: entry.requestId.replace(/:rerun$/, "") };
  }

  private reusedResult(
    r: TestRequest,
    pass: { entry: HistoryEntry; from: string },
  ): TestResult {
    const runDir = join(
      resultsRoot(),
      pass.from,
      pass.entry.requestId.endsWith(":rerun") ? "rerun" : "",
    );
    const logPath = runLogPaths(runDir).output;
    return {
      requestId: r.requestId,
      status: "passed",
      durationMs: 0,
      groups: pass.entry.groups,
      exclusive: false,
      logTail: "",
      logPath: existsSync(logPath) ? logPath : undefined,
      resultDir: join(resultsRoot(), r.requestId),
      treeChanged: [],
      detail: `reused ${pass.from} (same HEAD, clean tree)`,
      head: pass.entry.head,
      clean: true,
      reusedFrom: pass.from,
    };
  }

  private track(p: Promise<unknown>): void {
    const tracked = p
      .catch(() => {})
      .finally(() => this.settled.delete(tracked));
    this.settled.add(tracked);
  }

  /** Resolve once every classification and run started so far has settled. Tests use this. */
  async idle(): Promise<void> {
    while (this.settled.size) await Promise.all(this.settled);
  }

  private event(
    r: TestRequest,
    state: TestRequest["events"][number]["state"],
    note?: string,
  ): void {
    r.events.push({ at: Date.now(), state, note });
    this.activity({ kind: "state", requestId: r.requestId, state, note });
  }

  private activity(event: FeedInput): void {
    try {
      this.opts.onActivity?.(event);
    } catch {
      // The tester window is a view; it never affects a run.
    }
  }

  /** Record why a request waits; report it only when the reason changes. */
  private setWait(
    r: TestRequest,
    reason: string,
    kind: NonNullable<TestRequest["waitKind"]>,
  ): void {
    if (r.waitReason !== reason)
      this.activity({ kind: "wait", requestId: r.requestId, reason });
    r.waitReason = reason;
    r.waitKind = kind;
  }

  private async classify(
    request: TestRequest,
    chain: ResolvedChain,
  ): Promise<void> {
    const { rules } = this.rules(request.cwd);
    const c = classifyChain(chain, rules);
    let groups: string[] | "unknown" = [];
    let by: ClassifiedBy = "rule";
    let note = c.matches.map((m) => `${m.group}: ${m.pattern}`).join("; ");
    if (c.kind === "conflict") groups = c.groups;
    else if (c.kind === "safe") note = "all segments safe";
    else {
      const cached = readVerdict(request.repo, request.key);
      if (cached && cached.scriptsHash === request.scriptsHash) {
        groups = cached.groups;
        by = "cache";
        note = cached.reason;
      } else if (this.opts.consult) {
        try {
          const verdict = await withTimeout(
            this.opts.consult({ request, chain, classification: c }),
            this.config.consultTimeoutSeconds * 1000,
          );
          groups = verdict.groups;
          by = "consult";
          note = verdict.reason;
          writeVerdict(request.repo, request.key, {
            groups: verdict.groups,
            scriptsHash: request.scriptsHash,
            at: Date.now(),
            reason: verdict.reason,
          });
        } catch (error) {
          groups = "unknown";
          by = "unknown";
          note = `consult failed: ${(error as Error).message}`;
        }
      } else {
        groups = "unknown";
        by = "unknown";
        note = "no rule matched and no consult available";
      }
    }
    if (request.state !== "classifying") return; // superseded or aborted meanwhile
    request.exclusive = groups === "unknown";
    request.groups = [
      ...(groups === "unknown" ? ["unknown"] : groups),
      `worktree:${worktreeOf(request.cwd)}`,
    ];
    request.classifiedBy = by;
    request.classifyNote = note;
    request.state = "waiting";
    this.event(request, "waiting", `${by}: ${note}`);
    this.persist();
    await this.pump();
  }

  private async pump(): Promise<void> {
    if (this.stopped) return;
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        await this.pumpOnce();
      } while (this.pumpAgain && !this.stopped);
    } finally {
      this.pumping = false;
    }
    this.armTimer();
    this.opts.onChange?.();
  }

  private async pumpOnce(): Promise<void> {
    const waiting = this.requests.filter((r) => r.state === "waiting");
    // One machine-wide read per pass; each run started below adds one holder.
    let machineRunning = waiting.length ? listLocks().holders.length : 0;
    for (const [i, r] of waiting.entries()) {
      if (r.state !== "waiting") continue;
      const ahead = waiting
        .slice(0, i)
        .find((e) => e.state === "waiting" && conflicts(e, r));
      if (ahead) {
        this.setWait(r, `behind ${ahead.requestId} (FIFO)`, "fifo");
        continue;
      }
      if (machineRunning > 0) {
        const gate = gateAllows(
          machineRunning,
          await this.probe(),
          this.config,
        );
        if (!gate.ok) {
          for (const w of waiting.slice(i)) {
            if (w.state === "waiting") this.setWait(w, gate.reason, "gate");
          }
          return;
        }
      }
      if (this.stopped || r.state !== "waiting") return;
      const acquired = tryAcquire({
        requestId: r.requestId,
        sessionId: this.sessionId,
        repo: r.repo,
        cwd: r.cwd,
        command: r.test,
        mode: r.exclusive ? "exclusive" : "shared",
        groups: r.groups,
      });
      if (!acquired.ok) {
        this.setWait(
          r,
          `${acquired.reason} (${acquired.blockedBy.map((b) => b.requestId).join(", ")})`,
          "lock",
        );
        continue;
      }
      machineRunning++;
      r.waitReason = undefined;
      r.waitKind = undefined;
      this.track(this.run(r));
    }
  }

  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped) return;
    const waiting = this.requests.filter((r) => r.state === "waiting");
    if (!waiting.length) return;
    const ms = waiting.some((r) => r.waitKind === "lock")
      ? LOCK_POLL_MS
      : this.config.gateRecheckSeconds * 1000;
    this.timer = setTimeout(() => void this.pump(), ms);
    this.timer.unref?.();
  }

  private async run(r: TestRequest): Promise<void> {
    const rerun = Boolean(r.contention);
    r.state = "running";
    this.event(r, rerun ? "rerun" : "running");
    this.persist();
    this.opts.onChange?.();
    const base = join(resultsRoot(), r.requestId);
    const dir = rerun ? join(base, "rerun") : base;
    writeJsonAtomic(join(base, "request.json"), { ...r, events: undefined });
    const timeoutMinutes =
      r.timeoutMinutes ?? this.config.defaultTimeoutMinutes;
    const handle = startRun({
      command: r.test,
      cwd: r.cwd,
      dir,
      timeoutMs: Math.max(1, timeoutMinutes * 60_000),
      setup: r.setup,
      readyUrl: r.readyUrl,
      onGroup: (pgid) => recordProcessGroup(r.requestId, pgid),
    });
    this.running.set(r.requestId, handle);
    this.activity({
      kind: "exec_start",
      requestId: r.requestId,
      command: r.test,
      cwd: r.cwd,
      logPath: runLogPaths(dir).output,
      setup: r.setup
        ? { command: r.setup, logPath: runLogPaths(dir).setup }
        : undefined,
      groups: r.groups,
      exclusive: r.exclusive,
      rerun,
    });
    let outcome: RunOutcome;
    try {
      outcome = await handle.done;
    } finally {
      this.running.delete(r.requestId);
      release(r.requestId);
    }
    this.activity({
      kind: "exec_end",
      requestId: r.requestId,
      status: outcome.status,
      durationMs: outcome.endedAt - outcome.startedAt,
      logPath: outcome.logPath,
      detail: outcome.detail,
    });
    recordRun({
      requestId: rerun ? `${r.requestId}:rerun` : r.requestId,
      sessionId: this.sessionId,
      repo: r.repo,
      cwd: r.cwd,
      command: r.test,
      key: r.key,
      groups: r.groups,
      classifiedBy: r.classifiedBy ?? "unknown",
      status: outcome.status,
      startedAt: outcome.startedAt,
      endedAt: outcome.endedAt,
      head: outcome.tree?.head,
      clean: outcome.tree?.clean,
      subdir: r.subdir,
      scriptsHash: r.scriptsHash,
      setup: r.setup,
    });
    if (this.stopped || outcome.status === "aborted") {
      this.finish(r, this.toResult(r, outcome), "aborted");
      return;
    }

    if (!rerun && outcome.status === "failed") {
      const evidence = this.contentionEvidence(r, outcome);
      if (evidence) {
        r.contention = evidence;
        r.exclusive = true; // rerun alone
        r.state = "waiting";
        this.event(
          r,
          "waiting",
          `contention /${evidence.signature}/; rerunning alone`,
        );
        this.persist();
        await this.pump();
        return;
      }
    }

    const result = this.toResult(r, outcome);
    if (rerun && r.contention && outcome.status === "passed") {
      this.opts.onContention?.({
        request: r,
        signature: r.contention.signature,
        overlapped: this.overlapping(r.requestId, r.contention.firstWindow),
        firstLogPath: r.contention.firstLogPath,
        rerunLogPath: outcome.logPath,
        window: r.contention.firstWindow,
      });
    }
    this.finish(r, result, "done");
    await this.pump(); // a slot and its locks just freed up
  }

  private overlapping(
    requestId: string,
    window: { startedAt: number; endedAt: number },
  ): ContentionEvidence["overlapped"] {
    const fromHistory = readHistory().filter(
      (h) =>
        !h.requestId.startsWith(requestId) &&
        h.startedAt < window.endedAt &&
        h.endedAt > window.startedAt,
    );
    const live = listLocks()
      .holders.filter((h) => h.requestId !== requestId && h.at < window.endedAt)
      .map((h) => ({
        requestId: h.requestId,
        command: h.command,
        cwd: h.cwd,
        groups: h.groups,
        startedAt: h.at,
        endedAt: Date.now(),
      }));
    const seen = new Set<string>();
    return [...fromHistory, ...live]
      .filter((h) =>
        seen.has(h.requestId) ? false : (seen.add(h.requestId), true),
      )
      .map(({ requestId: id, command, cwd, groups, startedAt, endedAt }) => ({
        requestId: id,
        command,
        cwd,
        groups,
        startedAt,
        endedAt,
      }));
  }

  private contentionEvidence(
    r: TestRequest,
    outcome: RunOutcome,
  ): StoredContention | null {
    const { rules } = this.rules(r.cwd);
    const log = readLogText(outcome.logPath);
    const sig = rules.contention.find((c) => c.regex.test(log));
    if (!sig) return null;
    const window = { startedAt: outcome.startedAt, endedAt: outcome.endedAt };
    const overlapped = this.overlapping(r.requestId, window);
    if (!overlapped.length) return null;
    return {
      signature: sig.pattern,
      overlapped: overlapped.map((o) => o.requestId),
      firstStatus: outcome.status,
      firstLogPath: outcome.logPath,
      firstWindow: window,
    };
  }

  private toResult(r: TestRequest, outcome: RunOutcome): TestResult {
    const contention = r.contention
      ? {
          signature: r.contention.signature,
          overlapped: r.contention.overlapped,
          firstStatus: r.contention.firstStatus,
          firstLogPath: r.contention.firstLogPath,
        }
      : undefined;
    return {
      requestId: r.requestId,
      status: outcome.status,
      durationMs: outcome.endedAt - outcome.startedAt,
      groups: r.groups,
      exclusive: r.exclusive && !r.contention,
      logTail: outcome.logTail,
      logPath: outcome.logPath,
      resultDir: join(resultsRoot(), r.requestId),
      treeChanged: outcome.treeChanged,
      startedAt: outcome.startedAt,
      endedAt: outcome.endedAt,
      detail: outcome.detail,
      contention,
      head: outcome.tree?.head,
      clean: outcome.tree?.clean,
    };
  }

  private finish(
    r: TestRequest,
    result: TestResult,
    state: "done" | "superseded" | "aborted",
  ): void {
    r.state = state;
    r.result = result;
    this.event(r, state, result.status);
    this.requests = this.requests.filter((x) => x !== r);
    this.finished.unshift(r);
    this.finished = this.finished.slice(0, RECENT_KEEP);
    try {
      writeJsonAtomic(join(result.resultDir, "result.json"), result);
    } catch {
      // results dir unwritable; the message still carries the result
    }
    this.persist();
    // Always deliver: a child waiting on an aborted run would park forever.
    // The host drops in-process delivery once it is stopping.
    this.opts.deliver(r, formatResult(r, result));
    this.opts.onChange?.();
  }

  snapshot(): { active: TestRequest[]; recent: TestRequest[] } {
    return { active: [...this.requests], recent: [...this.finished] };
  }

  private persist(ended = false): void {
    try {
      writeJsonAtomic(queuePath(this.sessionId), {
        sessionId: this.sessionId,
        pid: process.pid,
        startTime: this.startTime,
        updatedAt: Date.now(),
        ended,
        requests: [...this.requests, ...this.finished],
      });
    } catch {
      // state dir unwritable; the in-memory queue still works
    }
  }

  /** Kill running runs, mark queued ones aborted, release every lock. */
  async shutdown(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const runs = [...this.running.entries()];
    for (const [, handle] of runs) handle.abort();
    // finish() replaces this.requests with a filtered copy, so this loop is safe.
    for (const r of this.requests) {
      if (r.state === "running") continue;
      release(r.requestId);
      this.finish(
        r,
        {
          requestId: r.requestId,
          status: "aborted",
          durationMs: 0,
          groups: r.groups,
          exclusive: r.exclusive,
          logTail: "",
          resultDir: join(resultsRoot(), r.requestId),
          treeChanged: [],
          detail: "session ended before the run started",
        },
        "aborted",
      );
    }
    await Promise.race([
      Promise.all(runs.map(([, h]) => h.done.catch(() => undefined))),
      new Promise((r) => setTimeout(r, 8_000)),
    ]);
    // A run that ended released its lock in run(); one that is still going
    // keeps it until its process groups are gone (this process may live on).
    for (const [id] of runs) abandon(id);
    this.persist(true);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${Math.round(ms / 1000)} s`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export type { TestRules };
