import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const RUNNER = join(import.meta.dirname, "..", "run-tests.ts");
let root: string;

function file(path: string, text: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}

function run(...filters: string[]) {
  const result = spawnSync("node", [RUNNER, ...filters], {
    encoding: "utf8",
    env: { ...process.env, PI_TESTS_ROOT: root },
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

const passing = 'import { it } from "node:test";\nit("ok", () => {});\n';

before(() => {
  root = mkdtempSync(join(tmpdir(), "run-tests-"));
  file("extensions/good/test/a.test.ts", passing);
  file(
    "extensions/bad/test/b.test.ts",
    'import { it } from "node:test";\nit("breaks", () => { throw new Error("boom-marker"); });\n',
  );
  file(
    "extensions/scripted/package.json",
    '{"scripts":{"test":"echo scripted-ran; exit 3"}}',
  );
  file("extensions/scripted/test/c.test.ts", passing);
  file(
    "extensions/parked.off/test/d.test.ts",
    'throw new Error("off-folder-ran");\n',
  );
  file("extensions/no-tests/index.ts", "export {};\n");
  file("evals/e/test/e.test.ts", passing);
});

after(() => rmSync(root, { recursive: true, force: true }));

describe("run-tests", () => {
  it("fails with the failing folders' output when any folder fails", () => {
    const { code, out } = run();
    assert.equal(code, 1);
    assert.match(out, /pass {2}extensions\/good/);
    assert.match(out, /pass {2}evals\/e/);
    assert.match(out, /FAIL {2}extensions\/bad/);
    assert.match(out, /boom-marker/);
    assert.match(
      out,
      /FAIL {2}extensions\/scripted[\s\S]*exit 3[\s\S]*scripted-ran/,
    );
    assert.match(out, /2 of 4 test folders failed/);
  });

  it("skips .off folders and folders without tests", () => {
    const { out } = run();
    assert.doesNotMatch(out, /parked|off-folder-ran|no-tests/);
  });

  it("passes when the selected folders pass, and refuses an empty selection", () => {
    assert.equal(run("good").code, 0);
    const none = run("missing");
    assert.equal(none.code, 1);
    assert.match(none.out, /no test folders match: missing/);
  });
});
