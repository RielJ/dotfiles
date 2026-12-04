export type PiCheckStatusLine = {
  v: 1;
  id?: string;
  status: "passed" | "failed" | "timed_out" | "reused";
  exitCode: number | null;
  reused: boolean;
  reusedFrom?: string;
  logPath?: string;
  detail?: string;
  contended: boolean;
};

type CurrentStatus = {
  v: 1;
  outcome:
    | "pass"
    | "fail"
    | "timeout"
    | "contended"
    | "bypassed"
    | "lease-killed"
    | "reused";
  exitCode: number | null;
  key?: string;
  reused?: object;
  contended?: object;
  logPath?: string;
};

function currentStatus(value: unknown): CurrentStatus | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const item = value as Partial<CurrentStatus>;
  const outcomes = new Set([
    "pass",
    "fail",
    "timeout",
    "contended",
    "bypassed",
    "lease-killed",
    "reused",
  ]);
  if (
    item.v !== 1 ||
    typeof item.outcome !== "string" ||
    !outcomes.has(item.outcome) ||
    (item.exitCode !== null && typeof item.exitCode !== "number")
  ) {
    return undefined;
  }
  return item as CurrentStatus;
}

function normalizeCurrent(item: CurrentStatus): PiCheckStatusLine {
  const reused = item.outcome === "reused";
  const timedOut =
    item.outcome === "timeout" || item.outcome === "lease-killed";
  return {
    v: 1,
    status: reused
      ? "reused"
      : item.outcome === "pass" || item.outcome === "bypassed"
        ? "passed"
        : timedOut
          ? "timed_out"
          : "failed",
    exitCode: item.exitCode,
    reused,
    reusedFrom: reused ? item.key : undefined,
    logPath: item.logPath,
    detail: reused ? `reused ${item.key ?? "pass"}` : undefined,
    contended: item.contended !== undefined,
  };
}

function legacyStatus(value: unknown): PiCheckStatusLine | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const item = value as Partial<PiCheckStatusLine>;
  if (
    item.v !== 1 ||
    typeof item.status !== "string" ||
    typeof item.reused !== "boolean" ||
    typeof item.contended !== "boolean"
  ) {
    return undefined;
  }
  return item as PiCheckStatusLine;
}

export function parsePiCheckStatus(
  text: string,
): PiCheckStatusLine | undefined {
  for (const line of text.split(/\r?\n/).reverse()) {
    const prefix = line.startsWith("pi-check: ")
      ? "pi-check: "
      : line.startsWith("PI_CHECK_RESULT ")
        ? "PI_CHECK_RESULT "
        : undefined;
    if (!prefix) continue;
    try {
      const value: unknown = JSON.parse(line.slice(prefix.length));
      const current = currentStatus(value);
      if (current) return normalizeCurrent(current);
      const legacy = legacyStatus(value);
      if (legacy) return legacy;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
