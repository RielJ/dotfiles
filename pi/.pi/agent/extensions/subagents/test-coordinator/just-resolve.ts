import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type JustRecipe = { file: string; name: string; body: string };

function findDefaultJustfile(cwd: string): string | undefined {
  let dir = resolve(cwd);
  for (;;) {
    for (const name of ["justfile", "Justfile", ".justfile"]) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function invocation(
  words: readonly string[],
  cwd: string,
): {
  file?: string;
  recipe?: string;
} {
  let file: string | undefined;
  let recipe: string | undefined;
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (word === "--justfile" || word === "-f") {
      const value = words[++index];
      if (value) file = isAbsolute(value) ? value : resolve(cwd, value);
      continue;
    }
    if (word.startsWith("-")) continue;
    recipe = word;
    break;
  }
  return { file: file ?? findDefaultJustfile(cwd), recipe };
}

function recipeBodies(text: string): Map<string, string> {
  const recipes = new Map<string, string>();
  let name: string | undefined;
  let lines: string[] = [];
  const flush = () => {
    if (name) recipes.set(name, lines.join("\n"));
    name = undefined;
    lines = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^([A-Za-z0-9_.-]+)(?:\s+[^:]*)?:\s*(?:#.*)?$/);
    if (header) {
      flush();
      name = header[1];
      continue;
    }
    if (!name) continue;
    if (/^\s+/.test(line)) {
      const command = line.trimStart().replace(/^[@-]/, "");
      if (command) lines.push(command);
      continue;
    }
    if (line.trim() && !line.trimStart().startsWith("#")) flush();
  }
  flush();
  return recipes;
}

export function resolveJustRecipe(
  words: readonly string[],
  cwd: string,
): JustRecipe | undefined {
  if (words[0] !== "just") return undefined;
  const selected = invocation(words, cwd);
  if (!selected.file || !selected.recipe) return undefined;
  try {
    const body = recipeBodies(readFileSync(selected.file, "utf8")).get(
      selected.recipe,
    );
    return body === undefined
      ? undefined
      : { file: selected.file, name: selected.recipe, body };
  } catch {
    return undefined;
  }
}
