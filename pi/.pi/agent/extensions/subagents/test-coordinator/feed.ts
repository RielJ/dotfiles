/**
 * Activity feed for the tester window.
 *
 * The coordinator and its LLM calls append one JSON line per event to
 * `<stateRoot>/feed/<pid>/events.ndjson`. A read-only viewer
 * (`tester-viewer.ts`) runs in the `_pi-agents` tmux window `_tester-<pid>`,
 * replays that file, and tails the files the events point at: each test run's
 * `output.log` and each LLM call's `pi --mode json` stream.
 *
 * Everything here is best effort. A failed write or a missing tmux never
 * affects a test run.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { pidAlive } from "../../superpowers/_stream-viewer.ts";
import {
  ONESHOT_MODEL,
  type OneShotActivity,
  type OneShotRunner,
} from "./oneshot.ts";

/** Same pool session as tmux-pool.ts and superpowers/_tmux-viewer.ts. */
export const POOL_SESSION = "_pi-agents";
const IDLE_WINDOW = "_idle";

const VIEWER_SCRIPT = fileURLToPath(
  new URL("./tester-viewer.ts", import.meta.url),
);

export type LlmPurpose = OneShotActivity["purpose"];

export type FeedEvent =
  | {
      kind: "request";
      at: number;
      requestId: string;
      requester: string;
      test: string;
      cwd: string;
    }
  | {
      kind: "state";
      at: number;
      requestId: string;
      state: string;
      note?: string;
    }
  | { kind: "wait"; at: number; requestId: string; reason: string }
  | {
      kind: "exec_start";
      at: number;
      requestId: string;
      command: string;
      cwd: string;
      logPath: string;
      setup?: { command: string; logPath: string };
      groups: string[];
      exclusive: boolean;
      rerun: boolean;
    }
  | {
      kind: "exec_end";
      at: number;
      requestId: string;
      status: string;
      durationMs: number;
      logPath: string;
      detail?: string;
    }
  | {
      kind: "llm_start";
      at: number;
      callId: string;
      purpose: LlmPurpose;
      requestId?: string;
      model: string;
      subject: string;
      streamPath: string;
    }
  | {
      kind: "llm_end";
      at: number;
      callId: string;
      ok: boolean;
      durationMs: number;
      detail?: string;
    };

/** Distributes Omit over the union, so each member keeps its own fields. */
export type FeedInput = FeedEvent extends infer E
  ? E extends FeedEvent
    ? Omit<E, "at">
    : never
  : never;

export function feedsRoot(stateRoot: string): string {
  return path.join(stateRoot, "feed");
}

export function eventsPath(dir: string): string {
  return path.join(dir, "events.ndjson");
}

/** Remove feed directories whose pi process is gone. */
export function pruneFeeds(
  root: string,
  alive: (pid: number) => boolean = pidAlive,
): void {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) continue;
    try {
      rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {
      // Another session pruned it first.
    }
  }
}

/** Runs one tmux command and returns its stdout. Throws on failure. */
export type TmuxRunner = (args: string[]) => string;

const defaultTmux: TmuxRunner = (args) =>
  execFileSync("tmux", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });

/** `node` binary for the viewer: pi's own when pi runs on node. */
function nodeBinary(): string {
  return path.basename(process.execPath).startsWith("node")
    ? process.execPath
    : "node";
}

export type TesterWindowOptions = {
  window: string;
  feedDir: string;
  ownerPid: number;
  cwd: string;
  label: string;
};

/**
 * Open the tester window unless it already exists. Returns true when the
 * window exists afterwards. Agent window names never start with `_`
 * (tmux-pool.ts sanitizeWindowName), so `_tester-*` cannot collide with one.
 */
