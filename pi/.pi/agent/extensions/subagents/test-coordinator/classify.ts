/**
 * Match a resolved command chain against the conflict rules. Pure: no I/O.
 *
 * Token patterns ("vitest --project integration"): the first word must be
 * the command's program (basename), the rest must appear in order among its
 * arguments. "/regex/" patterns test the whole segment text.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";

import { type ResolvedChain, type Segment, tokenize } from "./resolve.ts";
import type { TestRules } from "./rules.ts";

export type Match = { group: string; pattern: string; segment: string };

export type Classification = {
  /** conflict: matched a group; safe: every segment is known-safe; unmatched: ask the consult. */
  kind: "conflict" | "safe" | "unmatched";
  groups: string[];
  matches: Match[];
  opaque: boolean;
};

function regexPattern(pattern: string): RegExp | null {
  if (pattern.length > 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
    return new RegExp(pattern.slice(1, -1), "i");
  }
  return null;
}

export function patternMatches(pattern: string, words: string[]): boolean {
  if (!words.length) return false;
  const re = regexPattern(pattern);
  if (re) return re.test(words.join(" "));
  const want = tokenize(pattern);
  if (!want.length) return false;
  if (basename(words[0]) !== want[0]) return false;
  let i = 1;
  for (const word of words.slice(1)) {
    if (i < want.length && word === want[i]) i++;
  }
  return i === want.length;
}

export function globToRegExp(glob: string): RegExp {
  const body = glob
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${body}$`, "i");
}

function configFileMatches(glob: string, words: string[]): boolean {
  const re = globToRegExp(glob);
  return words.slice(1).some((w) => {
    const value = w.includes("=") ? w.slice(w.indexOf("=") + 1) : w;
    return re.test(basename(value));
  });
}

export function classifyChain(
  chain: ResolvedChain,
  rules: TestRules,
): Classification {
  const matches: Match[] = [];
  const groups = new Set<string>();
  let allSafe = chain.segments.length > 0;
  for (const segment of chain.segments) {
    const text = segment.words.join(" ");
    let matchedGroup = false;
    for (const [group, rule] of Object.entries(rules.groups)) {
      const hit =
        rule.commands.find((p) => patternMatches(p, segment.words)) ??
        rule.configFiles.find((g) => configFileMatches(g, segment.words));
      if (hit) {
        groups.add(group);
        matches.push({ group, pattern: hit, segment: text });
        matchedGroup = true;
      }
    }
    if (
      matchedGroup ||
      !rules.safe.some((p) => patternMatches(p, segment.words))
    ) {
      allSafe = false;
    }
  }
  const sorted = [...groups].sort();
  let kind: Classification["kind"] = "unmatched";
  if (sorted.length) kind = "conflict";
  else if (allSafe && !chain.opaque) kind = "safe";
  return { kind, groups: sorted, matches, opaque: chain.opaque };
}

/** Hash of every package.json script body the chain went through. */
export function scriptsHash(chain: ResolvedChain): string {
  const h = createHash("sha256");
  for (const s of chain.scripts)
    h.update(`${s.packageJson}\0${s.name}\0${s.body}\0`);
  return h.digest("hex").slice(0, 16);
}

/** Does this chain run a test at all? Used to decide which durations to record. */
export function isTestChain(chain: ResolvedChain, rules: TestRules): boolean {
  if (chain.scripts.some((s) => /test|spec|e2e/i.test(s.name))) return true;
  return chain.segments.some((seg: Segment) =>
    rules.testRunners.some((p) => patternMatches(p, seg.words)),
  );
}

/**
 * Duration key for a direct run: only the test-runner segments, so
 * `cat x | head; vitest run a.test.ts | grep FAIL` and `vitest run a.test.ts`
 * share history. Falls back to the whole chain when no segment matches.
 */
export function testKey(chain: ResolvedChain, rules: TestRules): string {
  const tests = chain.segments.filter((seg: Segment) =>
    rules.testRunners.some((p) => patternMatches(p, seg.words)),
  );
  return (tests.length ? tests : chain.segments)
    .map((s) => s.words.join(" "))
    .join(" && ");
}

/**
 * Long-running: a recorded duration over the threshold, or, with no
 * history, a script name matching the name heuristic.
 */
export function isLongRunning(
  chain: ResolvedChain,
  rules: TestRules,
  recordedMs: number | undefined,
): boolean {
  if (recordedMs !== undefined)
    return recordedMs > rules.longRunning.seconds * 1000;
  return chain.scripts.some((s) =>
    rules.longRunning.nameHeuristic.test(s.name),
  );
}
