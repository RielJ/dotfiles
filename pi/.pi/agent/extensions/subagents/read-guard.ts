/**
 * Read/edit guard for subagents (pi-chat audit F3).
 *
 * pi-lens refuses `edit` on a file the conversation has not read with the
 * `read` tool, and bash reads (`sed -n`, `cat`, `head`) do not count. Builders
 * read 83% of files through bash, so `edit` fails and they fall back to inline
 * python/node/perl scripts that bypass every edit check. This guard steers both
 * ends: bash reads of one file go to `read`, and inline script edits go to
 * `edit`/`write`. Pipelines, searches, and multi-file listings stay allowed.
 *
 * Off with PI_SUBAGENT_READ_GUARD=0. Never active in the human's own session.
 */

export type GuardVerdict =
  | { block: false }
  | { block: true; kind: "bash-read" | "script-edit"; reason: string };

const SOURCE_EXT =
  /\.(?:[cm]?[jt]sx?|json|jsonc|md|mdx|ya?ml|toml|css|scss|html|svelte|vue|py|rs|go|sh|sql)$/i;

const READ_REASON =
  "Blocked: read files with the `read` tool (use offset/limit for a range), not bash. " +
  "Bash reads don't count as reads, so a later `edit` on this file would be refused. " +
  "Pipelines and searches (rg, ffgrep) are still fine in bash.";

const SCRIPT_REASON =
  "Blocked: change files with `edit` or `write`, not inline python/node/perl/sed scripts. " +
  "Read the file with `read` first; `edit` then works and keeps the edit checks. " +
  "For many similar replacements, pass several edits in one `edit` call.";

function words(segment: string): string[] {
  return segment.trim().split(/\s+/).filter(Boolean);
}

function isSourceFile(arg: string): boolean {
  return (
    !arg.startsWith("-") && SOURCE_EXT.test(arg.replace(/^['"]|['"]$/g, ""))
  );
}

/** One-file bash read: `cat f`, `sed -n 1,80p f`, `head -50 f`, `tail f`, `nl -ba f`. */
function bashReadTarget(segment: string): string | undefined {
  const w = words(segment);
  const cmd = w[0];
  if (!cmd) return undefined;
  const files = w.slice(1).filter(isSourceFile);
  if (files.length !== 1) return undefined; // multi-file listings are allowed
  switch (cmd) {
    case "cat":
    case "head":
    case "tail":
    case "nl":
    case "less":
    case "bat":
      return files[0];
    case "sed":
      // Only print-only sed (`sed -n ...p`); `sed -i` is handled as an edit.
      if (w.includes("-i") || w.some((a) => a.startsWith("-i")))
        return undefined;
      return w.includes("-n") ? files[0] : undefined;
    case "awk":
      return /^'\s*NR\s*[=<>!]/.test(w.slice(1).join(" "))
        ? files[0]
        : undefined;
    default:
      return undefined;
  }
}

/**
 * `command` with every quoted or backslash-escaped character replaced by `_`.
 * Quote characters stay, and the length is unchanged, so an index into the
 * mask is an index into `command`. Shell rules: no escapes inside single
 * quotes; inside double quotes a backslash escapes the next character.
 */
function maskQuoted(command: string): string {
  let out = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
      out += "__";
      i++;
    } else if (quote && ch !== quote) {
      out += "_";
    } else if (quote) {
      quote = undefined;
      out += ch;
    } else {
      if (ch === "'" || ch === '"') quote = ch;
      out += ch;
    }
  }
  return out;
}

/** Split `command` on `separator` matches that fall outside quotes. */
function splitUnquoted(command: string, separator: RegExp): string[] {
  const masked = maskQuoted(command);
  const parts: string[] = [];
  let start = 0;
  for (const m of masked.matchAll(new RegExp(separator.source, "g"))) {
    parts.push(command.slice(start, m.index));
    start = m.index + m[0].length;
  }
  parts.push(command.slice(start));
  return parts.map((s) => s.trim());
}

/** Writes to the process's own stdout/stderr, which change no file. */
const STD_STREAM_WRITE =
  /\b(?:sys|process)\.(?:stdout|stderr)(?:\.buffer)?\.write\(/g;

function isScriptEdit(command: string): boolean {
  // Command names only count outside quotes: `git commit -m "use sed -i"` is no edit.
  const bare = maskQuoted(command);
  // sed -i on a file, including combined flags like `sed -ni`.
  if (/(?:^|[\s;&|(])sed\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*i\b/.test(bare))
    return true;
  if (/(?:^|[\s;&|(])perl\s+(?:-\w+\s+)*-p?i\b/.test(bare)) return true;
  // Inline interpreter that writes a file.
  const inline =
    /(?:^|[\s;&|(])(?:python3?|node|bun|deno|perl|ruby)\s+(?:-\s*<<|-[ce]\s|<<)/.test(
      bare,
    );
  if (!inline) return false;
  // The script body is quoted, so test the raw command minus stdout/stderr writes.
  return /\.write_text\(|\.write\(|open\([^)]*['"][wa]\+?['"]|writeFileSync\(|writeFile\(|Bun\.write\(|fs\.write|>\s*\$f|File\.write/.test(
    command.replace(STD_STREAM_WRITE, ""),
  );
}

/**
 * A pipeline stage that only passes lines through or trims them, so a read
 * piped into it is still a read: `head`, `tail`, `cat`, `nl`, `sed -n Np`,
 * `grep -n ""`. Any real filter (`grep foo`, `rg`, `wc`) makes it a search.
 */
function isPassThrough(stage: string): boolean {
  const w = words(stage);
  switch (w[0]) {
    case "head":
    case "tail":
    case "cat":
    case "nl":
    case "less":
      return w.slice(1).every((a) => a.startsWith("-") || /^\d+$/.test(a));
    case "sed":
      return (
        w.length === 3 && w[1] === "-n" && /^'?[\d,]+p'?$/.test(w[2] ?? "")
      );
    case "grep":
      return w.length === 3 && w[1] === "-n" && /^(""|'')$/.test(w[2] ?? "");
    default:
      return false;
  }
}

/** Split on command separators outside quotes (not pipes). */
function leadingSegments(command: string): string[] {
  return splitUnquoted(command, /&&|\|\||;|\n/).filter(Boolean);
}

export function readGuardVerdict(
  command: string,
  opts: { depth: number; enabled: boolean },
): GuardVerdict {
  if (!opts.enabled || opts.depth <= 0) return { block: false };
  if (isScriptEdit(command)) {
    return { block: true, kind: "script-edit", reason: SCRIPT_REASON };
  }
  for (const seg of leadingSegments(command)) {
    if (/<<|>/.test(seg)) continue; // heredocs and redirects are writes or setup
    const [first = "", ...rest] = splitUnquoted(seg, /\|/);
    // `cat f | rg x` is a search; `sed -n 1,80p f | head` is still a read.
    if (!rest.every(isPassThrough)) continue;
    const target = bashReadTarget(first);
    if (target) {
      return {
        block: true,
        kind: "bash-read",
        reason: `${READ_REASON}\nUse: read path="${target.replace(/^['"]|['"]$/g, "")}"`,
      };
    }
  }
  return { block: false };
}

export function readGuardEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.PI_SUBAGENT_READ_GUARD !== "0";
}
