/**
 * Live view of the test coordinator, run in the `_pi-agents` window
 * `_tester-<pid>` (see feed.ts).
 *
 *   node tester-viewer.ts <feed-dir> <pi-pid> <label...>
 *
 * It replays `<feed-dir>/events.ndjson` and shows:
 *   - queue state: requests, waits, and results, one line each;
 *   - code execution: each test command as `$ command`, then its output.log;
 *   - LLM calls: each consult or rule draft as `✦ purpose · model`, then the
 *     call's text, thinking, and tool use from its `pi --mode json` stream.
 *
 * Sources that run at the same time are multiplexed: output stays under one
 * source's header until another source has a complete line to print. The view
 * only reads files; closing the window never affects a test or LLM call. When
 * pi exits it waits for `q` (or 10 minutes), then exits, closing the window.
 *
 * Plain `node` runs this file directly (type stripping), so it may only import
 * `node:` modules and erasable TypeScript, plus the equally plain
 * `_stream-viewer.ts`.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import {
  closeBlock,
  NdjsonTail,
  newRenderState,
  pidAlive,
  type RenderState,
  renderEvent,
  waitForQuit,
} from "../../superpowers/_stream-viewer.ts";
import type { FeedEvent } from "./feed.ts";

const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";
const BOLD = "\x1b[1m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const BLUE = "\x1b[34m";
const MAGENTA = "\x1b[35m";
const CYAN = "\x1b[36m";
const RESET = "\x1b[0m";

const POLL_MS = 250;
/** Events this close to viewer start are live, not history. */
const REPLAY_GRACE_MS = 5_000;
const LINGER_MS = 10 * 60_000;
/** Largest chunk of a test log printed per poll; older output is skipped. */
const MAX_CHUNK = 256 * 1024;

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

/** Reads text appended to a file that may not exist yet. */
export class TextTail {
  private readonly file: string;
  private offset = 0;
  private decoder = new StringDecoder("utf8");

  constructor(file: string) {
    this.file = file;
  }

  read(): string {
    if (!existsSync(this.file)) return "";
    const size = statSync(this.file).size;
    if (size < this.offset) {
      this.offset = 0;
      this.decoder = new StringDecoder("utf8");
    }
    if (size === this.offset) return "";
    let skipped = "";
    if (size - this.offset > MAX_CHUNK) {
      const skip = size - this.offset - MAX_CHUNK;
      skipped = `${DIM}[… ${Math.round(skip / 1024)} KB of output skipped]${RESET}\n`;
      this.offset += skip;
      this.decoder = new StringDecoder("utf8");
    }
    const buf = Buffer.alloc(size - this.offset);
    const fd = openSync(this.file, "r");
    try {
      readSync(fd, buf, 0, buf.length, this.offset);
    } finally {
      closeSync(fd);
    }
    this.offset = size;
    return skipped + this.decoder.write(buf);
  }
}

type Source = {
  id: string;
  header: string;
  /** Rendered output not printed yet. */
  pending: string;
  /** New rendered output since the last call. */
  read: () => string;
  /** Escape codes that restore the source's style after a header. */
  resume: () => string;
  /** Output that closes the source (e.g. an open thinking block). */
  close: () => string;
};