export function ensureTesterWindow(
  opts: TesterWindowOptions,
  run: TmuxRunner = defaultTmux,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!env.TMUX) return false;
  try {
    let windows: string[] = [];
    try {
      windows = run([
        "list-windows",
        "-t",
        `=${POOL_SESSION}`,
        "-F",
        "#{window_name}",
      ]).split("\n");
    } catch {
      run([
        "new-session",
        "-d",
        "-s",
        POOL_SESSION,
        "-n",
        IDLE_WINDOW,
        "-x",
        "220",
        "-y",
        "50",
      ]);
      try {
        run(["set-option", "-t", POOL_SESSION, "destroy-unattached", "off"]);
      } catch {
        // Older tmux lacks the option; the detached session still works.
      }
    }
    if (windows.includes(opts.window)) return true;
    // Several command arguments make tmux exec them directly, without a shell.
    run([
      "new-window",
      "-d",
      "-t",
      `=${POOL_SESSION}:`,
      "-n",
      opts.window,
      "-c",
      opts.cwd,
      nodeBinary(),
      VIEWER_SCRIPT,
      opts.feedDir,
      String(opts.ownerPid),
      opts.label,
    ]);
    try {
      run(["kill-window", "-t", `=${POOL_SESSION}:=${IDLE_WINDOW}`]);
    } catch {
      // No placeholder window.
    }
    return true;
  } catch {
    return false;
  }
}

export type TesterFeedOptions = {
  stateRoot: string;
  cwd: string;
  ownerPid?: number;
  tmux?: TmuxRunner;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};

/** One session's feed: appends events and keeps the tester window open. */
export class TesterFeed {
  readonly dir: string;
  readonly window: string;
  private readonly opts: TesterFeedOptions;
  private readonly ownerPid: number;
  private callSeq = 0;

  constructor(opts: TesterFeedOptions) {
    this.opts = opts;
    this.ownerPid = opts.ownerPid ?? process.pid;
    this.dir = path.join(feedsRoot(opts.stateRoot), String(this.ownerPid));
    this.window = `_tester-${this.ownerPid}`;
  }

  /** Append one event. Work starting (a request, an LLM call) opens the window. */
  emit(input: FeedInput): void {
    const event = { ...input, at: (this.opts.now ?? Date.now)() };
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(eventsPath(this.dir), `${JSON.stringify(event)}\n`);
    } catch {
      return; // Feed unwritable; the window would have nothing to show.
    }
    if (input.kind === "request" || input.kind === "llm_start") this.show();
  }

  /** Open the window if the user closed it or it never opened. */
  show(): boolean {
    return ensureTesterWindow(
      {
        window: this.window,
        feedDir: this.dir,
        ownerPid: this.ownerPid,
        cwd: this.opts.cwd,
        label: `test coordinator (pi ${this.ownerPid})`,
      },
      this.opts.tmux,
      this.opts.env,
    );
  }

  /**
   * Wrap a one-shot runner so labelled calls (`input.activity`) stream into
   * this feed. Unlabelled calls run unchanged.
   */
  watch(run: OneShotRunner): OneShotRunner {
    return async (input) => {
      if (!input.activity) return run(input);
      const { purpose, requestId, subject } = input.activity;
      const { callId, streamPath } = this.newLlmCall(purpose);
      const started = Date.now();
      this.emit({
        kind: "llm_start",
        callId,
        purpose,
        requestId,
        model: input.model ?? ONESHOT_MODEL,
        subject,
        streamPath,
      });
      try {
        const text = await run({ ...input, streamPath });
        this.emit({
          kind: "llm_end",
          callId,
          ok: true,
          durationMs: Date.now() - started,
        });
        return text;
      } catch (error) {
        this.emit({
          kind: "llm_end",
          callId,
          ok: false,
          durationMs: Date.now() - started,
          detail: (error as Error).message.slice(0, 300),
        });
        throw error;
      }
    };
  }

  /**
   * A fresh id and stream file for one LLM call. The time part keeps ids
   * unique across /reload, which keeps the pid and so the feed directory.
   */
  newLlmCall(purpose: LlmPurpose): { callId: string; streamPath: string } {
    this.callSeq += 1;
    const stamp = (this.opts.now ?? Date.now)().toString(36);
    const callId = `${purpose}-${stamp}-${this.callSeq}`;
    return { callId, streamPath: path.join(this.dir, `llm-${callId}.ndjson`) };
  }
}
