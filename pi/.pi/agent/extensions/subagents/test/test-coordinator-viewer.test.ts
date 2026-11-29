import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { FeedEvent } from "../test-coordinator/feed.ts";
import { TesterView, TextTail } from "../test-coordinator/tester-viewer.ts";

const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "tc-viewer-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// biome-ignore lint: strip ANSI for readable assertions
const plain = (s: string) =>
  s.replace(
    new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g"),
    "",
  );

const at = 0;
const execStart = (
  d: string,
  requestId = "t1",
): Extract<FeedEvent, { kind: "exec_start" }> => ({
  kind: "exec_start",
  at,
  requestId,
  command: "pnpm test:e2e",
  cwd: "/repo",
  logPath: join(d, `${requestId}.log`),
  groups: ["browser", "worktree:/repo"],
  exclusive: false,
  rerun: false,
});
const llmLine = (ev: unknown) => `${JSON.stringify(ev)}\n`;
const delta = (text: string) =>
  llmLine({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: text },
  });

describe("TesterView", () => {
  it("shows a test run as a code exec: command header, output, result", () => {
    const d = dir();
    const v = new TesterView();
    let out = v.handle({
      kind: "request",
      at,
      requestId: "t1",
      requester: "builder-1",
      test: "pnpm test:e2e",
      cwd: "/repo",
    });
    out += v.handle(execStart(d));
    appendFileSync(join(d, "t1.log"), "Running 3 tests\n");
    out += v.poll();
    appendFileSync(join(d, "t1.log"), "3 passed\n");
    out += v.handle({
      kind: "exec_end",
      at,
      requestId: "t1",
      status: "passed",
      durationMs: 4200,
      logPath: join(d, "t1.log"),
    });
    const text = plain(out);
    assert.match(text, /● t1 queued by builder-1: pnpm test:e2e/);
    assert.match(text, /▶ t1 running \(groups browser\)/);
    assert.ok(!text.includes("worktree:"));
    assert.match(
      text,
      /\$ pnpm test:e2e \[t1 · \/repo\]\nRunning 3 tests\n3 passed\n/,
    );
    assert.match(text, /■ t1 passed in 4\.2s/);
  });

  it("shows an LLM call with its streamed text and outcome", () => {
    const d = dir();
    const stream = join(d, "llm.ndjson");
    const v = new TesterView();
    let out = v.handle({
      kind: "llm_start",
      at,
      callId: "consult-1",
      purpose: "consult",
      requestId: "t1",
      model: "anthropic/claude-sonnet-4-6",
      subject: "classify pnpm test:e2e",
      streamPath: stream,
    });
    writeFileSync(
      stream,
      llmLine({ type: "turn_start" }) +
        llmLine({
          type: "tool_execution_start",
          toolName: "read",
          args: { path: "package.json" },
        }) +
        delta('{"groups":'),
    );
    out += v.poll();
    appendFileSync(stream, delta('["browser"]}'));
    out += v.handle({
      kind: "llm_end",
      at,
      callId: "consult-1",
      ok: true,
      durationMs: 3000,
    });
    const text = plain(out);
    assert.match(text, /✦ LLM consult · t1: classify pnpm test:e2e/);
    assert.match(text, /✦ consult · anthropic\/claude-sonnet-4-6 · t1\n/);
    assert.match(text, /▸ read .*package\.json/);
    assert.match(text, /\{"groups":\["browser"\]\}/);
    assert.match(text, /✓ LLM consult-1 finished in 3\.0s/);
  });

  it("keeps concurrent sources under their own headers", () => {
    const d = dir();
    const v = new TesterView();
    let out = v.handle(execStart(d, "t1"));
    out += v.handle(execStart(d, "t2"));
    appendFileSync(join(d, "t1.log"), "one-a\n");
    appendFileSync(join(d, "t2.log"), "two-a\npartial");
    out += v.poll();
    const text = plain(out);
    const t1 = text.lastIndexOf("$ pnpm test:e2e [t1");
    const t2 = text.lastIndexOf("$ pnpm test:e2e [t2");
    assert.ok(t1 < text.indexOf("one-a") && text.indexOf("one-a") < t2);
    assert.ok(t2 < text.indexOf("two-a"));
    // Switching to t2 prints whole lines only; the partial one waits.
    assert.match(text, /two-a\n$/);
    // t2 is now current, so the next poll prints the rest of its line.
    assert.equal(plain(v.poll()), "partial");
    // A status line breaks the partial line rather than joining it.
    const next = plain(
      v.handle({
        kind: "wait",
        at,
        requestId: "t3",
        reason: "behind t1 (FIFO)",
      }),
    );
    assert.match(next, /^\n\d\d:\d\d:\d\d ◌ t3 waiting: behind t1 \(FIFO\)\n$/);
  });

  it("holds a partial line from a non-current source until it is whole", () => {
    const d = dir();
    const v = new TesterView();
    v.handle(execStart(d, "t1"));
    v.handle(execStart(d, "t2")); // t2 is current
    appendFileSync(join(d, "t1.log"), "half");
    appendFileSync(join(d, "t2.log"), "busy\n");
    const first = plain(v.poll());
    assert.ok(!first.includes("half"));
    appendFileSync(join(d, "t1.log"), " done\n");
    assert.match(plain(v.poll()), /\[t1 · \/repo\]\nhalf done\n/);
  });

  it("on replay, shows finished runs as summaries without their logs", () => {
    const d = dir();
    writeFileSync(join(d, "t1.log"), "old noisy output\n");
    const v = new TesterView();
    let out = v.handle(execStart(d), true);
    out += v.handle(
      {
        kind: "exec_end",
        at,
        requestId: "t1",
        status: "failed",
        durationMs: 1000,
        logPath: join(d, "t1.log"),
      },
      true,
    );
    out += v.poll();
    const text = plain(out);
    assert.ok(!text.includes("old noisy output"));
    assert.match(text, /■ t1 failed in 1\.0s/);
  });
});

