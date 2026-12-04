/**
 * Ledger key, tree part (check-runner spec R3.1, R3.2).
 *
 * The tree id of a worktree is the git tree object id of its content:
 * `HEAD^{tree}` when clean, otherwise a tree built from a temporary copy of
 * the index with every change added. The real index and the real object
 * store are never written: new objects go to a temporary object directory
 * that reads through to the real one as an alternate.
 */
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { repoKey } from "../../../memory/store.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export type TreeSha = string & { readonly __brand: "TreeSha" };

export function isTreeSha(value: string): value is TreeSha {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function parseTreeSha(output: string): TreeSha {
  const sha = output.trim();
  if (!isTreeSha(sha)) throw new Error(`git returned a non-tree id: ${sha}`);
  return sha;
}

/** Repo part of the key: `repoKey` from the memory store (null outside git). */
export function repoKeyOf(cwd: string): string | null {
  return repoKey(cwd);
}

/** Every git call runs with GIT_OPTIONAL_LOCKS=0 so hashing never refreshes or locks the real index. */
async function git(args: {
  cwd: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args.args], {
    cwd: args.cwd,
    env: { ...(args.env ?? process.env), GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout;
}

/** Tree id of a commit (or any commit-ish). */
export async function treeOfCommit(args: {
  cwd: string;
  commit: string;
}): Promise<TreeSha> {
  const out = await git({
    cwd: args.cwd,
    args: ["rev-parse", "--verify", `${args.commit}^{tree}`],
  });
  return parseTreeSha(out);
}

export class UnmergedIndexError extends Error {
  readonly paths: readonly string[];

  constructor(paths: readonly string[]) {
    super(`index has unmerged paths: ${paths.join(", ")}`);
    this.name = "UnmergedIndexError";
    this.paths = paths;
  }
}

/** `git add -A` would silently resolve conflicts, so refuse to hash them. */
async function assertNoUnmerged(cwd: string): Promise<void> {
  const out = await git({ cwd, args: ["ls-files", "--unmerged", "-z"] });
  if (out === "") return;
  const paths = new Set<string>();
  for (const entry of out.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab >= 0) paths.add(entry.slice(tab + 1));
  }
  throw new UnmergedIndexError([...paths]);
}

async function dirtyTree(cwd: string): Promise<TreeSha> {
  const paths = await git({
    cwd,
    args: [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "index",
      "--git-path",
      "objects",
    ],
  });
  const [indexPath, objectsPath] = paths.trim().split("\n");
  if (!indexPath || !objectsPath) throw new Error("git paths not found");

  const tmp = await mkdtemp(join(tmpdir(), "pi-tree-key-"));
  try {
    const indexCopy = join(tmp, "index");
    const objects = join(tmp, "objects");
    await mkdir(objects);
    try {
      await copyFile(indexPath, indexCopy);
    } catch (error) {
      // No index yet (fresh repo): git treats a missing index file as empty.
      if (!isMissingFile(error)) throw error;
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_INDEX_FILE: indexCopy,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objectsPath,
    };
    await git({ cwd, args: ["add", "-A"], env });
    // `add -A` may trust racy stat data. Force every path still present in
    // the temporary index through the content filter in bounded batches.
    const indexed = (await git({ cwd, args: ["ls-files", "-z"], env }))
      .split("\0")
      .filter(Boolean);
    for (let offset = 0; offset < indexed.length; offset += 256) {
      await git({
        cwd,
        args: [
          "add",
          "--renormalize",
          "--",
          ...indexed.slice(offset, offset + 256),
        ],
        env,
      });
    }
    return parseTreeSha(await git({ cwd, args: ["write-tree"], env }));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

/**
 * Tree id of the worktree at `cwd`, including uncommitted and untracked files.
 * Fails closed: rejects with `UnmergedIndexError` while the index has
 * conflicts (mid-merge/rebase), and with the git error on any other failure.
 */
export async function treeOf(args: { cwd: string }): Promise<TreeSha> {
  await assertNoUnmerged(args.cwd);
  return dirtyTree(args.cwd);
}
