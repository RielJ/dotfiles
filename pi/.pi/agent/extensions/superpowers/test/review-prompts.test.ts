import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildSynthesisMessage,
  parseSoloFlag,
  pickReviewers,
  REVIEWER_PROMPT_A,
  REVIEWER_PROMPT_B,
  type ReviewResult,
} from "../_review-prompts.ts";

const results: ReviewResult[] = [
  { key: "A", label: "Opus 5.5", file: "/tmp/review-a.md", status: "done" },
  { key: "B", label: "GPT 5.6 Sol", file: "/tmp/review-b.md", status: "error" },
];

describe("reviewer prompts", () => {
  for (const [name, prompt] of [
    ["A", REVIEWER_PROMPT_A],
    ["B", REVIEWER_PROMPT_B],
  ] as const) {
    it(`prompt ${name} keeps the output-file contract`, () => {
      assert.match(prompt, /CRITICAL OUTPUT INSTRUCTION/);
      assert.match(prompt, /Do NOT modify any repository files/);
      assert.match(prompt, /### Verdict/);
    });

    it(`prompt ${name} requires a run for every blocking issue`, () => {
      assert.match(prompt, /A finding survives only when a run proves it/);
      assert.match(prompt, /max 12 tool calls/);
      assert.match(prompt, /Command you ran:/);
      assert.match(prompt, /Output it printed:/);
      assert.match(prompt, /Output the intent requires:/);
      assert.match(prompt, /### Unproven suspicions/);
      assert.doesNotMatch(prompt, /How to show it fails/);
      assert.doesNotMatch(prompt, /max 5 tool calls/);
    });

    it(`prompt ${name} keeps repro scripts out of the repository`, () => {
      assert.match(prompt, /scratch folder next to your output file/);
      assert.match(prompt, /timeout of 60 seconds or less/);
    });
  }
});

describe("buildSynthesisMessage", () => {
  const message = buildSynthesisMessage("auth", results, "FOLLOWUP-HINT");

  it("lists every review, marking failures", () => {
    assert.match(
      message,
      /## Review A \(Opus 5\.5\)\nFull review written to: \/tmp\/review-a\.md/,
    );
    assert.match(
      message,
      /## Review B \(GPT 5\.6 Sol\)\n⚠️ Failed to generate\./,
    );
    assert.match(message, /\*\*Focus:\*\* auth/);
  });

  it("tells the main agent to rerun findings and account for drops", () => {
    assert.match(message, /Rerun each finding's command yourself/);
    assert.match(message, /\*\*Dropped\*\*/);
    assert.doesNotMatch(message, /Check each reported issue against the code/);
  });

  it("ends with the follow-up hint and a verdict step", () => {
    assert.ok(message.endsWith("FOLLOWUP-HINT"));
    assert.match(message, /Verdict/);
  });

  it("drops the consensus steps for a single review", () => {
    const solo = buildSynthesisMessage("auth", results.slice(0, 1), "HINT");
    assert.match(solo, /## Review A \(Opus 5\.5\)/);
    assert.doesNotMatch(solo, /Consensus blockers|MULTIPLE reviewers|1 models/);
    assert.match(solo, /Rerun each finding's command yourself/);
    assert.match(solo, /\*\*Dropped\*\*/);
    assert.ok(solo.endsWith("HINT"));
  });
});

describe("parseSoloFlag", () => {
  it("is off by default", () => {
    assert.deepEqual(parseSoloFlag("the auth middleware"), {
      solo: false,
      rest: "the auth middleware",
    });
  });

  it("strips --solo anywhere and keeps other flags", () => {
    assert.deepEqual(parseSoloFlag("--solo --pr auth"), {
      solo: true,
      rest: "--pr auth",
    });
    assert.deepEqual(parseSoloFlag("auth --solo"), {
      solo: true,
      rest: "auth",
    });
  });

  it("does not match words that only contain solo", () => {
    assert.equal(parseSoloFlag("--solos console").solo, false);
  });
});

describe("pickReviewers", () => {
  const all = [{ key: "A" }, { key: "B" }, { key: "C" }, { key: "D" }];

  it("keeps all four by default", () => {
    assert.deepEqual(
      pickReviewers(all, false).map((r) => r.key),
      ["A", "B", "C", "D"],
    );
  });

  it("keeps only reviewer A when solo", () => {
    assert.deepEqual(
      pickReviewers(all, true).map((r) => r.key),
      ["A"],
    );
  });
});