describe("TextTail", () => {
  it("returns appended text and skips oversized backlogs", () => {
    const f = join(dir(), "out.log");
    const tail = new TextTail(f);
    assert.equal(tail.read(), "");
    writeFileSync(f, "a\n");
    assert.equal(tail.read(), "a\n");
    appendFileSync(f, "x".repeat(300 * 1024));
    const big = plain(tail.read());
    assert.match(big, /^\[… \d+ KB of output skipped\]\n/);
    assert.equal(big.split("\n")[1].length, 256 * 1024);
  });
});

describe("tester-viewer under plain node", () => {
  it("shows output of calls that finished just before it started", async () => {
    const d = dir();
    const now = Date.now();
    const log = join(d, "t1.log");
    writeFileSync(log, "  ✓ login\n");
    const stream = join(d, "consult-1.ndjson");
    writeFileSync(
      stream,
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta: "uses port 3000\n",
        },
      }) + "\n",
    );
    const events: FeedEvent[] = [
      {
        kind: "llm_start",
        at: now,
        callId: "consult-1",
        purpose: "consult",
        requestId: "t1",
        model: "m",
        subject: "classify",
        streamPath: stream,
      },
      {
        kind: "llm_end",
        at: now,
        callId: "consult-1",
        ok: true,
        durationMs: 5,
      },
      { ...execStart(d), at: now, logPath: log },
      {
        kind: "exec_end",
        at: now,
        requestId: "t1",
        status: "passed",
        durationMs: 5,
        logPath: log,
      },
    ];
    writeFileSync(
      join(d, "events.ndjson"),
      events.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    const text = plain(await runViewer(d));
    assert.match(text, /uses port 3000/);
    assert.match(text, /✓ login/);
  });

  it("renders the feed and exits after its pi process dies", async () => {
    const d = dir();
    mkdirSync(d, { recursive: true });
    const log = join(d, "t1.log");
    writeFileSync(log, "hello from the test\n");
    const events: FeedEvent[] = [
      {
        kind: "request",
        at,
        requestId: "t1",
        requester: "b",
        test: "echo hi",
        cwd: "/",
      },
      execStart(d),
    ];
    writeFileSync(
      join(d, "events.ndjson"),
      events.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    const text = plain(await runViewer(d));
    assert.match(text, /● t1 queued by b: echo hi/);
    assert.match(
      text,
      /\$ pnpm test:e2e \[t1 · \/repo\]\nhello from the test\n/,
    );
    assert.match(text, /pi session ended/);
  });
});

/** Run the viewer under plain node until its stand-in pi process exits. */
async function runViewer(d: string): Promise<string> {
  const owner = spawn("sleep", ["1"]);
  const script = fileURLToPath(
    new URL("../test-coordinator/tester-viewer.ts", import.meta.url),
  );
  const viewer = spawn("node", [script, d, String(owner.pid), "label"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  viewer.stdout.on("data", (c: Buffer) => {
    stdout += c.toString();
    // Not a TTY: waitForQuit only times out, so stop once the end shows.
    if (stdout.includes("pi session ended")) viewer.kill();
  });
  viewer.stderr.on("data", (c: Buffer) => {
    stderr += c.toString();
  });
  await new Promise((resolve) => viewer.on("close", resolve));
  assert.equal(stderr, "");
  return stdout;
}
