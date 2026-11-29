import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { dedupeContextFiles } from "../index.ts";

describe("dedupeContextFiles", () => {
  const root = mkdtempSync(join(tmpdir(), "context-dedupe-"));
  after(() => rmSync(root, { recursive: true, force: true }));

  it("drops a second path that resolves to an already loaded file", () => {
    const real = join(root, "dotfiles", "agent");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "AGENTS.md"), "# rules\n");
    symlinkSync(real, join(root, "agent-link"));
    writeFileSync(join(root, "AGENTS.md"), "# project\n");

    const files = [
      { path: join(root, "agent-link", "AGENTS.md"), content: "# rules\n" },
      { path: join(root, "AGENTS.md"), content: "# project\n" },
      { path: join(real, "AGENTS.md"), content: "# rules\n" },
    ];
    assert.equal(dedupeContextFiles(files), 1);
    assert.deepEqual(
      files.map((f) => f.path),
      [join(root, "agent-link", "AGENTS.md"), join(root, "AGENTS.md")],
    );
  });

  it("is idempotent and keeps distinct files", () => {
    const files = [{ path: "/a/AGENTS.md" }, { path: "/b/AGENTS.md" }];
    assert.equal(
      dedupeContextFiles(files, (p) => p),
      0,
    );
    assert.equal(
      dedupeContextFiles(files, (p) => p),
      0,
    );
    assert.equal(files.length, 2);
  });
});
