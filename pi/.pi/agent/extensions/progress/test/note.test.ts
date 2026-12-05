import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import {
  checkNote,
  CUSTOM_TYPE,
  latestNote,
  NOTE_CHARS_MAX,
  progressNote,
  TOOL_NAME,
  withProgressNote,
} from "../note.ts";

let n = 0;
const base = () => ({
  id: `e${++n}`,
  parentId: null,
  timestamp: "2026-01-01T00:00:00.000Z",
});

function user(text: string): SessionEntry {
  return {
    type: "message",
    ...base(),
    message: { role: "user", content: text, timestamp: n },
  };
}

function update(args: unknown, name = TOOL_NAME): SessionEntry {
  return {
    type: "message",
    ...base(),
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "saving" },
        // Cast on purpose: history can hold malformed args the type does not allow.
        { type: "toolCall", id: `call${n}`, name, arguments: args as never },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: n,
    },
  };
}

function compaction(firstKeptEntryId: string): SessionEntry {
  return {
    type: "compaction",
    ...base(),
    summary: "summary",
    firstKeptEntryId,
    tokensBefore: 1000,
  };
}

describe("checkNote", () => {
  it("trims and accepts a note", () => {
    assert.deepEqual(checkNote("  Goal: x \n"), { ok: true, note: "Goal: x" });
  });
  it("rejects empty, non-string and oversized notes", () => {
    assert.equal(checkNote("   ").ok, false);
    assert.equal(checkNote(42).ok, false);
    assert.equal(checkNote(undefined).ok, false);
    const big = checkNote("x".repeat(NOTE_CHARS_MAX + 1));
    assert.equal(big.ok, false);
    assert.match(big.ok ? "" : big.reason, /limit is 6000/);
    assert.equal(checkNote("x".repeat(NOTE_CHARS_MAX)).ok, true);
  });
});

describe("latestNote", () => {
  it("returns the newest valid note and skips other tools and bad args", () => {
    const entries = [
      update({ note: "old" }),
      user("hi"),
      update({ note: "new" }),
      update({ path: "x" }, "read"),
      update({ note: "" }),
      update(null),
    ];
    assert.equal(latestNote(entries), "new");
  });
  it("is undefined with no note", () => {
    assert.equal(latestNote([user("hi")]), undefined);
  });
});

describe("progressNote", () => {
  it("is undefined before the first compaction", () => {
    assert.equal(progressNote([update({ note: "n1" }), user("go")]), undefined);
  });

  it("restores the newest note the compaction summarized away", () => {
    const kept = user("kept");
    const branch = [
      update({ note: "n1" }),
      update({ note: "n2" }),
      kept,
      compaction(kept.id),
    ];
    const text = progressNote(branch);
    assert.ok(text);
    assert.match(text, /^\[Progress note\]/);
    assert.ok(text.endsWith("\n\nn2"));
    assert.ok(!text.includes("n1"));
  });

  it("restores nothing when a newer note is still in the kept part", () => {
    const kept = user("kept");
    const branch = [
      update({ note: "n1" }),
      kept,
      update({ note: "n2" }),
      compaction(kept.id),
    ];
    assert.equal(progressNote(branch), undefined);
  });

  it("ignores notes written after the compaction (they are in context)", () => {
    const kept = user("kept");
    const branch = [
      update({ note: "n1" }),
      kept,
      compaction(kept.id),
      update({ note: "n2" }),
    ];
    assert.match(progressNote(branch) ?? "", /n1$/);
  });

  it("uses only the latest compaction and carries a note across two", () => {
    const k1 = user("k1");
    const k2 = user("k2");
    const branch = [
      update({ note: "n1" }),
      k1,
      compaction(k1.id),
      user("more"),
      k2,
      compaction(k2.id),
    ];
    // n1 sits before k2, so the second compaction summarized it (again).
    assert.match(progressNote(branch) ?? "", /n1$/);
  });

  it("treats an unknown firstKeptEntryId as everything summarized", () => {
    const branch = [update({ note: "n1" }), user("x"), compaction("missing")];
    assert.match(progressNote(branch) ?? "", /n1$/);
  });
});

describe("withProgressNote", () => {
  const summary: AgentMessage = {
    role: "compactionSummary",
    summary: "s",
    tokensBefore: 1,
    timestamp: 7,
  };
  const recent: AgentMessage = { role: "user", content: "r", timestamp: 8 };

  it("inserts right after the summary with the summary's timestamp", () => {
    const out = withProgressNote([summary, recent], "NOTE");
    assert.equal(out.length, 3);
    const injected = out[1];
    assert.equal(injected.role, "custom");
    assert.ok(injected.role === "custom");
    assert.equal(injected.customType, CUSTOM_TYPE);
    assert.equal(injected.content, "NOTE");
    assert.equal(injected.display, false);
    assert.equal(injected.timestamp, 7);
  });

  it("is idempotent and leaves messages without a summary alone", () => {
    const once = withProgressNote([summary, recent], "NOTE");
    assert.equal(withProgressNote(once, "NOTE"), once);
    const plain = [recent];
    assert.equal(withProgressNote(plain, "NOTE"), plain);
  });
});
