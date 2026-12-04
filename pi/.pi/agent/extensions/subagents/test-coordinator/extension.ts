/**
 * Test coordination inside the subagents extension (index.ts calls this once).
 *
 * Depth 0: owns a TestHost (inbox poller + coordinator), delivers results for
 * closed requesters to the orchestrator, and registers /tests and the
 * rule-decision tools. Any depth: provides the env for spawned children.
 */
import { randomBytes } from "node:crypto";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createConsult } from "./consult.ts";
import type { TestsConfig } from "./coordinator.ts";
import type { TestRequest } from "./coordinator.ts";
import { createDrafter } from "./drafter.ts";
import { feedsRoot, pruneFeeds, TesterFeed } from "./feed.ts";
import { loadTestsConfig, TestHost, testEnvForChild } from "./host.ts";
import { listLocks } from "./locks.ts";
import { runOneShot } from "./oneshot.ts";
import { listDrafts, readRuleLog, undoRuleChange } from "./rule-changes.ts";
import { registerRuleTools } from "./rule-tools.ts";
import { loadRules, resultsRoot, stateRoot } from "./rules.ts";
import { listQueues, pruneResults } from "./store.ts";
import { topLevelBashVerdict } from "./top-level.ts";
import {
  renderRulesReport,
  renderTestsReport,
  testWidgetRows,
  type WidgetRow,
} from "./view.ts";

// Contract with the subagents widget (index.ts "External rows").
type ExternalRowsHost = {
  sources: Map<string, () => WidgetRow[]>;
  refresh?: () => void;
};
const EXTERNAL_ROWS_KEY = Symbol.for("pi-subagents/external-rows");
const SESSION_ID_KEY = Symbol.for("pi-subagents/test-session-id");
function externalRows(): ExternalRowsHost {
  const g = globalThis as Record<symbol, ExternalRowsHost | undefined>;
  g[EXTERNAL_ROWS_KEY] ??= { sources: new Map() };
  return g[EXTERNAL_ROWS_KEY];
}

/** Lock files are global; reading them every widget tick (1 s) is cheap but not free. */
const LOCKS_CACHE_MS = 2_000;

export type TestCoordination = {
  host: () => TestHost | null;
  envForChild: () => Record<string, string>;
  config: TestsConfig;
};

export type InstallOptions = {
  configPaths: string[];
  /** test-conflicts skill, the consult's system prompt. */
  skillPath?: string;
  depth: number;
  onChange?: () => void;
};

