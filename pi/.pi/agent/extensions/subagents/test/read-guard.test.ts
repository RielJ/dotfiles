import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readGuardEnabled, readGuardVerdict } from "../read-guard.ts";

const child = { depth: 1, enabled: true };
const kind = (cmd: string, opts = child) => {
  const v = readGuardVerdict(cmd, opts);
  return v.block ? v.kind : "allow";
};

describe("readGuardVerdict", () => {
  it("blocks one-file bash reads and names the file", () => {
    for (const cmd of [
      "sed -n 1,80p src/app.ts",
      "cat package.json",
      "head -50 README.md",
      "tail -n 20 packages/web/src/main.tsx",
      "nl -ba src/x.py",
      "cd packages/web && sed -n 10,40p src/App.tsx",
      'sed -n 1,162p mocks/handlers.ts | grep -n "" | sed -n 1,200p | head -170',
      "cat justfile.md | head -40",
    ]) {
      assert.equal(kind(cmd), "bash-read", cmd);
    }
    const v = readGuardVerdict("sed -n 1,80p 'src/app.ts'", child);
    assert.ok(v.block);
    assert.match(v.reason, /read path="src\/app\.ts"/);
  });

  it("allows searches, pipelines, listings and non-source files", () => {
    for (const cmd of [
      "rg -n foo src",
      "cat src/a.ts | rg export",
      "head -5 a.ts b.ts",
      "cat /tmp/run.log",
      "tail -100 build.log",
      "git diff src/app.ts",
      "ls src",
      "sed 's/a/b/' src/a.ts | head",
      'sed -n 1,80p ui/dialog.tsx | grep -n "function DialogContent" -A30',
      "cat package.json | grep version",
      "cat > notes.md <<'EOF'\nhi\nEOF",
      "wc -l src/a.ts",
    ]) {
      assert.equal(kind(cmd), "allow", cmd);
    }
  });

  it("blocks inline script edits", () => {
    for (const cmd of [
      "sed -i '' 's/a/b/' src/a.ts",
      "sed -i.bak -e 's/a/b/' src/a.ts",
      "perl -pi -e 's/a/b/' src/a.ts",
      "python3 - <<'EOF'\np='a.ts'\ns=open(p).read()\nopen(p,'w').write(s)\nEOF",
      "python3 -c \"import pathlib; pathlib.Path('a.ts').write_text('x')\"",
      "node -e \"require('fs').writeFileSync('a.ts','x')\"",
    ]) {
      assert.equal(kind(cmd), "script-edit", cmd);
    }
  });

  it("allows inline scripts that only read", () => {
    assert.equal(
      kind("python3 -c \"import json;print(json.load(open('a.json'))['x'])\""),
      "allow",
    );
    assert.equal(
      kind("node -e \"console.log(require('./package.json').version)\""),
      "allow",
    );
  });

  it("allows inline scripts that write to stdout or stderr", () => {
    for (const cmd of [
      "python3 -c \"import sys; sys.stdout.write('x')\"",
      "python3 -c \"import sys; sys.stderr.write('x')\"",
      "node -e \"process.stdout.write('x')\"",
      "node -e \"process.stderr.write('x')\"",
    ]) {
      assert.equal(kind(cmd), "allow", cmd);
    }
    assert.equal(
      kind(
        "python3 -c \"import sys; sys.stdout.write('x'); open('a.ts','w').write('y')\"",
      ),
      "script-edit",
    );
  });

  it("ignores separators inside quotes and escapes", () => {
    for (const cmd of [
      'git commit -m "fix; cat foo.ts"',
      "git commit -m 'fix && cat foo.ts'",
      "echo fix\\; cat foo.ts",
      'echo "a \\" ; cat foo.ts"',
    ]) {
      assert.equal(kind(cmd), "allow", cmd);
    }
    for (const cmd of [
      "echo hi; cat foo.ts",
      'echo "hi" && cat foo.ts',
      "echo 'a;b' ; cat foo.ts",
    ]) {
      assert.equal(kind(cmd), "bash-read", cmd);
    }
  });

  it("treats sed -i only as an edit outside quotes", () => {
    assert.equal(kind('git commit -m "use sed -i to edit"'), "allow");
    assert.equal(kind("echo 'perl -pi -e s/a/b/ x'"), "allow");
    for (const cmd of [
      "sed -i 's/a/b/' f.ts",
      "sed -ni 's/a/b/p' f.ts",
      "sed -E -i 's/a/b/' f.ts",
    ]) {
      assert.equal(kind(cmd), "script-edit", cmd);
    }
  });

  it("never blocks the human session or when disabled", () => {
    assert.equal(kind("cat src/a.ts", { depth: 0, enabled: true }), "allow");
    assert.equal(
      kind("sed -i '' 's/a/b/' a.ts", { depth: 2, enabled: false }),
      "allow",
    );
  });

  it("is on unless PI_SUBAGENT_READ_GUARD=0", () => {
    assert.equal(readGuardEnabled({}), true);
    assert.equal(readGuardEnabled({ PI_SUBAGENT_READ_GUARD: "0" }), false);
  });
});
