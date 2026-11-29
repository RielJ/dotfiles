import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SUBAGENT_REPORT_RULES,
  buildSubagentTaskMessage,
} from "../task-prompt.ts";
import { WORKER_CONTRACT } from "../worker-contract.ts";

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("subagent task prompt", () => {
  it("places skills before the task and report rules after the summary", () => {
    const message = buildSubagentTaskMessage({
      task: "Fix the parser",
      role: "You are a reviewer.",
      modeHint: "Work autonomously.",
      skillBlock: '<skill name="tdd">Write a failing test.</skill>',
      context: "The parser rejects dates.",
      summaryInstruction: "Summarize the turn.",
      inheritsConversationContext: false,
    });

    const order = [
      WORKER_CONTRACT,
      "You are a reviewer.",
      "Work autonomously.",
      "## Skills selected by orchestrator",
      "Fix the parser",
      "## Curated context from orchestrator",
      "Summarize the turn.",
      SUBAGENT_REPORT_RULES,
    ].map((part) => message.indexOf(part));
    assert.ok(
      order.every((index) => index >= 0),
      message,
    );
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
  });

  it("adds report rules to forked tasks without wrapper text", () => {
    const message = buildSubagentTaskMessage({
      task: "Check the result",
      modeHint: "Unused in a fork.",
      summaryInstruction: "Unused in a fork.",
      inheritsConversationContext: true,
    });

    assert.equal(
      message,
      `${WORKER_CONTRACT}\n\nCheck the result\n\n${SUBAGENT_REPORT_RULES}`,
    );
  });

  for (const inheritsConversationContext of [false, true]) {
    it(`injects the worker contract exactly once (fork=${inheritsConversationContext})`, () => {
      const message = buildSubagentTaskMessage({
        task: "Do it",
        role: "Role.",
        inheritsConversationContext,
      });
      assert.ok(message.startsWith(WORKER_CONTRACT), message);
      assert.equal(count(message, "## Worker contract"), 1);
    });
  }

  it("states the bar, evidence and git rules", () => {
    assert.match(WORKER_CONTRACT, /whole bar/);
    assert.match(WORKER_CONTRACT, /evidence/i);
    assert.match(WORKER_CONTRACT, /force push/i);
    assert.match(WORKER_CONTRACT, /parallel calls/);
    assert.match(WORKER_CONTRACT, /not with python, node, perl or sed scripts/);
    assert.match(WORKER_CONTRACT, /commit or push/i);
    assert.match(WORKER_CONTRACT, /including --force-with-lease/);
  });
});
