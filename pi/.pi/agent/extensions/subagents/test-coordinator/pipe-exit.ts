/**
 * Keep a check's exit code when its output is piped through a filter.
 *
 * `vitest run | tail -20` exits with tail's status, so a failing run reports
 * success. `set -o pipefail` is no fix: `vitest run | head` then exits 141
 * (SIGPIPE) even when every test passed. Instead run the producer with its
 * stdout in a temp file, run the filters on that file, and exit with the
 * producer's code — the same order canopy's run_check uses.
 *
 * Everything before the first top-level pipe is the producer, so in
 * `cd web && vitest run | tail` the run fails if either cd or vitest fails,
 * and the output of earlier list items is filtered too.
 *
 * The split is deliberately conservative: anything the scanner cannot read
 * with certainty (heredocs, comments, backticks, brace groups, control
 * operators after the first pipe) is left alone.
 */

export type FilterPipe = {
  /** Everything before the first top-level pipe. */
  producer: string;
  /** The pipeline after it, e.g. `tail -20` or `grep FAIL | head -5`. */
  filters: string;
  /** `|&` was used: the producer's stderr joins the filtered stream. */
  withStderr: boolean;
};

type Scan = { pipes: { index: number; both: boolean }[]; controls: number[] };

/** Top-level `|`, `|&` and control operators; null if the text is not plain enough to rewrite. */
function scan(command: string): Scan | null {
  const pipes: Scan["pipes"] = [];
  const controls: number[] = [];
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const prev = i > 0 ? command[i - 1] : "";
    const wordStart = i === 0 || /\s|[;&|()]/.test(prev);
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "`") return null;
      else if (ch === "$" && command[i + 1] === "(") return null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "`") return null;
    if (ch === "#" && wordStart) return null;
    if (ch === "{" && wordStart && /\s/.test(command[i + 1] ?? "")) return null;
    if (ch === "<" && command[i + 1] === "<") return null;
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth--;
      if (depth < 0) return null;
      continue;
    }
    if (depth > 0) continue;
    if (ch === "|") {
      if (command[i + 1] === "|") {
        controls.push(i);
        i++;
        continue;
      }
      const both = command[i + 1] === "&";
      pipes.push({ index: i, both });
      if (both) i++;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      controls.push(i);
      continue;
    }
    if (ch === "&") {
      if (prev === ">" || prev === "<" || command[i + 1] === ">") continue;
      controls.push(i);
      if (command[i + 1] === "&") i++;
    }
  }
  if (quote || depth !== 0) return null;
  return { pipes, controls };
}

/**
 * Split `producer | filter [| filter...]` at the first top-level pipe. Null
 * when there is no such pipe, or when anything but more pipes follows it
 * (`a | tail; b`, `a | tail || true`, `a | tail &`).
 */
export function splitFilterPipe(command: string): FilterPipe | null {
  const trimmed = command.trim();
  const found = scan(trimmed);
  if (!found || !found.pipes.length) return null;
  const first = found.pipes[0];
  if (found.controls.some((at) => at > first.index)) return null;
  const producer = trimmed.slice(0, first.index).trim();
  const filters = trimmed.slice(first.index + (first.both ? 2 : 1)).trim();
  if (!producer || !filters) return null;
  return { producer, filters, withStderr: first.both };
}

/** Bash script: producer to a temp file, filters over it, producer's exit code. */
export function filterPipeScript(pipe: FilterPipe): string {
  return [
    `__pi_out=$(mktemp "\${TMPDIR:-/tmp}/pi-pipe.XXXXXX") || exit 70`,
    `trap 'rm -f "$__pi_out"' EXIT`,
    `trap 'exit 143' TERM`,
    `trap 'exit 130' INT`,
    `(`,
    pipe.producer,
    `) >"$__pi_out"${pipe.withStderr ? " 2>&1" : ""}`,
    `__pi_rc=$?`,
    `{`,
    pipe.filters,
    `} <"$__pi_out"`,
    `exit "$__pi_rc"`,
  ].join("\n");
}

/** The command with its exit code kept, or the command unchanged when it has no filter pipe. */
export function preservePipeExit(command: string): string {
  const pipe = splitFilterPipe(command);
  return pipe ? filterPipeScript(pipe) : command;
}

/** Same rewrite for an argv of the form `bash -c <command> [args...]`; other argv unchanged. */
export function preserveArgvPipeExit(argv: readonly string[]): string[] {
  const [shell, flag, command, ...rest] = argv;
  if (
    command === undefined ||
    flag !== "-c" ||
    !/(?:^|\/)bash$/.test(shell ?? "")
  )
    return [...argv];
  return [shell, flag, preservePipeExit(command), ...rest];
}
