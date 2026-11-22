/**
 * Advisory notes: a rule with `advise: true` lets the call run, then appends its
 * reason to the tool result so the model sees the better way next time.
 * tool_call records the notes by call id; tool_result takes them once.
 */

type Block =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export class AdviceQueue {
  private readonly pending = new Map<string, string[]>();

  add(toolCallId: string, advice: string[] | undefined): void {
    if (advice?.length) this.pending.set(toolCallId, advice);
  }

  take(toolCallId: string): string[] | undefined {
    const advice = this.pending.get(toolCallId);
    this.pending.delete(toolCallId);
    return advice;
  }

  /** Drop notes for calls that never produced a result (blocked by another hook, aborted). */
  clear(): void {
    this.pending.clear();
  }
}

export function appendAdvice<T extends Block>(
  content: readonly T[],
  advice: string[],
): (T | { type: "text"; text: string })[] {
  const text = `\n[damage-control note]\n${advice.map((a) => `- ${a}`).join("\n")}`;
  return [...content, { type: "text", text }];
}
