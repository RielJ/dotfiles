import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  ensureTesterWindow,
  eventsPath,
  feedsRoot,
  pruneFeeds,
  TesterFeed,
  type TmuxRunner,
} from "../test-coordinator/feed.ts";

const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "tc-feed-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Fake tmux: records calls; `windows` is what list-windows reports. */
function fakeTmux(windows: string[] | "no-session") {
  const calls: string[][] = [];
  const run: TmuxRunner = (args) => {
    calls.push(args);
    if (args[0] === "list-windows") {
      if (windows === "no-session") throw new Error("no session");
      return windows.join("\n");
    }
    if (args[0] === "new-window")
      windows = [
        ...(windows === "no-session" ? [] : windows),
        args[args.indexOf("-n") + 1],
      ];
    return "";
  };
  return { run, calls, verbs: () => calls.map((c) => c[0]) };
}

const winOpts = {
  window: "_tester-42",
  feedDir: "/tmp/feed/42",
  ownerPid: 42,
  cwd: "/",
  label: "test coordinator",
};

describe("ensureTesterWindow", () => {
  it("does nothing outside tmux", () => {
    const t = fakeTmux([]);
    assert.equal(ensureTesterWindow(winOpts, t.run, {}), false);
    assert.equal(t.calls.length, 0);
  });

  it("opens the viewer as a direct exec, then drops the placeholder", () => {
    const t = fakeTmux(["_idle"]);
    assert.equal(ensureTesterWindow(winOpts, t.run, { TMUX: "1" }), true);
    assert.deepEqual(t.verbs(), ["list-windows", "new-window", "kill-window"]);
    const nw = t.calls[1];
    assert.equal(nw[nw.indexOf("-n") + 1], "_tester-42");
    assert.match(nw.at(-4) ?? "", /tester-viewer\.ts$/);
    assert.deepEqual(nw.slice(-3), ["/tmp/feed/42", "42", "test coordinator"]);
  });

  it("is a no-op when the window is already open", () => {
    const t = fakeTmux(["builder-1", "_tester-42"]);
    assert.equal(ensureTesterWindow(winOpts, t.run, { TMUX: "1" }), true);
    assert.deepEqual(t.verbs(), ["list-windows"]);
  });

  it("creates the pool session when missing", () => {
    const t = fakeTmux("no-session");
    assert.equal(ensureTesterWindow(winOpts, t.run, { TMUX: "1" }), true);
    assert.deepEqual(t.verbs().slice(0, 2), ["list-windows", "new-session"]);
    assert.ok(t.verbs().includes("new-window"));
  });

  it("reports false instead of throwing when tmux fails", () => {
    const run: TmuxRunner = (args) => {
      if (args[0] === "list-windows") return "";
      throw new Error("tmux broke");
    };
    assert.equal(ensureTesterWindow(winOpts, run, { TMUX: "1" }), false);
  });
});

/** A feed that can never reach the real tmux server. */
const offlineFeed = () =>
  new TesterFeed({
    stateRoot: dir(),
    cwd: "/",
    ownerPid: 7,
    tmux: fakeTmux([]).run,
    env: {},
  });

describe("TesterFeed", () => {
  it("appends events with a timestamp; only starts open the window", () => {
    const t = fakeTmux([]);
    const feed = new TesterFeed({
      stateRoot: dir(),
      cwd: "/",
      ownerPid: 7,
      tmux: t.run,
      env: { TMUX: "1" },
      now: () => 1000,
    });
    feed.emit({ kind: "wait", requestId: "t1", reason: "behind t0 (FIFO)" });
    assert.equal(t.calls.length, 0);
    feed.emit({
      kind: "request",
      requestId: "t1",
      requester: "builder",
      test: "pnpm e2e",
      cwd: "/",
    });
    assert.ok(t.verbs().includes("new-window"));
    assert.equal(feed.window, "_tester-7");
    const lines = readFileSync(eventsPath(feed.dir), "utf8").trim().split("\n");
    assert.deepEqual(
      lines.map((l) => JSON.parse(l)),
      [
        { kind: "wait", requestId: "t1", reason: "behind t0 (FIFO)", at: 1000 },
        {
          kind: "request",
          requestId: "t1",
          requester: "builder",
          test: "pnpm e2e",
          cwd: "/",
          at: 1000,
        },
      ],
    );
  });

  it("gives each LLM call a unique stream file inside the feed dir", () => {
    const feed = offlineFeed();
    const a = feed.newLlmCall("consult");
    const b = feed.newLlmCall("consult");
    assert.notEqual(a.callId, b.callId);
    assert.ok(a.streamPath.startsWith(feed.dir));
    assert.match(a.callId, /^consult-/);
  });

  const events = (feed: TesterFeed) =>
    readFileSync(eventsPath(feed.dir), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  it("watch() frames a labelled call with llm_start/llm_end and its stream path", async () => {
    const feed = offlineFeed();
    let gotStream: string | undefined;
    const run = feed.watch(async (input) => {
      gotStream = input.streamPath;
      return "verdict";
    });
    const text = await run({
      task: "t",
      systemPrompt: "s",
      cwd: "/",
      timeoutMs: 1000,
      activity: { purpose: "consult", requestId: "t1", subject: "classify x" },
    });
    assert.equal(text, "verdict");
    const [start, end] = events(feed);
    assert.equal(start.kind, "llm_start");
    assert.equal(start.requestId, "t1");
    assert.equal(start.streamPath, gotStream);
    assert.ok(start.model);
    assert.deepEqual(
      { kind: end.kind, callId: end.callId, ok: end.ok },
      { kind: "llm_end", callId: start.callId, ok: true },
    );
  });

  it("watch() reports a failed call and rethrows", async () => {
    const feed = offlineFeed();
    const run = feed.watch(async () => {
      throw new Error("model said no");
    });
    await assert.rejects(
      run({
        task: "t",
        systemPrompt: "s",
        cwd: "/",
        timeoutMs: 1000,
        activity: { purpose: "draft", subject: "draft" },
      }),
      /model said no/,
    );
    const [, end] = events(feed);
    assert.equal(end.ok, false);
    assert.match(end.detail, /model said no/);
  });

  it("watch() passes unlabelled calls through untouched", async () => {
    const feed = offlineFeed();
    const run = feed.watch(async (input) => String(input.streamPath));
    assert.equal(
      await run({ task: "t", systemPrompt: "s", cwd: "/", timeoutMs: 1 }),
      "undefined",
    );
    assert.equal(existsSync(eventsPath(feed.dir)), false);
  });
});

describe("pruneFeeds", () => {
  it("removes directories of dead pids only", () => {
    const root = feedsRoot(dir());
    for (const name of ["11", "22", "notes"])
      mkdirSync(join(root, name), { recursive: true });
    pruneFeeds(root, (pid) => pid === 11);
    assert.ok(existsSync(join(root, "11")));
    assert.ok(!existsSync(join(root, "22")));
    assert.ok(existsSync(join(root, "notes")));
  });
});
