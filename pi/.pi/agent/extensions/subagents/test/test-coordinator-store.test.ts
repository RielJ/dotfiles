import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { pruneResults } from "../test-coordinator/store.ts";

const DAY = 24 * 60 * 60 * 1000;
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-results-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function resultDir(name: string, ageMs: number): string {
  const d = join(root, name);
  mkdirSync(d);
  writeFileSync(join(d, "output.log"), "x");
  const t = (Date.now() - ageMs) / 1000;
  utimesSync(d, t, t);
  return d;
}

describe("pruneResults", () => {
  it("removes result dirs older than the cutoff and keeps recent ones", () => {
    const old = resultDir("tr-old", 8 * DAY);
    const recent = resultDir("tr-recent", 1 * DAY);
    pruneResults(root, { maxAgeMs: 7 * DAY });
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(recent), true);
  });

  it("leaves plain files alone and tolerates a missing root", () => {
    writeFileSync(join(root, "notes.txt"), "keep");
    const t = (Date.now() - 30 * DAY) / 1000;
    utimesSync(join(root, "notes.txt"), t, t);
    pruneResults(root, { maxAgeMs: 7 * DAY });
    assert.equal(existsSync(join(root, "notes.txt")), true);
    pruneResults(join(root, "missing"), { maxAgeMs: 7 * DAY });
  });
});
