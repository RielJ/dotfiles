/**
 * Child-side test coordination, installed by subagent-done.ts in every
 * subagent:
 *   - request_test: write a request to the top-level inbox, return at once
 *   - result poller: deliver results as follow-up messages (wakes a parked child)
 *   - bash block: a command whose resolved chain hits a conflict group is
 *     refused with a ready request_test call (only when a coordinator is reachable)
 *   - advice + timing: direct test runs are timed; long ones get a hint
 */
import { execFileSync } from "node:child_process";
import { resolve as resolvePath } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";

import { repoKey } from "../../memory/store.ts";
import {
  classifyChain,
  isLongRunning,
  isTestChain,
  testKey,
} from "./classify.ts";
import { newRequestId } from "./coordinator.ts";
import { selfHop } from "./host.ts";
import { isStale } from "./locks.ts";
import {
  CHAIN_ENV,
  childResultInbox,
  INBOX_ENV,
  parseChain,
  takeResults,
  writeRequest,
} from "./protocol.ts";
import { type ResolvedChain, resolveCommand } from "./resolve.ts";
import { loadRules, type TestRules } from "./rules.ts";
import { lookupDuration, recordRun } from "./store.ts";

const RESULT_POLL_MS = 1_000;

export const WAITING_RULE =
  "While a requested test is pending, do not edit app source it exercises. You may write tests for other features, update docs, read code, or plan. The result arrives as a follow-up message; if you have nothing else to do, end your turn and wait.";

export function describeRules(rules: TestRules): string {
  const groups = Object.entries(rules.groups)
    .map(
      ([name, g]) =>
        `${name} (${[...g.commands, ...g.configFiles].join(", ")})`,
    )
    .join("; ");
  return `Conflict groups: ${groups || "none"}. Long-running: over ${rules.longRunning.seconds} s, or scripts named /${rules.longRunning.nameHeuristic.source}/ before a duration is recorded.`;
}

/**
 * An optional string argument as the model sent it, or undefined when it means "none".
 * Models fill optional fields with `null`, `""` or the text "null"; run as a setup
 * command, "null" exits 127 and fails the whole request.
 */
export function optionalArg(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (
    text === "" ||
    text === "null" ||
    text === "undefined" ||
    text === "none"
  ) {
    return undefined;
  }
  return text;
}

/**
 * The directory a queued test runs in. Models send `cwd: null` or the text "null" for
 * "not set"; both mean the caller's directory, not a folder named `null`.
 */
export function requestCwd(callerCwd: string, value: unknown): string {
  return resolvePath(callerCwd, optionalArg(value) ?? ".");
}

export function requestCall(command: string, cwd: string): string {
  return `request_test(${JSON.stringify({ test: command, cwd })})`;
}

/** Decide what to do with a bash command in a child. Pure apart from rule loading. */
export function bashVerdict(
  command: string,
  cwd: string,
  opts: { depth: number; coordinatorReachable: boolean; rules?: TestRules },
): { block: boolean; reason?: string; chain: ResolvedChain; groups: string[] } {
  const rules = opts.rules ?? loadRules(cwd).rules;
  const chain = resolveCommand(command, cwd);
  const c = classifyChain(chain, rules);
  // Depth 0 is the human's own session: never blocked (A6).
  if (c.kind !== "conflict" || !opts.coordinatorReachable || opts.depth <= 0) {
    return { block: false, chain, groups: c.groups };
  }
  const why = c.matches
    .map((m) => `"${m.segment}" is in group ${m.group}`)
    .join("; ");
  return {
    block: true,
    chain,
    groups: c.groups,
    reason: `Blocked: this test can conflict with other runs (${why}). Route it through the test coordinator instead:\n${requestCall(command, cwd)}\n${WAITING_RULE}`,
  };
}

