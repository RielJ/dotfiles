/**
 * /idle: list pi instances on this machine and close the idle ones.
 *
 * Every pi with this extension keeps a heartbeat at
 * ~/.pi/agent/state/instances/<pid>.json. /idle joins those with `ps` and
 * estimates idle time from tty access time for pi processes without one.
 * Closing sends SIGTERM only; the shell and tmux pane stay.
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
  DEFAULT_THRESHOLD_MS,
  formatDuration,
  formatRow,
  formatTable,
  HEARTBEAT_VERSION,
  type Heartbeat,
  hasDraft,
  type Instance,
  ineligibleReason,
  isAutoSelected,
  parseDuration,
  resumeHint,
} from "./logic.ts";
import {
  closeInstances,
  listInstances,
  removeHeartbeat,
  resolveTmuxTarget,
  writeHeartbeat,
} from "./system.ts";

const DRAFT_DEBOUNCE_MS = 1500;

declare global {
  // biome-ignore lint/style/noVar: global augmentation requires var.
  var __piIdleExitHook: boolean | undefined;
}

function isSubagentProcess(): boolean {
  const depth = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
  return (
    Boolean(process.env.PI_SUBAGENT_ID) || (Number.isFinite(depth) && depth > 0)
  );
}

/** Last-resort cleanup for exits that skip session_shutdown. Installed once per process. */
function installExitHook(): void {
  // The flag lives on globalThis so /reload (which re-imports this module) does not add a second listener.
  if (globalThis.__piIdleExitHook === true) return;
  globalThis.__piIdleExitHook = true;
  process.once("exit", () => removeHeartbeat(process.pid));
}

