import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  createBashToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
} from "@earendil-works/pi-coding-agent";

import {
  createContainerBashOps,
  createContainerLsOps,
  createContainerReadOps,
  createReportTool,
  isAllowedReportPath,
  sandboxTool,
  sanitizeUntrusted,
  writeReportFile,
} from "../child-extensions/container-tools.ts";
import {
  createSandbox,
  destroySandbox,
  docker,
  type Sandbox,
  SANDBOX_USER,
} from "../container-isolation.ts";
import { skipUnlessDocker } from "./_live.ts";

describe("sanitizeUntrusted", () => {
  it("makes terminal escapes, bidi overrides, and zero-width characters visible", () => {
    assert.equal(
      sanitizeUntrusted("a\u001b]52;c;ZXZpbA==\u0007b"),
      "a<U+001B>]52;c;ZXZpbA==<U+0007>b",
    );
    assert.equal(sanitizeUntrusted("if (x\u202e) {}"), "if (x<U+202E>) {}");
    assert.equal(sanitizeUntrusted("pay\u200bpal.com"), "pay<U+200B>pal.com");
    assert.equal(sanitizeUntrusted("line\r\n"), "line<U+000D>\n");
  });

  it("keeps ordinary text, tabs, newlines, and non-Latin text", () => {
    const text = "const x = 1;\n\tfoo('héllo 日本 🙂')";
    assert.equal(sanitizeUntrusted(text), text);
  });
});

describe("write_report", () => {
  let root: string;
  let auditDir: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "pi-report-"));
    auditDir = join(root, ".pi", "audits");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("accepts only <dir>/.pi/audits/<slug>.md", () => {
    assert.equal(isAllowedReportPath(join(auditDir, "pkg-audit-1.md")), true);
    for (const bad of [
      "",
      "relative/.pi/audits/a.md",
      join(root, "a.md"),
      join(auditDir, "a.txt"),
      join(auditDir, "A b.md"),
      `${auditDir}/../audits/a.md`,
      join(root, ".pi", "audits", "sub", "a.md"),
      join(homedir(), ".zshrc"),
    ]) {
      assert.equal(isAllowedReportPath(bad), false, bad);
    }
  });

  it("creates the folder, replaces the whole file, and sanitizes text", async () => {
    const file = join(auditDir, "first.md");
    const tool = createReportTool(file);
    const out = await tool.execute("t", { content: "old report that is long" });
    assert.match(out.content[0].text, /Saved report \(\d+ bytes\)/);
    assert.doesNotMatch(
      out.content[0].text,
      /audits|\.md/,
      "path stays hidden",
    );
    await tool.execute("t", { content: "# Verdict\nbad\u202e\u001b[2J\n" });
    assert.equal(
      readFileSync(file, "utf8"),
      "# Verdict\nbad<U+202E><U+001B>[2J\n",
    );
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(
      readdirSync(auditDir).filter((n) => n.endsWith(".tmp")),
      [],
    );
  });

  it("refuses a missing path, empty text, and oversized text", async () => {
    await assert.rejects(
      createReportTool("").execute("t", { content: "x" }),
      /No valid report file/,
    );
    const file = join(auditDir, "limits.md");
    assert.throws(() => writeReportFile(file, ""), /empty/);
    assert.throws(() => writeReportFile(file, "x".repeat(11), 10), /limit/);
    assert.equal(lstatSync(file, { throwIfNoEntry: false }), undefined);
  });

  it("does not write through a symlink at the report path", () => {
    mkdirSync(auditDir, { recursive: true });
    const target = join(root, "victim.txt");
    writeFileSync(target, "untouched");
    const link = join(auditDir, "linked.md");
    symlinkSync(target, link);
    assert.throws(() => writeReportFile(link, "pwned"), /not a regular file/);
    assert.equal(readFileSync(target, "utf8"), "untouched");
  });
});

// oxlint-disable-next-line typescript/no-explicit-any -- test helper calls tool definitions directly
async function run(def: any, params: unknown, signal?: AbortSignal) {
  // Pass a context with a host cwd, as pi does: the tools must still run in /work.
  const ctx = { cwd: "/Users/nobody/host-only-dir" };
  const result = await def.execute("t1", params, signal, undefined, ctx);
  return result.content
    .filter((c: { type: string }) => c.type === "text")
    .map((c: { text: string }) => c.text)
    .join("\n");
}