function branchOf(cwd: string): string | undefined {
  try {
    return (
      execFileSync("git", ["-C", cwd, "branch", "--show-current"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

type Timed = {
  start: number;
  chain: ResolvedChain;
  cwd: string;
  command: string;
  groups: string[];
};

export function installTestClient(pi: ExtensionAPI): {
  pendingCount: () => number;
} {
  const inbox = process.env[INBOX_ENV];
  const session = process.env.PI_SUBAGENT_SESSION;
  const resultInbox = session ? childResultInbox(session) : undefined;
  const depth = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10) || 0;
  const pending = new Set<string>();
  const timed = new Map<string, Timed>();
  const initialRules = loadRules(process.cwd()).rules;
  // The top-level session that runs the coordinator: the hop delivered in-process.
  const owner = parseChain(process.env[CHAIN_ENV]).find(
    (h) => h.inbox === null,
  );
  const ownerGone = () => (owner ? isStale(owner) : false);

  pi.registerTool({
    name: "request_test",
    label: "request_test",
    description:
      "Queue a test run with the test coordinator and return at once with a request ID. Use it for tests that can conflict with other runs (browser tests and other conflict groups) and for long-running suites. " +
      "The coordinator serializes conflicting runs across all agents and sessions, runs as many others in parallel as the machine allows, and sends the result back as a follow-up message. " +
      `${describeRules(initialRules)} Fast unit tests and type checks: run them directly.`,
    promptSnippet:
      "Queue a conflicting (e.g. browser) or long-running test with the coordinator; the result arrives later as a follow-up message.",
    promptGuidelines: [
      "Use request_test for browser/e2e tests and any command in a conflict group; running those directly is blocked.",
      "Run fast unit tests and type checks directly; do not route them.",
      WAITING_RULE,
      "If the result says the tree changed during the run, rerun before trusting it.",
      "Sending the same test again while it is still queued replaces the queued request.",
      "A PASS of the same command at the same commit on a clean tree within the last 30 minutes is returned at once without rerunning. Set force: true to run anyway.",
    ],
    parameters: Type.Object({
      test: Type.String({
        description:
          "The exact shell command to run, e.g. `pnpm test:e2e -- login.spec.ts`.",
      }),
      cwd: Type.Optional(
        Type.String({
          description:
            "Directory to run in. Defaults to your working directory.",
        }),
      ),
      setup: Type.Optional(
        Type.String({
          description:
            "Command to start first and stop after, e.g. `pnpm dev`. Leave the field out (not null) when the test starts its own server.",
        }),
      ),
      readyUrl: Type.Optional(
        Type.String({
          description:
            "URL that answers once setup is ready, e.g. http://localhost:3000. Waited on for up to 60 s.",
        }),
      ),
      timeoutMinutes: Type.Optional(
        Type.Number({
          description: "Kill the run after this many minutes. Default 20.",
        }),
      ),
      force: Type.Optional(
        Type.Boolean({
          description:
            "Run even if the same command recently passed at this commit on a clean tree. Default false: that PASS is reused.",
        }),
      ),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (!inbox || !resultInbox) {
        throw new Error(
          "No test coordinator is reachable from this session (PI_TEST_INBOX is not set). Run the test directly, or ask the orchestrator.",
        );
      }
      if (ownerGone()) {
        throw new Error(
          "The test coordinator's session has ended, so nothing would run this request. Run the test directly, or ask the orchestrator.",
        );
      }
      const cwd = requestCwd(ctx.cwd, params.cwd);
      const requestId = newRequestId();
      writeRequest(inbox, {
        requestId,
        requester: process.env.PI_SUBAGENT_NAME ?? "subagent",
        cwd,
        test: params.test,
        setup: optionalArg(params.setup),
        readyUrl: optionalArg(params.readyUrl),
        timeoutMinutes: params.timeoutMinutes,
        force: params.force,
        branch: branchOf(cwd),
        chain: [
          selfHop(process.env.PI_SUBAGENT_NAME ?? "subagent", resultInbox),
          ...parseChain(process.env[CHAIN_ENV]),
        ],
        submittedAt: Date.now(),
      });
      pending.add(requestId);
      return {
        content: [
          { type: "text", text: `Queued test ${requestId}. ${WAITING_RULE}` },
        ],
        details: { requestId, test: params.test, cwd },
      };
    },
  });

  if (resultInbox) {
    const timer = setInterval(() => {
      for (const result of takeResults(resultInbox)) {
        pending.delete(result.requestId);
        pi.sendMessage(
          {
            customType: "test_result",
            content: result.text,
            display: true,
            details: {
              requestId: result.requestId,
              forwardedFrom: result.forwardedFrom,
            },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      }
      // A dead owner never answers; without this the session parks forever.
      if (pending.size && ownerGone()) {
        for (const requestId of pending) {
          pi.sendMessage(
            {
              customType: "test_result",
              content: `Test ${requestId} was not run: the test coordinator's session ended before it finished. Rerun it directly, or ask the orchestrator.`,
              display: true,
              details: { requestId, coordinatorGone: true },
            },
            { triggerTurn: true, deliverAs: "followUp" },
          );
        }
        pending.clear();
      }
    }, RESULT_POLL_MS);
    timer.unref?.();
    pi.on("session_shutdown", () => clearInterval(timer));
  }

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash") return undefined;
    const command = (event.input as { command?: unknown }).command;
    if (typeof command !== "string") return undefined;
    let verdict: ReturnType<typeof bashVerdict>;
    try {
      verdict = bashVerdict(command, ctx.cwd, {
        depth,
        coordinatorReachable: Boolean(inbox && resultInbox),
      });
    } catch {
      return undefined; // never let a resolver bug block unrelated commands
    }
    if (verdict.block) return { block: true, reason: verdict.reason };
    const rules = loadRules(ctx.cwd).rules;
    if (isTestChain(verdict.chain, rules)) {
      timed.set(event.toolCallId, {
        start: Date.now(),
        chain: verdict.chain,
        cwd: ctx.cwd,
        command,
        groups: verdict.groups,
      });
    }
    return undefined;
  });

  pi.on("tool_result", (event) => {
    const t = timed.get(event.toolCallId);
    if (!t) return undefined;
    timed.delete(event.toolCallId);
    const endedAt = Date.now();
    const key = testKey(t.chain, loadRules(t.cwd).rules) || t.command;
    let repo: string | null = null;
    let previous: number | undefined;
    try {
      repo = repoKey(t.cwd);
      previous = lookupDuration(repo, key);
      recordRun({
        requestId: `direct-${event.toolCallId}`,
        sessionId: process.env.PI_SUBAGENT_ID ?? "direct",
        repo,
        cwd: t.cwd,
        command: t.command,
        key,
        groups: t.groups,
        classifiedBy: "direct",
        status: event.isError ? "failed" : "passed",
        startedAt: t.start,
        endedAt,
      });
    } catch {
      return undefined; // timing is best effort
    }
    const rules = loadRules(t.cwd).rules;
    const took = endedAt - t.start;
    const long = isLongRunning(t.chain, rules, Math.max(took, previous ?? 0));
    if (!long || !inbox) return undefined;
    const advice = `\n\n[test coordinator] This test took ${Math.round(took / 1000)} s. Next time queue it with ${requestCall(t.command, t.cwd)} and keep working on other files while it runs.`;
    return {
      content: [...event.content, { type: "text" as const, text: advice }],
    };
  });

  return { pendingCount: () => pending.size };
}