function clock(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function seconds(ms: number): string {
  return ms < 60_000
    ? `${(ms / 1000).toFixed(1)}s`
    : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

const STATUS_COLOR: Record<string, string> = {
  passed: GREEN,
  failed: RED,
  "timed out": YELLOW,
  "setup failed": RED,
  aborted: YELLOW,
};

/** Turns feed events and the files they point at into terminal output. */
export class TesterView {
  private readonly sources = new Map<string, Source>();
  private readonly requests = new Map<string, { test: string }>();
  private current: string | undefined;
  private atLineStart = true;
  private execSeq = 0;

  /**
   * Handle one feed event. With `replay`, the event comes from history the
   * view missed (a reopened window): finished runs show only their summary
   * line, not their whole log.
   */
  handle(ev: FeedEvent, replay = false): string {
    switch (ev.kind) {
      case "request":
        this.requests.set(ev.requestId, { test: ev.test });
        return this.line(
          ev.at,
          `${BLUE}●${RESET} ${BOLD}${ev.requestId}${RESET} queued by ${ev.requester}: ${ev.test}`,
        );
      case "state":
        return this.state(ev);
      case "wait":
        return this.line(
          ev.at,
          `${DIM}◌ ${ev.requestId} waiting: ${ev.reason}${RESET}`,
        );
      case "exec_start": {
        this.execSeq += 1;
        const groups = ev.groups.filter((g) => !g.startsWith("worktree:"));
        const tags = [
          ev.rerun ? "rerun alone" : "",
          ev.exclusive ? "exclusive" : "",
          groups.length ? `groups ${groups.join(", ")}` : "",
        ].filter(Boolean);
        let out = this.line(
          ev.at,
          `${CYAN}▶${RESET} ${BOLD}${ev.requestId}${RESET} running${tags.length ? ` ${DIM}(${tags.join("; ")})${RESET}` : ""}`,
        );
        if (ev.setup) {
          out += this.addText(
            `${ev.requestId}#${this.execSeq}:setup`,
            `${CYAN}$ ${ev.setup.command}${RESET} ${DIM}[${ev.requestId} setup · ${ev.cwd}]${RESET}`,
            ev.setup.logPath,
          );
        }
        out += this.addText(
          `${ev.requestId}#${this.execSeq}`,
          `${CYAN}$ ${ev.command}${RESET} ${DIM}[${ev.requestId} · ${ev.cwd}]${RESET}`,
          ev.logPath,
        );
        return out;
      }
      case "exec_end": {
        let out = "";
        // Deleting from a Map while iterating it is well defined.
        for (const id of this.sources.keys()) {
          if (id.startsWith(`${ev.requestId}#`)) out += this.end(id, replay);
        }
        const color = STATUS_COLOR[ev.status] ?? "";
        const detail = ev.detail ? ` ${DIM}(${ev.detail})${RESET}` : "";
        return (
          out +
          this.line(
            ev.at,
            `${color}■ ${ev.requestId} ${ev.status}${RESET} in ${seconds(ev.durationMs)}${detail} ${DIM}log ${ev.logPath}${RESET}`,
          )
        );
      }
      case "llm_start": {
        const about = ev.requestId ? ` · ${ev.requestId}` : "";
        const out = this.line(
          ev.at,
          `${MAGENTA}✦${RESET} LLM ${ev.purpose}${about}: ${ev.subject}`,
        );
        return (
          out +
          this.addLlm(
            ev.callId,
            `${MAGENTA}✦ ${ev.purpose} · ${ev.model}${RESET}${DIM}${about}${RESET}`,
            ev.streamPath,
          )
        );
      }
      case "llm_end": {
        const out = this.end(ev.callId, replay);
        const mark = ev.ok ? `${GREEN}✓` : `${RED}✗`;
        const detail = ev.detail ? `: ${ev.detail}` : "";
        return (
          out +
          this.line(
            ev.at,
            `${mark} LLM ${ev.callId} ${ev.ok ? "finished" : "failed"}${RESET} in ${seconds(ev.durationMs)}${detail}`,
          )
        );
      }
      default:
        return "";
    }
  }

  /** Print what the open sources wrote since the last poll. */
  poll(): string {
    let out = "";
    for (const src of this.sources.values()) {
      src.pending += src.read();
      out += this.flush(src, false);
    }
    if (out) return out;
    // Nothing printed: let one held partial line through (a progress bar).
    for (const src of this.sources.values()) {
      if (src.pending) return this.flush(src, true);
    }
    return "";
  }

  private state(ev: Extract<FeedEvent, { kind: "state" }>): string {
    switch (ev.state) {
      case "waiting":
        // The classification note; contention reruns carry their own note.
        return ev.note
          ? this.line(
              ev.at,
              `${DIM}◌ ${ev.requestId} ${ev.note.startsWith("contention") ? ev.note : `classified by ${ev.note}`}${RESET}`,
            )
          : "";
      case "superseded":
      case "aborted":
        return this.line(
          ev.at,
          `${YELLOW}■ ${ev.requestId} ${ev.state}${RESET}${ev.note && ev.note !== ev.state ? ` ${DIM}(${ev.note})${RESET}` : ""}`,
        );
      case "done":
        return this.line(
          ev.at,
          `${DIM}  ${ev.requestId} result sent to the requester${RESET}`,
        );
      default:
        // classifying, running, rerun: the request and exec lines cover them.
        return "";
    }
  }

  private addText(id: string, header: string, file: string): string {
    const tail = new TextTail(file);
    this.sources.set(id, {
      id,
      header,
      pending: "",
      read: () => tail.read(),
      resume: () => "",
      close: () => "",
    });
    // Show the command right away, even if it never prints anything.
    return this.switchTo(this.sources.get(id) as Source);
  }

  private addLlm(id: string, header: string, file: string): string {
    const tail = new NdjsonTail(file);
    const state: RenderState = newRenderState();
    this.sources.set(id, {
      id,
      header,
      pending: "",
      read: () => {
        let out = "";
        for (const line of tail.read()) {
          try {
            out += renderEvent(JSON.parse(line), state);
          } catch {
            // Not an event line.
          }
        }
        return out;
      },
      resume: () => (state.block === "thinking" ? `${DIM}${ITALIC}` : ""),
      close: () => closeBlock(state),
    });
    return "";
  }

  /** Drain and remove a source. In replay, its history is dropped unread. */
  private end(id: string, replay: boolean): string {
    const src = this.sources.get(id);
    if (!src) return "";
    this.sources.delete(id);
    if (replay) return "";
    src.pending += src.read();
    src.pending += src.close();
    const out = this.flush(src, true);
    if (this.current === id) this.current = undefined;
    return out;
  }

  /**
   * Print a source's pending output. Staying on the current source prints
   * everything; switching to another prints only whole lines unless `force`.
   */
  private flush(src: Source, force: boolean): string {
    if (!src.pending) return "";
    let text: string;
    let out = "";
    if (this.current === src.id) {
      text = src.pending;
    } else {
      const cut = force
        ? src.pending.length
        : src.pending.lastIndexOf("\n") + 1;
      if (cut === 0) return "";
      text = src.pending.slice(0, cut);
      out = this.switchTo(src);
    }
    src.pending = src.pending.slice(text.length);
    return out + this.write(text);
  }

  private switchTo(src: Source): string {
    const out = `${this.breakLine()}${src.header}\n${src.resume()}`;
    this.current = src.id;
    return out;
  }

  /** One status line, on its own line, outside any source. */
  private line(at: number, text: string): string {
    const out = `${this.breakLine()}${DIM}${clock(at)}${RESET} ${text}\n`;
    this.current = undefined;
    return out;
  }

  private breakLine(): string {
    const out = this.atLineStart ? RESET : `${RESET}\n`;
    this.atLineStart = true;
    return out;
  }

  private write(text: string): string {
    const visible = text.replace(ANSI, "");
    if (visible) this.atLineStart = visible.endsWith("\n");
    return text;
  }
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function parse(line: string): FeedEvent | null {
  try {
    const ev: unknown = JSON.parse(line);
    return typeof ev === "object" && ev !== null && "kind" in ev
      ? (ev as FeedEvent)
      : null;
  } catch {
    return null;
  }
}

export async function runTesterViewer(argv: string[]): Promise<void> {
  const [dir, pidArg, ...labelParts] = argv;
  const pid = Number(pidArg);
  if (!dir || !Number.isInteger(pid) || pid <= 0) {
    process.stderr.write(
      "usage: node tester-viewer.ts <feed-dir> <pi-pid> <label...>\n",
    );
    process.exitCode = 2;
    return;
  }
  const label = labelParts.join(" ") || "test coordinator";
  process.stdout.write(
    `${BOLD}${label}${RESET}\n${DIM}${dir}\n$ = test command output · ✦ = LLM call${RESET}\n\n`,
  );

  const events = new NdjsonTail(join(dir, "events.ndjson"));
  const view = new TesterView();
  // Events from before the window opened are history (a reopened window).
  // The grace covers the gap between the first event and this process starting.
  const historyBefore = Date.now() - REPLAY_GRACE_MS;
  const step = () => {
    let out = "";
    for (const line of events.read()) {
      const ev = parse(line);
      if (ev) out += view.handle(ev, ev.at < historyBefore);
    }
    out += view.poll();
    if (out) process.stdout.write(out);
  };
  while (pidAlive(pid)) {
    step();
    await sleep(POLL_MS);
  }
  step();
  process.stdout.write(
    `${RESET}\n${GREEN}■ pi session ended.${RESET} ${DIM}Press q to close; the window closes by itself in 10 minutes.${RESET}\n`,
  );
  await waitForQuit(LINGER_MS);
}

if (import.meta.main) void runTesterViewer(process.argv.slice(2));
