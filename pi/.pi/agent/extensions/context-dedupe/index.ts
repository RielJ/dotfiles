/**
 * context-dedupe: load each AGENTS.md / CLAUDE.md once.
 *
 * pi skips a context file it has already loaded by comparing raw paths. The
 * global agent dir (~/.pi/agent) is a symlink into the dotfiles repo, so a
 * session started inside that repo loads the same AGENTS.md twice (~1.9k
 * tokens on every request). This drops any context file whose real path was
 * already loaded, keeping the first one (pi's own order: global, then
 * ancestors from the root down).
 *
 * pi rebuilds the system prompt from these options on every run, and the
 * result is the same on every run, so the prompt cache stays stable.
 */
import { realpathSync } from "node:fs";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Missing or unreadable: compare the raw path.
    return path;
  }
}

/** Removes later entries whose real path repeats an earlier one, in place. */
export function dedupeContextFiles(
  files: Array<{ path: string }>,
  resolve: (path: string) => string = realPath,
): number {
  const seen = new Set<string>();
  let removed = 0;
  for (let i = 0; i < files.length;) {
    const key = resolve(files[i].path);
    if (seen.has(key)) {
      files.splice(i, 1);
      removed++;
    } else {
      seen.add(key);
      i++;
    }
  }
  return removed;
}

export default function contextDedupe(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event) => {
    const files = event.systemPromptOptions?.contextFiles;
    if (files) dedupeContextFiles(files);
    return undefined;
  });
}
