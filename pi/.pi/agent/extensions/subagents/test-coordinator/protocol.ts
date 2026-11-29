/**
 * File protocol between subagents and the top-level test coordinator.
 *
 * The top-level session exports PI_TEST_INBOX (its request inbox) and
 * PI_TEST_REPLY_CHAIN (who to deliver to) to every child; each child passes
 * both on, extending the chain with itself. A child at any depth writes its
 * request straight into the top-level inbox; the result goes back to the
 * first live hop in [requester, parent, ..., orchestrator].
 *
 *   <PI_TEST_INBOX>/<requestId>.json          request (written by the child)
 *   <hop.inbox>/<requestId>.result.json       result (written by the coordinator)
 *
 * The orchestrator's hop has inbox null: it is delivered in-process.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { isStale } from "./locks.ts";

export type ReplyHop = {
  name: string;
  inbox: string | null;
  pid: number;
  startTime: string;
};

export type WireRequest = {
  requestId: string;
  requester: string;
  cwd: string;
  test: string;
  setup?: string;
  readyUrl?: string;
  timeoutMinutes?: number;
  branch?: string;
  /** Run even when a recent clean PASS at the same HEAD could be reused. */
  force?: boolean;
  /** [requester, its parent, ..., orchestrator] */
  chain: ReplyHop[];
  submittedAt: number;
};

export type WireResult = {
  requestId: string;
  text: string;
  /** Set when delivered to someone other than the requester. */
  forwardedFrom?: string;
};

export const INBOX_ENV = "PI_TEST_INBOX";
export const CHAIN_ENV = "PI_TEST_REPLY_CHAIN";

export function childResultInbox(sessionFile: string): string {
  return `${sessionFile}.tests`;
}

function writeAtomic(dir: string, name: string, value: unknown): void {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, join(dir, name));
}

function drain<T>(
  dir: string,
  suffix: string,
  valid: (v: unknown) => v is T,
): T[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const name of names.sort()) {
    if (name.startsWith(".") || !name.endsWith(suffix)) continue;
    const path = join(dir, name);
    try {
      const value: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (valid(value)) out.push(value);
    } catch {
      // unreadable file; drop it below so it cannot wedge the poller
    }
    rmSync(path, { force: true });
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function isWireRequest(v: unknown): v is WireRequest {
  return (
    isObject(v) &&
    typeof v.requestId === "string" &&
    typeof v.requester === "string" &&
    typeof v.cwd === "string" &&
    typeof v.test === "string" &&
    Array.isArray(v.chain)
  );
}

export function isWireResult(v: unknown): v is WireResult {
  return (
    isObject(v) && typeof v.requestId === "string" && typeof v.text === "string"
  );
}

export function writeRequest(inbox: string, request: WireRequest): void {
  writeAtomic(inbox, `${request.requestId}.json`, request);
}

export function takeRequests(inbox: string): WireRequest[] {
  return drain(inbox, ".json", isWireRequest).filter(
    (r) => !r.requestId.endsWith(".result"),
  );
}

export function writeResult(inbox: string, result: WireResult): void {
  writeAtomic(inbox, `${result.requestId}.result.json`, result);
}

export function takeResults(inbox: string): WireResult[] {
  return drain(inbox, ".result.json", isWireResult);
}

export function parseChain(raw: string | undefined): ReplyHop[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter(
      (h): h is ReplyHop =>
        isObject(h) && typeof h.name === "string" && typeof h.pid === "number",
    );
  } catch {
    return [];
  }
}

/** First hop whose process is still alive; the orchestrator hop is always last. */
export function deliveryHop(
  chain: ReplyHop[],
  alive = (h: ReplyHop) => !isStale(h),
): { hop: ReplyHop; index: number } | null {
  for (const [index, hop] of chain.entries()) {
    if (alive(hop)) return { hop, index };
  }
  return null;
}
