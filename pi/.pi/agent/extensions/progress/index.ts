/**
 * Progress
 *
 * Compaction summaries keep what happened, not where the agent was going: the
 * current step, the decisions behind it and what comes next. This extension
 * gives the agent a progress_update tool to write that down as one short note,
 * and restores the newest note right after the compaction summary when a
 * compaction summarizes it away.
 *
 * The note lives in the session itself (the tool call's arguments), so it
 * follows branches, survives resume and needs no file per session. Before the
 * first compaction it changes nothing in the prompt.
 *
 * Environment variables:
 *   PI_PROGRESS_DISABLE — set to any value to turn the extension off
 *
 * Command:
 *   /progress — show the newest note and whether it is being restored
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";

import {
  checkNote,
  latestNote,
  NOTE_CHARS_MAX,
  progressNote,
  TOOL_NAME,
  withProgressNote,
} from "./note.ts";

export default function progressExtension(pi: ExtensionAPI) {
  if (process.env.PI_PROGRESS_DISABLE) return;

  pi.registerTool({
    name: TOOL_NAME,
    label: "Progress",
    description: `Save your working notes for the current task as one note (replaces the previous one). After a compaction the newest note is restored right after the summary. Max ${NOTE_CHARS_MAX} chars.`,
    promptSnippet:
      "progress_update: save goal, decisions, current step and next steps so they survive compaction",
    promptGuidelines: [
      "On multi-step work likely to outlast a compaction (long builds, many tool calls), call progress_update after each finished step or decision. Skip it for short tasks.",
      "Rewrite the whole progress note each time: Goal, Decisions (with why), Done, Current step, Next, Open questions. Use file paths, ids and commands rather than prose.",
    ],
    parameters: Type.Object({
      note: Type.String({
        description: `The full note in Markdown, under ${NOTE_CHARS_MAX} characters. Replaces the previous note.`,
      }),
    }),
    async execute(_id, params) {
      const check = checkNote(params.note);
      if (!check.ok) throw new Error(check.reason);
      return {
        content: [
          {
            type: "text" as const,
            text: `Saved progress note (${check.note.length} chars).`,
          },
        ],
        details: { chars: check.note.length },
      };
    },
  });

  pi.on("context", (event, ctx) => {
    const text = progressNote(ctx.sessionManager.getBranch());
    if (!text) return;
    const messages = withProgressNote(event.messages, text);
    if (messages !== event.messages) return { messages };
  });

  pi.registerCommand("progress", {
    description: "Show the newest progress note and whether it is restored",
    handler: async (_args, ctx) => {
      const branch = ctx.sessionManager.getBranch();
      const note = latestNote(branch);
      if (!note) {
        ctx.ui.notify("No progress note in this session yet.", "info");
        return;
      }
      const restored = progressNote(branch)
        ? "Restored after the latest compaction."
        : "Not restored: no compaction yet, or a newer note is still in context.";
      ctx.ui.notify(`${restored}\n\n${note}`, "info");
    },
  });
}
