/**
 * Resolve a shell command into the commands it really runs, following
 * package.json scripts (npm/pnpm/yarn/bun run <script>) recursively. The
 * coordinator and the child-side block share this, so they always agree.
 *
 * Turbo, nx and shell scripts are not followed; they mark the chain
 * `opaque` so the caller treats it as unknown.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";

import { resolveJustRecipe } from "./just-resolve.ts";

export const DEFAULT_RESOLVE_DEPTH = 5;

/** One concrete command: normalized words, wrappers and env assignments stripped. */
export type Segment = { words: string[]; cwd: string };

export type ScriptRef = {
  name: string;
  body: string;
  packageJson: string;
};

export type ResolvedChain = {
  segments: Segment[];
  scripts: ScriptRef[];
  /** Hit the depth cap, or ran something we cannot see into (turbo, nx, ./x.sh). */
  opaque: boolean;
};

/** Split on && || ; | and newlines, outside quotes. */
export function splitCommands(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i];
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[++i];
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      parts.push(current);
      current = "";
      i++;
      continue;
    }
    // `&` inside a redirection (2>&1, >&2, <&3, &>file, &>>file) is not a separator.
    if (
      ch === "&" &&
      (command[i - 1] === ">" ||
        command[i - 1] === "<" ||
        command[i + 1] === ">")
    ) {
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "&") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Shell-like word split with quote removal. No expansion. */
export function tokenize(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let has = false;
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i];
      } else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[++i];
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) words.push(current);
      current = "";
      has = false;
      continue;
    }
    current += ch;
    has = true;
  }
  if (has) words.push(current);
  return words;
}

/** A redirection operator, with or without its target attached: 2>&1, >/dev/null, &>log, <in, 2>. */
const REDIRECT = /^(\d*|&)(>>?|<)(&?[\w./-]*)$/;

/** Drop redirections; a bare operator (`>`, `2>`) also takes the next word, its target. */
export function stripRedirections(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const m = REDIRECT.exec(words[i]);
    if (!m) {
      out.push(words[i]);
      continue;
    }
    if (!m[3]) i++; // bare operator: skip its target
  }
  return out;
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PASSTHROUGH = new Set(["time", "nice", "nohup", "exec", "command"]);

/** Drop env assignments and wrappers that only launch the next word. */
export function stripWrappers(words: string[]): string[] {
  let w = [...words];
  for (let guard = 0; guard < 10; guard++) {
    while (w.length && ENV_ASSIGN.test(w[0])) w.shift();
    const head = w[0];
    if (!head) return w;
    if (PASSTHROUGH.has(head)) {
      w.shift();
      continue;
    }
    if (head === "env" || head === "cross-env") {
      w.shift();
      while (w.length && (w[0].startsWith("-") || ENV_ASSIGN.test(w[0]))) {
        w.shift();
      }
      continue;
    }
    if (head === "npx" || head === "bunx" || head === "pnpx") {
      w.shift();
      while (w.length && w[0].startsWith("-")) w.shift();
      continue;
    }
    if (
      (head === "pnpm" || head === "npm" || head === "yarn") &&
      (w[1] === "exec" || w[1] === "dlx")
    ) {
      w = w.slice(2);
      while (w.length && w[0].startsWith("-")) w.shift();
      continue;
    }
    if (head === "dotenv") {
      const dash = w.indexOf("--");
      w = dash >= 0 ? w.slice(dash + 1) : w.slice(1);
      continue;
    }
    // ./node_modules/.bin/vitest → vitest
    const bin = head.match(/(?:^|\/)node_modules\/\.bin\/([^/]+)$/);
    if (bin) w[0] = bin[1];
    return w;
  }
  return w;
}

