/**
 * skill-visibility: leave rarely used skills out of the model's skills catalog.
 *
 * The catalog is sent on every request (~8k tokens with all installed skills).
 * Skills listed in hidden-skills.json get disableModelInvocation set before each
 * agent run, so pi drops them from the prompt; /skill:name still expands them,
 * and subagent `skills` injection still finds them. No SKILL.md is edited, so
 * skills installed by npm packages or ~/.agents stay untouched on update.
 *
 * /skill-visibility lists what is hidden and which policy names match nothing.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { applyPolicy, parsePolicy, type PolicyParseResult } from "./policy.ts";

const POLICY_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "hidden-skills.json",
);

function loadPolicy(): PolicyParseResult {
  try {
    return parsePolicy(readFileSync(POLICY_PATH, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `cannot read ${POLICY_PATH}: ${message}` };
  }
}

export default function skillVisibility(pi: ExtensionAPI): void {
  let policy = loadPolicy();
  let warned = false;

  pi.on("session_start", (_event, ctx) => {
    policy = loadPolicy();
    warned = false;
    if (!policy.ok) {
      warned = true;
      ctx.ui.notify(`skill-visibility: ${policy.error}`, "warning");
    }
  });

  pi.on("before_agent_start", (event) => {
    if (!policy.ok) return undefined;
    applyPolicy(event.systemPromptOptions?.skills ?? [], policy.policy);
    return undefined;
  });

  pi.registerCommand("skill-visibility", {
    description:
      "List skills hidden from the model's catalog by hidden-skills.json",
    handler: async (_args, ctx) => {
      if (!policy.ok) {
        if (!warned)
          ctx.ui.notify(`skill-visibility: ${policy.error}`, "warning");
        return;
      }
      const skills = ctx.getSystemPromptOptions().skills ?? [];
      const { unknown } = applyPolicy(skills, policy.policy);
      const byPolicy = skills
        .filter((s) => policy.ok && policy.policy.hidden.has(s.name))
        .map((s) => s.name)
        .sort();
      const byFrontmatter = skills
        .filter((s) => s.disableModelInvocation && !byPolicy.includes(s.name))
        .map((s) => s.name)
        .sort();
      const visible = skills.filter((s) => !s.disableModelInvocation).length;
      const lines = [
        `Visible to the model: ${visible} of ${skills.length} skills. Hidden ones still load with /skill:name.`,
        `Hidden by ${POLICY_PATH} (${byPolicy.length}): ${byPolicy.join(", ") || "none"}`,
        `Hidden by frontmatter (${byFrontmatter.length}): ${byFrontmatter.join(", ") || "none"}`,
      ];
      if (unknown.length > 0) {
        lines.push(`Policy names with no loaded skill: ${unknown.join(", ")}`);
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
