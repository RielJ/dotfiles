import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { AdviceQueue, appendAdvice } from "../advice.ts";
import { decide } from "../policy.ts";

describe("decide with advisory findings", () => {
  test("advice alone allows and carries the notes", () => {
    const d = decide([{ hard: false, advise: true, reason: "use ffgrep" }]);
    assert.deepEqual(d, { action: "allow", advice: ["use ffgrep"] });
  });
  test("advice never turns an allow into an ask or block", () => {
    const d = decide([
      { hard: false, advise: true, reason: "a" },
      { hard: false, advise: true, reason: "a" },
    ]);
    assert.equal(d.action, "allow");
    assert.deepEqual(d.advice, ["a"]);
  });
  test("ask and block keep their reasons, advice rides along", () => {
    const d = decide([
      { hard: false, advise: true, reason: "note" },
      { hard: false, reason: "risky" },
    ]);
    assert.deepEqual(d, {
      action: "ask",
      reasons: ["risky"],
      advice: ["note"],
    });
    assert.equal(decide([{ hard: true, reason: "never" }]).advice, undefined);
  });
});

describe("advice queue", () => {
  test("take returns the notes once", () => {
    const q = new AdviceQueue();
    q.add("t1", ["note"]);
    assert.deepEqual(q.take("t1"), ["note"]);
    assert.equal(q.take("t1"), undefined);
  });
  test("empty advice is not stored; clear drops leftovers", () => {
    const q = new AdviceQueue();
    q.add("t1", []);
    q.add("t2", ["x"]);
    q.clear();
    assert.equal(q.take("t1"), undefined);
    assert.equal(q.take("t2"), undefined);
  });
  test("appendAdvice keeps the result and adds one text block", () => {
    const content = [{ type: "text" as const, text: "out" }];
    const next = appendAdvice(content, ["use ffgrep", "use fffind"]);
    assert.equal(next.length, 2);
    assert.deepEqual(next[0], content[0]);
    assert.equal(content.length, 1, "input not mutated");
    const last = next[1];
    assert.ok(last?.type === "text");
    assert.match(last.text, /damage-control note/);
    assert.match(last.text, /- use ffgrep\n- use fffind/);
  });
});
