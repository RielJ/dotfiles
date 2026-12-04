import { homedir } from "node:os";
import { join } from "node:path";

import { classifyChain } from "./classify.ts";
import { effectiveDeadline, listLocks, type LockRecord } from "./locks.ts";
import { resolveCommand } from "./resolve.ts";
import { loadRules } from "./rules.ts";

export type TopLevelVerdict =
  | { action: "none" }
  | { action: "wrap"; command: string }
  | { action: "block"; reason: string };

type VerdictOptions = {
  depth: number;
  timeoutSeconds?: number;
  callerRef?: string;
};

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.split("'").join(`'\\''`)}'`;
}

export function piCheckShellCommand(args: {
  command: string;
  cwd: string;
  caller: string;
  label: string;
  callerRef?: string;
  timeoutSeconds?: number;
  force?: boolean;
  setup?: string;
}): string {
  const bin =
    process.env.PI_CHECK_BIN ??
    join(homedir(), ".pi", "agent", "bin", "pi-check");
  const words = [
    bin,
    "run",
    "--caller",
    args.caller,
    "--label",
    args.label,
    "--cwd",
    args.cwd,
  ];
  if (args.callerRef) words.push("--caller-ref", args.callerRef);
  if (args.timeoutSeconds !== undefined)
    words.push("--timeout", String(args.timeoutSeconds));
  if (args.force) words.push("--force");
  if (args.setup) words.push("--setup", args.setup);
  words.push("--", "bash", "-c", args.command);
  return words.map(shellQuote).join(" ");
}

function relevantHolder(
  holder: LockRecord,
  groups: readonly string[],
): boolean {
  if (holder.mode === "exclusive") return true;
  return holder.groups.some((group) => groups.includes(group));
}

export function topLevelBashVerdict(
  command: string,
  cwd: string,
  options: VerdictOptions,
): TopLevelVerdict {
  if (options.depth !== 0 || /(?:^|\s)PI_CHECK=off(?:\s|$)/.test(command))
    return { action: "none" };
  const classification = classifyChain(
    resolveCommand(command, cwd),
    loadRules(cwd).rules,
  );
  if (classification.kind !== "conflict") return { action: "none" };

  const timeoutSeconds = options.timeoutSeconds ?? 120;
  const timeoutDeadline = Date.now() + timeoutSeconds * 1_000;
  const blocker = listLocks().holders.find(
    (holder) =>
      relevantHolder(holder, classification.groups) &&
      effectiveDeadline(holder) > timeoutDeadline,
  );
  if (blocker) {
    return {
      action: "block",
      reason: `Check busy: ${blocker.label ?? blocker.command} holds ${blocker.groups.join(", ") || "machine"} lock beyond this ${timeoutSeconds} s bash timeout. Retry with a longer timeout or after it finishes.`,
    };
  }

  return {
    action: "wrap",
    command: piCheckShellCommand({
      command,
      cwd,
      caller: "pi-session",
      callerRef: options.callerRef,
      label: command.slice(0, 120),
      timeoutSeconds: Math.max(1, timeoutSeconds - 5),
    }),
  };
}
