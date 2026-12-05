import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

import {
  preserveArgvPipeExit,
  preservePipeExit,
  splitFilterPipe,
} from "../test-coordinator/pipe-exit.ts";

function runBash(command: string): { code: number | null; out: string } {
  const r = spawnSync("bash", ["-c", preservePipeExit(command)], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return { code: r.status, out: r.stdout };
}

describe("preservePipeExit", () => {
  it("reports the producer's failure through tail", () => {
    assert.equal(spawnSync("bash", ["-c", "false | tail -1"]).status, 0);
    const r = runBash("echo FAIL x; exit 3 | tail -1");
    assert.equal(runBash("false | tail -1").code, 1);
    assert.equal(r.code, 3);
  });

  it("reports the producer's failure through grep and a filter chain", () => {
    const r = runBash(
      "printf 'ok a\\nFAIL b\\nok c\\n'; exit 2 | grep -v ok | head -1",
    );
    assert.equal(r.code, 2);
    assert.equal(r.out, "FAIL b\n");
  });

  it("passes when the producer passes even if head closes early", () => {
    const r = runBash("seq 1 200000 | head -1");
    assert.equal(r.code, 0);
    assert.equal(r.out, "1\n");
  });

  it("passes when grep finds nothing in a passing run", () => {
    assert.equal(runBash("echo all good | grep FAIL").code, 0);
  });

  it("filters stderr too with |&", () => {
    const r = runBash("echo boom >&2; exit 4 |& tail -1");
    assert.equal(r.code, 4);
    assert.equal(r.out, "boom\n");
  });

  it("keeps && chains inside the producer", () => {
    assert.equal(runBash("true && false | tail -1").code, 1);
    assert.equal(runBash("cd / && pwd | tail -1").out, "/\n");
  });

  it("does not count quoted or nested pipes", () => {
    assert.equal(splitFilterPipe("echo 'a | b'"), null);
    assert.equal(splitFilterPipe('echo "a | b"'), null);
    assert.equal(splitFilterPipe("(echo a | cat)"), null);
    assert.equal(splitFilterPipe("a || b"), null);
    assert.deepEqual(splitFilterPipe("vitest run 2>&1 | tail -20"), {
      producer: "vitest run 2>&1",
      filters: "tail -20",
      withStderr: false,
    });
  });

  it("leaves commands it cannot read with certainty unchanged", () => {
    for (const command of [
      "a | tail; b",
      "a | tail || true",
      "a | tail && b",
      "a | tail &",
      "a `b` | tail",
      'echo "$(a | b)" | tail',
      "cat <<EOF | tail\nx\nEOF",
      "a # | tail",
      "{ a; } | tail",
      "vitest run",
    ]) {
      assert.equal(preservePipeExit(command), command, command);
    }
  });

  it("rewrites only bash -c argv", () => {
    assert.deepEqual(preserveArgvPipeExit(["vitest", "run"]), [
      "vitest",
      "run",
    ]);
    assert.deepEqual(preserveArgvPipeExit(["sh", "-c", "a | tail"]), [
      "sh",
      "-c",
      "a | tail",
    ]);
    const argv = preserveArgvPipeExit(["/bin/bash", "-c", "false | tail -1"]);
    assert.equal(spawnSync(argv[0], argv.slice(1)).status, 1);
  });
});