describe("sandboxTool context", () => {
  it("hands the wrapped tool /work as cwd, not the child's host cwd", async () => {
    class Ctx {
      #secret = "kept";
      cwd = "/Users/nobody/host-only-dir";
      reveal() {
        return this.#secret;
      }
    }
    let seen: { cwd?: string; reveal?: string } = {};
    const fake = {
      name: "fake",
      label: "Fake",
      description: "fake",
      parameters: {},
      async execute(
        _id: string,
        _p: unknown,
        _s: unknown,
        _u: unknown,
        ctx: Ctx,
      ) {
        seen = { cwd: ctx.cwd, reveal: ctx.reveal() };
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    // oxlint-disable-next-line typescript/no-explicit-any -- minimal fake tool definition
    const tool = sandboxTool(fake as any, {
      name: "sandbox_fake",
      extra: "",
      containerValid: true,
    });
    await tool.execute("t", {}, undefined, undefined, new Ctx() as never);
    assert.deepEqual(seen, { cwd: "/work", reveal: "kept" });
  });
});

describe("sandboxTool without a container", () => {
  it("refuses to run instead of falling back to the host", async () => {
    const tool = sandboxTool(
      createBashToolDefinition("/work", {
        operations: createContainerBashOps(""),
      }),
      {
        name: "sandbox_bash",
        extra: "",
        containerValid: false,
      },
    );
    assert.equal(tool.name, "sandbox_bash");
    await assert.rejects(run(tool, { command: "echo hi" }), /Refusing to run/);
  });
});

describe("container tools (docker)", { skip: skipUnlessDocker }, () => {
  let sandbox: Sandbox;
  // oxlint-disable-next-line typescript/no-explicit-any -- tool definitions under test
  let bash: any, read: any, ls: any;

  before(async () => {
    sandbox = await createSandbox({
      name: "test tools",
      id: Math.random().toString(16).slice(2, 8),
      network: "offline",
    });
    await docker([
      "exec",
      "-u",
      SANDBOX_USER,
      sandbox.container,
      "sh",
      "-c",
      "mkdir -p /work/src && printf 'evil\\033[2J\\342\\200\\256txt\\n' > /work/src/a.txt",
    ]);
    const opts = { extra: "", containerValid: true };
    bash = sandboxTool(
      createBashToolDefinition("/work", {
        operations: createContainerBashOps(sandbox.container),
        exposeSessionEnvironment: false,
      }),
      { ...opts, name: "sandbox_bash" },
    );
    read = sandboxTool(
      createReadToolDefinition("/work", {
        operations: createContainerReadOps(sandbox.container),
      }),
      { ...opts, name: "sandbox_read" },
    );
    ls = sandboxTool(
      createLsToolDefinition("/work", {
        operations: createContainerLsOps(sandbox.container),
      }),
      { ...opts, name: "sandbox_ls" },
    );
  });

  after(async () => {
    if (sandbox) await destroySandbox(sandbox);
  });

  it("bash runs inside the container as the sandbox user with no host env", async () => {
    const out = await run(bash, {
      command: "hostname; id -u; pwd; env | grep -c '^PI_' || true",
    });
    assert.match(out, /^sandbox$/m);
    assert.match(out, /^10001$/m);
    assert.match(out, /^\/work$/m);
    assert.match(out, /^0$/m);
  });

  it("read and ls see container files and sanitize them", async () => {
    const text = await run(read, { path: "src/a.txt" });
    assert.match(text, /evil<U\+001B>\[2J<U\+202E>txt/);
    assert.match(await run(ls, { path: "src" }), /a\.txt/);
  });

  it("cannot reach host files", async () => {
    const hostSecret = `${homedir()}/.pi/agent/auth.json`;
    await assert.rejects(run(read, { path: hostSecret }));
    const out = await run(bash, {
      command: `test -e '${hostSecret}' && echo FOUND || echo absent`,
    });
    assert.match(out, /absent/);
  });

  it("timeout kills the whole process group inside the container", async () => {
    await assert.rejects(
      run(bash, { command: "sleep 300 & sleep 300", timeout: 2 }),
      /timed out|timeout/i,
    );
    await new Promise((r) => setTimeout(r, 1000));
    const ps = await docker([
      "exec",
      sandbox.container,
      "sh",
      "-c",
      "pgrep -c sleep || true",
    ]);
    // Only the container's own `sleep <ttl>` main process remains.
    assert.equal(ps.stdout.trim(), "1");
  });

  it("abort kills the command", async () => {
    const controller = new AbortController();
    const pending = run(bash, { command: "sleep 300" }, controller.signal);
    setTimeout(() => controller.abort(), 1000);
    await assert.rejects(pending, /abort/i);
    await new Promise((r) => setTimeout(r, 1000));
    const ps = await docker([
      "exec",
      sandbox.container,
      "sh",
      "-c",
      "pgrep -c sleep || true",
    ]);
    assert.equal(ps.stdout.trim(), "1");
  });
});