export default function idleExtension(pi: ExtensionAPI): void {
  const tmuxPane = process.env.TMUX_PANE || undefined;
  let tmuxTarget: string | undefined;
  let tmuxResolved = false;
  let heartbeat: Heartbeat | undefined;
  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  let stopTerminalInput: (() => void) | undefined;

  function save(patch: Partial<Heartbeat>): void {
    if (!heartbeat) return;
    heartbeat = { ...heartbeat, ...patch, updatedAt: Date.now() };
    try {
      writeHeartbeat(heartbeat);
    } catch {
      // Heartbeat is best effort; never break the session over it.
    }
  }

  function start(ctx: ExtensionContext): void {
    if (!tmuxResolved) {
      tmuxTarget = resolveTmuxTarget(tmuxPane);
      tmuxResolved = true;
    }
    const now = Date.now();
    heartbeat = {
      version: HEARTBEAT_VERSION,
      pid: process.pid,
      cwd: ctx.cwd,
      sessionFile: ctx.sessionManager.getSessionFile(),
      sessionName: ctx.sessionManager.getSessionName(),
      tmuxPane,
      tmuxTarget,
      startedAt: Math.round(now - process.uptime() * 1000),
      // A session start (startup, /new, /resume, /reload) is user activity.
      lastInputAt: now,
      lastTurnEndAt: undefined,
      busy: false,
      isSubagent: isSubagentProcess(),
      hasDraft: false,
      updatedAt: now,
    };
    save({});
    installExitHook();

    stopTerminalInput?.();
    stopTerminalInput = undefined;
    if (ctx.mode === "tui") {
      // Keystrokes are frequent; check the editor once typing pauses.
      stopTerminalInput = ctx.ui.onTerminalInput(() => {
        if (draftTimer) clearTimeout(draftTimer);
        draftTimer = setTimeout(() => {
          draftTimer = undefined;
          const draft = ctx.ui.getEditorText().trim().length > 0;
          if (heartbeat && heartbeat.hasDraft !== draft)
            save({ hasDraft: draft });
        }, DRAFT_DEBOUNCE_MS);
        return undefined;
      });
    }
  }

  pi.on("session_start", (_event, ctx) => start(ctx));
  pi.on("session_info_changed", (event) => save({ sessionName: event.name }));
  pi.on("input", () => {
    save({ lastInputAt: Date.now(), hasDraft: false });
    return undefined;
  });
  pi.on("agent_start", () => save({ busy: true }));
  pi.on("turn_end", () => {
    save({ lastTurnEndAt: Date.now() });
    return undefined;
  });
  pi.on("agent_end", () => save({ busy: false, lastTurnEndAt: Date.now() }));
  pi.on("agent_settled", () => {
    if (heartbeat?.busy) save({ busy: false });
  });
  pi.on("session_shutdown", () => {
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = undefined;
    stopTerminalInput?.();
    stopTerminalInput = undefined;
    heartbeat = undefined;
    removeHeartbeat(process.pid);
  });

  pi.registerCommand("idle", {
    description:
      "List pi instances and close idle ones (/idle, /idle list, /idle close [8h])",
    getArgumentCompletions: (prefix) => {
      const items = [
        {
          value: "list",
          label: "list",
          description: "Print the instance table",
        },
        {
          value: "close",
          label: "close",
          description: "Close instances idle ≥ duration (default 8h)",
        },
      ];
      const filtered = items.filter((item) =>
        item.value.startsWith(prefix.trim()),
      );
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => runIdleCommand(args, ctx),
  });
}

async function runIdleCommand(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const [sub = "", durationArg] = args.trim().split(/\s+/).filter(Boolean);
  const selfPid = process.pid;

  if (sub === "list") {
    const { instances, cleaned } = listInstances();
    ctx.ui.notify(
      withCleaned(formatTable(instances, selfPid), cleaned),
      "info",
    );
    return;
  }

  if (sub === "close") {
    let thresholdMs = DEFAULT_THRESHOLD_MS;
    if (durationArg) {
      const parsed = parseDuration(durationArg);
      if (!parsed.ok) {
        ctx.ui.notify(parsed.error, "error");
        return;
      }
      thresholdMs = parsed.ms;
    }
    const { instances } = listInstances();
    const targets = instances.filter((instance) =>
      isAutoSelected(instance, selfPid, thresholdMs),
    );
    if (targets.length === 0) {
      ctx.ui.notify(
        `No eligible pi instances idle ≥ ${formatDuration(thresholdMs)}.`,
        "info",
      );
      return;
    }
    await confirmAndClose(targets, ctx);
    return;
  }

  if (sub !== "") {
    ctx.ui.notify(
      `Unknown /idle argument "${sub}". Use /idle, /idle list, or /idle close [duration].`,
      "error",
    );
    return;
  }

  const { instances, cleaned } = listInstances();
  if (!ctx.hasUI) {
    ctx.ui.notify(
      withCleaned(formatTable(instances, selfPid), cleaned),
      "info",
    );
    return;
  }
  const selected = await pickInstances(instances, ctx);
  if (selected && selected.length > 0) await confirmAndClose(selected, ctx);
}

function withCleaned(table: string, cleaned: number[]): string {
  return cleaned.length === 0
    ? table
    : `${table}\n\nRemoved stale heartbeats for dead pids: ${cleaned.join(", ")}`;
}

/**
 * pi offers no multi-select dialog, so this is a select loop: picking a row
 * toggles it, and the last options close or cancel.
 */
async function pickInstances(
  instances: Instance[],
  ctx: ExtensionCommandContext,
): Promise<Instance[] | undefined> {
  const selfPid = process.pid;
  const selected = new Set(
    instances
      .filter((instance) =>
        isAutoSelected(instance, selfPid, DEFAULT_THRESHOLD_MS),
      )
      .map((i) => i.pid),
  );
  const cancel = "✗ Cancel";
  for (;;) {
    const rows = instances.map((instance) => {
      return `${selectionMark(instance, selected)} ${formatRow(instance, selfPid)}`;
    });
    const closeOption = `✓ Close ${selected.size} selected`;
    const choice = await ctx.ui.select(
      `pi instances: pick rows to toggle (pre-selected: eligible and idle ≥ ${formatDuration(DEFAULT_THRESHOLD_MS)})`,
      [...rows, closeOption, cancel],
    );
    if (choice === undefined || choice === cancel) return undefined;
    if (choice === closeOption) {
      if (selected.size === 0) {
        ctx.ui.notify("Nothing selected.", "info");
        return undefined;
      }
      return instances.filter((instance) => selected.has(instance.pid));
    }
    const instance = instances[rows.indexOf(choice)];
    if (!instance) continue;
    const reason = ineligibleReason(instance, selfPid);
    if (reason) {
      ctx.ui.notify(
        `pid ${instance.pid} can't be closed here (${reason}).`,
        "warning",
      );
      continue;
    }
    if (selected.has(instance.pid)) selected.delete(instance.pid);
    else selected.add(instance.pid);
  }
}

function selectionMark(instance: Instance, selected: Set<number>): string {
  if (ineligibleReason(instance, process.pid)) return "[-]";
  return selected.has(instance.pid) ? "[x]" : "[ ]";
}

async function confirmAndClose(
  targets: Instance[],
  ctx: ExtensionCommandContext,
): Promise<void> {
  const selfPid = process.pid;
  const lines = targets.map((instance) => formatRow(instance, selfPid));
  const drafts = targets.filter(hasDraft);
  const warning =
    drafts.length > 0
      ? `\n\n⚠ Unsent editor text in: ${drafts.map((i) => i.pid).join(", ")} (it will be lost)`
      : "";
  const ok = await ctx.ui.confirm(
    `Close ${targets.length} pi instance${targets.length === 1 ? "" : "s"} with SIGTERM?`,
    `${lines.join("\n")}${warning}\n\nShells and tmux panes stay open.`,
  );
  if (!ok) {
    ctx.ui.notify("Cancelled. Nothing was closed.", "info");
    return;
  }

  const result = await closeInstances(targets.map((instance) => instance.pid));
  const byPid = new Map(targets.map((instance) => [instance.pid, instance]));
  const report: string[] = [];
  if (result.exited.length > 0) {
    report.push(`Closed ${result.exited.length}:`);
    for (const pid of result.exited) {
      const instance = byPid.get(pid);
      report.push(
        `  ${pid}  resume: ${instance ? resumeHint(instance) : "pi -c"}`,
      );
    }
  }
  if (result.survivors.length > 0) {
    report.push(
      `Still running after 3s (not force-killed): ${result.survivors.join(", ")}`,
    );
    report.push(
      `  If you really want them gone: kill -9 ${result.survivors.join(" ")}`,
    );
  }
  if (result.skipped.length > 0)
    report.push(
      `Skipped (already gone or no longer pi): ${result.skipped.join(", ")}`,
    );
  for (const error of result.errors)
    report.push(`Failed to signal ${error.pid}: ${error.message}`);
  ctx.ui.notify(
    report.join("\n"),
    result.survivors.length > 0 || result.errors.length > 0
      ? "warning"
      : "info",
  );
}