export function installTestCoordination(
  pi: ExtensionAPI,
  opts: InstallOptions,
): TestCoordination {
  const config = loadTestsConfig(opts.configPaths);
  let host: TestHost | null = null;
  const topLevel = opts.depth === 0;
  // One ID per process, kept across /reload: children keep the inbox path
  // they were spawned with, so a new ID would strand their requests.
  const g = globalThis as Record<symbol, string | undefined>;
  g[SESSION_ID_KEY] ??=
    `${process.pid}-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
  const sessionId = g[SESSION_ID_KEY];
  // Between session_shutdown and the next session_start no host may start:
  // nothing would ever shut it down.
  let sessionLive = false;
  const onChange = () => {
    opts.onChange?.();
    externalRows().refresh?.();
  };

  const deliverInProcess = (text: string, details: Record<string, unknown>) => {
    pi.sendMessage(
      { customType: "test_result", content: text, display: true, details },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  };

  const ensureHost = (): TestHost | null => {
    if (!topLevel || !sessionLive) return null;
    if (!host) {
      // `_tester-<pid>` window in _pi-agents: queue state, test output, LLM calls.
      pruneFeeds(feedsRoot(stateRoot()));
      pruneResults(resultsRoot());
      const feed = new TesterFeed({
        stateRoot: stateRoot(),
        cwd: process.cwd(),
      });
      const run = feed.watch(runOneShot);
      host = new TestHost({
        sessionId,
        config,
        deliverInProcess,
        onActivity: (event) => feed.emit(event),
        consult: createConsult({
          run,
          rulesFor: (cwd) => loadRules(cwd).rules,
          skillPath: opts.skillPath,
          timeoutMs: config.consultTimeoutSeconds * 1000,
        }),
        onContention: createDrafter({
          run,
          skillPath: opts.skillPath,
          timeoutMs: config.consultTimeoutSeconds * 1000,
          notify: (text, details) =>
            pi.sendMessage(
              {
                customType: "test_rule_draft",
                content: text,
                display: true,
                details,
              },
              { triggerTurn: true, deliverAs: "followUp" },
            ),
        }),
        onChange,
      });
      host.start();
    }
    return host;
  };

  if (topLevel) {
    registerRuleTools(pi);

    pi.on("tool_call", (event, ctx) => {
      if (event.toolName !== "bash") return undefined;
      const input = event.input as { command?: unknown; timeout?: unknown };
      if (typeof input.command !== "string") return undefined;
      const verdict = topLevelBashVerdict(input.command, ctx.cwd, {
        depth: opts.depth,
        timeoutSeconds:
          typeof input.timeout === "number" ? input.timeout : undefined,
        callerRef: sessionId,
      });
      if (verdict.action === "block") {
        return { block: true, reason: verdict.reason };
      }
      if (verdict.action === "wrap") input.command = verdict.command;
      return undefined;
    });

    let locksCache: {
      at: number;
      holders: ReturnType<typeof listLocks>["holders"];
    } = { at: 0, holders: [] };
    const widgetRows = (): WidgetRow[] => {
      const active = host?.coordinator?.snapshot().active ?? [];
      const now = Date.now();
      if (now - locksCache.at > LOCKS_CACHE_MS) {
        try {
          locksCache = { at: now, holders: listLocks().holders };
        } catch {
          locksCache = { at: now, holders: [] };
        }
      }
      // Other sessions' locks only matter while this session has tests too.
      if (!active.length) return [];
      return testWidgetRows({ active, holders: locksCache.holders, sessionId });
    };

    pi.registerCommand("tests", {
      description:
        "Test coordinator: queue, locks, recent results. `/tests rules` lists rule changes; `/tests rules undo <id>` reverts one.",
      getArgumentCompletions: (prefix) =>
        ["rules", "rules undo"]
          .filter((s) => s.startsWith(prefix.trim()))
          .map((s) => ({ value: s, label: s })),
      handler: async (args, ctx) => {
        const parts = args.trim().split(/\s+/).filter(Boolean);
        try {
          if (parts[0] === "rules" && parts[1] === "undo") {
            if (!parts[2]) {
              ctx.ui.notify("Usage: /tests rules undo <id>", "warning");
              return;
            }
            ctx.ui.notify(undoRuleChange(parts[2]), "info");
            return;
          }
          if (parts[0] === "rules") {
            ctx.ui.notify(
              renderRulesReport({
                log: readRuleLog(),
                drafts: listDrafts(),
                now: Date.now(),
              }),
              "info",
            );
            return;
          }
          const snap = host?.coordinator?.snapshot() ?? {
            active: [],
            recent: [],
          };
          const { holders, waiters } = listLocks();
          ctx.ui.notify(
            renderTestsReport({
              sessionId,
              active: snap.active,
              recent: snap.recent,
              queues: listQueues<TestRequest>(),
              holders,
              waiters,
              pendingDrafts: listDrafts().filter((d) => d.status === "pending"),
              ruleErrors: loadRules(ctx.cwd).errors,
              now: Date.now(),
            }),
            "info",
          );
        } catch (error) {
          ctx.ui.notify(`/tests: ${(error as Error).message}`, "error");
        }
      },
    });

    pi.on("session_start", () => {
      sessionLive = true;
      externalRows().sources.set("tests", widgetRows);
      ensureHost();
    });
    pi.on("session_shutdown", async () => {
      sessionLive = false;
      const h = host;
      host = null;
      externalRows().sources.delete("tests");
      await h?.shutdown();
    });
  }

  return {
    host: () => host,
    envForChild: () => testEnvForChild(ensureHost()),
    config,
  };
}
