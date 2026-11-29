/**
 * Glue between the subagents extension and the test coordinator.
 *
 * Top-level session (depth 0): owns the inbox poller and, from the first
 * request on, the coordinator. Every depth: computes the env a spawned child
 * needs so its requests reach the top and its results come back.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  type ConsultFn,
  type ContentionEvidence,
  type CoordinatorOptions,
  DEFAULT_TESTS_CONFIG,
  TestCoordinator,
  type TestRequest,
  type TestsConfig,
} from "./coordinator.ts";
import { isStale, processStartTime } from "./locks.ts";
import {
  CHAIN_ENV,
  childResultInbox,
  deliveryHop,
  INBOX_ENV,
  parseChain,
  type ReplyHop,
  takeRequests,
  writeResult,
} from "./protocol.ts";
import { stateRoot } from "./rules.ts";

const INBOX_POLL_MS = 1_000;
/** Keys where 0 is meaningful (turns the feature off). */
const ZERO_ALLOWED: ReadonlySet<keyof TestsConfig> = new Set(["reusePassMs"]);

export function parseTestsConfig(raw: unknown): TestsConfig {
  const config = { ...DEFAULT_TESTS_CONFIG };
  if (typeof raw !== "object" || raw === null) return config;
  const tests = (raw as { tests?: unknown }).tests;
  if (typeof tests !== "object" || tests === null) return config;
  for (const key of Object.keys(config) as Array<keyof TestsConfig>) {
    const value = (tests as Record<string, unknown>)[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (value > 0 || (value === 0 && ZERO_ALLOWED.has(key)))
      config[key] = value;
  }
  return config;
}

export function loadTestsConfig(paths: string[]): TestsConfig {
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      return parseTestsConfig(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      return { ...DEFAULT_TESTS_CONFIG };
    }
  }
  return { ...DEFAULT_TESTS_CONFIG };
}

/** This process as a reply hop. */
export function selfHop(name: string, inbox: string | null): ReplyHop {
  return {
    name,
    inbox,
    pid: process.pid,
    startTime: processStartTime(process.pid),
  };
}

/**
 * Env for a child this process spawns. A subagent passes the top-level inbox
 * on and puts itself at the head of the chain; the top-level passes its own.
 */
export function testEnvForChild(host: TestHost | null): Record<string, string> {
  if (host) {
    return { [INBOX_ENV]: host.inbox, [CHAIN_ENV]: JSON.stringify([host.hop]) };
  }
  const inbox = process.env[INBOX_ENV];
  const session = process.env.PI_SUBAGENT_SESSION;
  if (!inbox || !session) return {};
  const me = selfHop(
    process.env.PI_SUBAGENT_NAME ?? "subagent",
    childResultInbox(session),
  );
  return {
    [INBOX_ENV]: inbox,
    [CHAIN_ENV]: JSON.stringify([me, ...parseChain(process.env[CHAIN_ENV])]),
  };
}

export type DeliverInProcess = (
  text: string,
  details: Record<string, unknown>,
) => void;

export type TestHostOptions = {
  sessionId: string;
  config: TestsConfig;
  deliverInProcess: DeliverInProcess;
  consult?: ConsultFn;
  onContention?: (evidence: ContentionEvidence) => void;
  onChange?: () => void;
  onActivity?: CoordinatorOptions["onActivity"];
  /** Test hooks passed straight to the coordinator. */
  probe?: CoordinatorOptions["probe"];
  rules?: CoordinatorOptions["rules"];
};

export class TestHost {
  readonly inbox: string;
  readonly hop: ReplyHop;
  private coordinatorInstance: TestCoordinator | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopping = false;
  private readonly chains = new Map<string, ReplyHop[]>();

  constructor(private readonly opts: TestHostOptions) {
    this.inbox = join(stateRoot(), "inbox", opts.sessionId);
    this.hop = selfHop("orchestrator", null);
  }

  get coordinator(): TestCoordinator | null {
    return this.coordinatorInstance;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), INBOX_POLL_MS);
    this.timer.unref?.();
  }

  /** Read pending requests once. Exposed for tests. */
  poll(): string[] {
    if (this.stopping) return [];
    const ids: string[] = [];
    for (const wire of takeRequests(this.inbox)) {
      const coordinator = this.ensureCoordinator();
      this.chains.set(wire.requestId, wire.chain);
      try {
        const { requestId } = coordinator.submit({
          requestId: wire.requestId,
          requester: wire.requester,
          replyTo: wire.requestId,
          cwd: wire.cwd,
          test: wire.test,
          setup: wire.setup,
          readyUrl: wire.readyUrl,
          timeoutMinutes: wire.timeoutMinutes,
          branch: wire.branch,
          force: wire.force === true,
        });
        ids.push(requestId);
      } catch (error) {
        this.route(
          wire.requestId,
          wire.chain,
          `Test request ${wire.requestId} was rejected: ${(error as Error).message}`,
        );
      }
    }
    return ids;
  }

  private ensureCoordinator(): TestCoordinator {
    if (!this.coordinatorInstance) {
      this.coordinatorInstance = new TestCoordinator({
        sessionId: this.opts.sessionId,
        config: this.opts.config,
        deliver: (request, text) => this.deliver(request, text),
        consult: this.opts.consult,
        onContention: this.opts.onContention,
        onChange: this.opts.onChange,
        onActivity: this.opts.onActivity,
        probe: this.opts.probe,
        rules: this.opts.rules,
      });
    }
    return this.coordinatorInstance;
  }

  private deliver(request: TestRequest, text: string): void {
    const chain = this.chains.get(request.replyTo) ?? [this.hop];
    this.chains.delete(request.replyTo);
    this.route(request.requestId, chain, text, request.requester);
  }

  private route(
    requestId: string,
    chain: ReplyHop[],
    text: string,
    requester?: string,
  ): void {
    const full = chain.some((h) => h.inbox === null)
      ? chain
      : [...chain, this.hop];
    const target = deliveryHop(full, (h) =>
      h.inbox === null ? true : !isStale(h),
    );
    if (!target) return;
    const note =
      target.index > 0
        ? `\n\n(Requester "${requester ?? full[0]?.name}" has closed; this result was delivered to you instead.)`
        : "";
    if (target.hop.inbox === null) {
      if (this.stopping) return;
      this.opts.deliverInProcess(text + note, { requestId, requester });
      return;
    }
    try {
      writeResult(target.hop.inbox, {
        requestId,
        text: text + note,
        forwardedFrom: target.index > 0 ? requester : undefined,
      });
    } catch {
      // the hop died between the liveness check and the write; try the next one
      this.route(requestId, full.slice(target.index + 1), text, requester);
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await this.coordinatorInstance?.shutdown();
  }
}