export function findPackageJson(cwd: string): string | null {
  let dir = resolvePath(cwd);
  for (;;) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readScripts(packageJson: string): Record<string, string> {
  try {
    const doc: unknown = JSON.parse(readFileSync(packageJson, "utf8"));
    if (typeof doc !== "object" || doc === null) return {};
    const scripts = (doc as { scripts?: unknown }).scripts;
    if (typeof scripts !== "object" || scripts === null) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(scripts)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

const PNPM_BUILTINS = new Set([
  "add",
  "install",
  "i",
  "remove",
  "rm",
  "update",
  "up",
  "list",
  "ls",
  "outdated",
  "why",
  "store",
  "publish",
  "pack",
  "link",
  "unlink",
  "import",
  "rebuild",
  "prune",
  "fetch",
  "patch",
  "audit",
  "create",
  "init",
  "env",
  "setup",
  "config",
  "root",
  "bin",
  "licenses",
  "deploy",
  "dedupe",
  "approve-builds",
]);
const YARN_BUILTINS = new Set([
  "add",
  "install",
  "remove",
  "upgrade",
  "up",
  "info",
  "list",
  "why",
  "workspaces",
  "workspace",
  "init",
  "config",
  "cache",
  "pack",
  "publish",
  "link",
  "unlink",
  "set",
  "plugin",
  "dedupe",
  "constraints",
]);

/** If `words` runs a package script, return [scriptName, extraArgs]. */
export function scriptInvocation(
  words: string[],
  scripts: Record<string, string>,
): [string, string[]] | null {
  const [pm, sub, ...rest] = words;
  if (!pm || !sub) return null;
  const flagless = (args: string[]) => args.filter((a) => a !== "--");
  if (pm === "npm") {
    if (sub === "run" || sub === "run-script") {
      return rest[0] ? [rest[0], flagless(rest.slice(1))] : null;
    }
    if (sub === "test" || sub === "t") return ["test", flagless(rest)];
    if (sub === "start" || sub === "stop" || sub === "restart") {
      return [sub, flagless(rest)];
    }
    return null;
  }
  if (pm === "bun") {
    if (sub === "run")
      return rest[0] ? [rest[0], flagless(rest.slice(1))] : null;
    return null; // `bun test` is bun's own runner
  }
  if (pm === "pnpm" || pm === "yarn") {
    if (sub === "run")
      return rest[0] ? [rest[0], flagless(rest.slice(1))] : null;
    const builtins = pm === "pnpm" ? PNPM_BUILTINS : YARN_BUILTINS;
    if (sub.startsWith("-") || builtins.has(sub)) return null;
    if (sub in scripts || sub === "test") return [sub, flagless(rest)];
    return null;
  }
  return null;
}

const OPAQUE_HEADS = new Set(["turbo", "nx", "lerna", "make", "task"]);

function isShellScript(word: string): boolean {
  return /\.(sh|bash|zsh)$/.test(word) || /^\.{1,2}\//.test(word);
}

/** Resolve `command` (run in `cwd`) into concrete segments. */
export function resolveCommand(
  command: string,
  cwd: string,
  maxDepth = DEFAULT_RESOLVE_DEPTH,
): ResolvedChain {
  const chain: ResolvedChain = { segments: [], scripts: [], opaque: false };
  walk(command, cwd, 0, maxDepth, chain);
  return chain;
}

function walk(
  command: string,
  startCwd: string,
  depth: number,
  maxDepth: number,
  chain: ResolvedChain,
): void {
  let cwd = startCwd;
  for (const part of splitCommands(command)) {
    const words = stripWrappers(stripRedirections(tokenize(part)));
    if (!words.length) continue;
    if (words[0] === "cd") {
      if (words[1]) cwd = resolvePath(cwd, words[1]);
      continue;
    }
    if (words[0] === "bash" || words[0] === "sh" || words[0] === "zsh") {
      const c = words.indexOf("-c");
      if (c >= 0 && words[c + 1]) {
        walk(words[c + 1], cwd, depth, maxDepth, chain);
        continue;
      }
    }
    const just = resolveJustRecipe(words, cwd);
    if (just) {
      if (depth >= maxDepth) {
        chain.opaque = true;
        chain.segments.push({ words, cwd });
        continue;
      }
      chain.scripts.push({
        name: `just:${just.name}`,
        body: just.body,
        packageJson: just.file,
      });
      walk(just.body, dirname(just.file), depth + 1, maxDepth, chain);
      continue;
    }
    const pkg = findPackageJson(cwd);
    const scripts = pkg ? readScripts(pkg) : {};
    const invocation = scriptInvocation(words, scripts);
    if (invocation && pkg) {
      const [name, extra] = invocation;
      const body = scripts[name];
      if (body === undefined) {
        chain.segments.push({ words, cwd });
        continue;
      }
      if (depth >= maxDepth) {
        chain.opaque = true;
        chain.segments.push({ words, cwd });
        continue;
      }
      const pkgDir = dirname(pkg);
      for (const hook of [`pre${name}`, name, `post${name}`]) {
        const hookBody = scripts[hook];
        if (hookBody === undefined) continue;
        chain.scripts.push({ name: hook, body: hookBody, packageJson: pkg });
        const args = hook === name && extra.length ? ` ${extra.join(" ")}` : "";
        walk(`${hookBody}${args}`, pkgDir, depth + 1, maxDepth, chain);
      }
      continue;
    }
    if (OPAQUE_HEADS.has(words[0]) || isShellScript(words[0])) {
      chain.opaque = true;
    }
    chain.segments.push({ words, cwd });
  }
}

/** Stable text key for history and caches. */
export function chainKey(chain: ResolvedChain): string {
  return chain.segments.map((s) => s.words.join(" ")).join(" && ");
}
