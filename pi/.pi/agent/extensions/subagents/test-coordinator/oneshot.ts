/**
 * One-shot headless pi run for the consult (R8) and rule drafts (R26).
 *
 * JSON print mode: stdout is the `pi --mode json` event stream. It is teed to
 * `streamPath` (when given) so the tester window can show the call live, and
 * the result is the text of the last assistant message, the same text that
 * `pi -p` would print. No session, no discovered extensions, skills, or
 * context files; read-only tools. The process is killed on timeout or abort,
 * and the promise rejects.
 */
import { spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

export const ONESHOT_MODEL = "anthropic/claude-sonnet-4-6";
export const ONESHOT_TOOLS = ["read", "ls", "grep", "find"];

export type OneShotInput = {
  cwd: string;
  systemPrompt: string;
  task: string;
  timeoutMs: number;
  model?: string;
  tools?: string[];
  signal?: AbortSignal;
  /** Tee the raw NDJSON event stream to this file. */
  streamPath?: string;
  /** What the call is for, shown in the tester window (feed.ts). */
  activity?: OneShotActivity;
  /** Override the binary and leading args (tests use a fake script). */
  command?: { bin: string; args: string[] };
};

export type OneShotRunner = (input: OneShotInput) => Promise<string>;

export type OneShotActivity = {
  purpose: "consult" | "draft";
  requestId?: string;
  subject: string;
};

type AssistantEnd = {
  text: string;
  stopReason?: string;
  errorMessage?: string;
};

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null;

/** The assistant message carried by a `message_end` event line, if any. */
export function assistantEnd(line: string): AssistantEnd | null {
  let ev: unknown;
  try {
    ev = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObj(ev) || ev.type !== "message_end" || !isObj(ev.message))
    return null;
  const msg = ev.message;
  if (msg.role !== "assistant") return null;
  const parts = Array.isArray(msg.content) ? msg.content : [];
  const text = parts
    .filter((p): p is Json => isObj(p) && p.type === "text")
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("\n");
  return {
    text,
    stopReason: typeof msg.stopReason === "string" ? msg.stopReason : undefined,
    errorMessage:
      typeof msg.errorMessage === "string" ? msg.errorMessage : undefined,
  };
}

/** Mirror `pi -p`: the last assistant message decides the outcome. */
export function finalText(last: AssistantEnd | null): string {
  if (!last) throw new Error("no assistant message in the event stream");
  if (last.stopReason === "error" || last.stopReason === "aborted")
    throw new Error(last.errorMessage || `request ${last.stopReason}`);
  if (last.stopReason === "length")
    throw new Error("response truncated at the output token limit");
  return last.text.trim();
}

export function oneShotArgs(input: OneShotInput, promptFile: string): string[] {
  return [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-themes",
    "--model",
    input.model ?? ONESHOT_MODEL,
    "--tools",
    (input.tools ?? ONESHOT_TOOLS).join(","),
    "--append-system-prompt",
    promptFile,
    input.task,
  ];
}

export const runOneShot: OneShotRunner = (input) =>
  new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-test-oneshot-"));
    const promptFile = join(dir, "system.md");
    writeFileSync(promptFile, input.systemPrompt);
    const cleanup = () => rmSync(dir, { recursive: true, force: true });

    const bin = input.command?.bin ?? "pi";
    const args = [
      ...(input.command?.args ?? []),
      ...oneShotArgs(input, promptFile),
    ];
    const child = spawn(bin, args, {
      cwd: input.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PI_SUBAGENT_DEPTH: undefined },
    });

    let streamFd: number | undefined;
    if (input.streamPath) {
      try {
        mkdirSync(dirname(input.streamPath), { recursive: true });
        streamFd = openSync(input.streamPath, "w");
      } catch {
        // The stream file only feeds the tester window; run without it.
      }
    }
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let last: AssistantEnd | null = null;
    let stderr = "";
    let settled = false;
    const finish = (error: Error | null, text?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      cleanup();
      if (streamFd !== undefined) {
        try {
          closeSync(streamFd);
        } catch {
          // Already closed.
        }
        streamFd = undefined;
      }
      if (error) reject(error);
      else resolve(text ?? "");
    };
    const kill = () => {
      if (child.exitCode === null) child.kill("SIGKILL");
    };
    const onAbort = () => {
      kill();
      finish(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      kill();
      finish(
        new Error(`timed out after ${Math.round(input.timeoutMs / 1000)}s`),
      );
    }, input.timeoutMs);
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const takeLines = (text: string) => {
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) last = assistantEnd(line) ?? last;
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (streamFd !== undefined) {
        try {
          writeSync(streamFd, chunk);
        } catch {
          streamFd = undefined;
        }
      }
      takeLines(decoder.write(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(new Error(`exit ${code}: ${stderr.trim().slice(0, 500)}`));
        return;
      }
      takeLines(`${decoder.end()}\n`);
      try {
        finish(null, finalText(last));
      } catch (error) {
        finish(error as Error);
      }
    });
  });
