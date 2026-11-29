import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
/**
 * Orchestrator tools for rule drafts (R27, R28). Registered only at depth 0.
 */
import { Type } from "@sinclair/typebox";

import {
  decideDraft,
  dryRunDraft,
  formatDryRun,
  readDraft,
} from "./rule-changes.ts";
import { readHistory } from "./store.ts";

export function registerRuleTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "test_rule_dryrun",
    label: "test_rule_dryrun",
    description:
      "Replay a proposed test-conflict rule change against recorded test requests. Returns every past request whose classification would change, plus the file diff. Call it before test_rule_decide.",
    promptSnippet:
      "Dry-run a proposed test-conflict rule against recorded requests before deciding on it.",
    promptGuidelines: [
      "When a test contention message proposes a rule, call test_rule_dryrun with its id, then test_rule_decide.",
    ],
    parameters: Type.Object({
      id: Type.String({
        description:
          "Draft id from the contention message, e.g. r-m1abc-1f2e3d.",
      }),
    }),
    async execute(_id, params) {
      const draft = readDraft(params.id);
      if (!draft)
        throw new Error(
          `No rule draft ${params.id}. Drafts are listed in /tests rules.`,
        );
      if (draft.status !== "pending")
        throw new Error(`Draft ${params.id} is already ${draft.status}.`);
      const dryRun = dryRunDraft(draft, readHistory());
      return {
        content: [{ type: "text", text: formatDryRun(draft, dryRun) }],
        details: {
          id: draft.id,
          checked: dryRun.checked,
          changed: dryRun.changed.length,
        },
      };
    },
  });

  pi.registerTool({
    name: "test_rule_decide",
    label: "test_rule_decide",
    description:
      "Approve or reject a proposed test-conflict rule change after test_rule_dryrun. Approving writes the rule file and logs the change; the user can undo it with /tests rules undo <id>.",
    promptSnippet:
      "Approve or reject a dry-run test-conflict rule draft, with a reason citing the dry run.",
    promptGuidelines: [
      "Approve a draft when the evidence shows a shared resource and the dry run changes only requests that really use it; reject it otherwise.",
      "The test_rule_decide reason must cite the dry-run result: how many requests change and whether those changes are wanted.",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "Draft id." }),
      decision: Type.Union([Type.Literal("approve"), Type.Literal("reject")]),
      reason: Type.String({ description: "Why, citing the dry-run result." }),
    }),
    async execute(_id, params) {
      const text = decideDraft(params.id, params.decision, params.reason);
      return {
        content: [{ type: "text", text }],
        details: { id: params.id, decision: params.decision },
      };
    },
  });
}
