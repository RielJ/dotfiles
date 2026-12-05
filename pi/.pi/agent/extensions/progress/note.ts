import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const TOOL_NAME = "progress_update";
export const CUSTOM_TYPE = "progress-note";

/** Cap on one note. Long enough for goal, decisions and next steps; short enough to restore every time. */
export const NOTE_CHARS_MAX = 6000;

const HEADER = [
  "[Progress note] Your own working notes, saved with progress_update before the last compaction.",
  'Resume from "Current step" and "Next". A progress_update later in the conversation supersedes this note.',
].join(" ");

export type NoteCheck =
  | { ok: true; note: string }
  | { ok: false; reason: string };

/** The same rule decides whether the tool saves a note and whether a call in history counts as one. */
export function checkNote(value: unknown): NoteCheck {
  if (typeof value !== "string")
    return { ok: false, reason: "note must be a string" };
  const note = value.trim();
  if (!note) return { ok: false, reason: "note is empty" };
  if (note.length > NOTE_CHARS_MAX)
    return {
      ok: false,
      reason: `note is ${note.length} chars; the limit is ${NOTE_CHARS_MAX}. Drop finished detail and keep decisions, current step and next steps.`,
    };
  return { ok: true, note };
}

/** The newest valid progress_update note in these entries, oldest-to-newest order assumed. */
export function latestNote(entries: readonly SessionEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "assistant" || !Array.isArray(message.content))
      continue;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const part = message.content[j];
      if (part.type !== "toolCall" || part.name !== TOOL_NAME) continue;
      const args: unknown = part.arguments;
      const check = checkNote(
        args && typeof args === "object" && "note" in args
          ? args.note
          : undefined,
      );
      if (check.ok) return check.note;
    }
  }
  return undefined;
}

/**
 * The note to restore after the latest compaction: the newest note the
 * compaction summarized away. Undefined when there is no compaction, no such
 * note, or a newer note sits in the part the compaction kept (it is still in
 * context). Both regions are fixed once the compaction happens, so the result
 * only changes at the next compaction and the prompt cache stays valid.
 */
export function progressNote(
  branch: readonly SessionEntry[],
): string | undefined {
  let at = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i].type === "compaction") {
      at = i;
      break;
    }
  }
  if (at < 0) return undefined;
  const compaction = branch[at];
  if (compaction.type !== "compaction") return undefined;
  const found = branch.findIndex((e) => e.id === compaction.firstKeptEntryId);
  const firstKept = found >= 0 && found < at ? found : at;
  if (latestNote(branch.slice(firstKept, at))) return undefined;
  const note = latestNote(branch.slice(0, firstKept));
  return note ? `${HEADER}\n\n${note}` : undefined;
}

/** Insert the note right after the compaction summary, once. Returns the same array when nothing changes. */
export function withProgressNote(
  messages: AgentMessage[],
  text: string,
): AgentMessage[] {
  let at = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "custom" && m.customType === CUSTOM_TYPE) return messages;
    if (m.role === "compactionSummary") {
      at = i;
      break;
    }
  }
  if (at < 0) return messages;
  const summary = messages[at];
  const injected: AgentMessage = {
    role: "custom",
    customType: CUSTOM_TYPE,
    content: text,
    display: false,
    timestamp: summary.role === "compactionSummary" ? summary.timestamp : 0,
  };
  return [...messages.slice(0, at + 1), injected, ...messages.slice(at + 1)];
}
