import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  buildConsultTask,
  createConsult,
  parseConsultVerdict,
  readSkill,
} from "../test-coordinator/consult.ts";
import type { TestRequest } from "../test-coordinator/coordinator.ts";
import {
  type OneShotInput,
  oneShotArgs,
  runOneShot,
} from "../test-coordinator/oneshot.ts";
import { parseTestRules } from "../test-coordinator/rules.ts";

const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "tc-consult-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("parseConsultVerdict", () => {
  it("takes the last JSON object after free text", () => {
    const v = parseConsultVerdict(
      'I read playwright.config.ts. {"groups":["x"],"reason":"draft"}\nFinal:\n{"groups": ["port-3000", "port-3000"], "reason": "webServer on 3000"}',
    );
    assert.deepEqual(v, { groups: ["port-3000"], reason: "webServer on 3000" });
  });

  it("accepts unknown and an empty list", () => {
    assert.equal(
      parseConsultVerdict('{"groups":"unknown","reason":"opaque"}').groups,
      "unknown",
    );
    assert.deepEqual(
      parseConsultVerdict('{"groups":[],"reason":"in-memory"}').groups,
      [],
    );
  });

  it("rejects missing, malformed, and unsafe verdicts", () => {
    assert.throws(() => parseConsultVerdict("no idea"), /no JSON/);
    assert.throws(
      () => parseConsultVerdict('{"groups": "maybe"}'),
      /list or "unknown"/,
    );
    assert.throws(
      () => parseConsultVerdict('{"groups": ["Bad Name"]}'),
      /invalid group/,
    );
    assert.throws(
      () => parseConsultVerdict('{"groups": ["../../etc"]}'),
      /invalid group/,
    );
  });
});

describe("consult prompt", () => {
  it("names the command, scripts, opacity, and existing groups", () => {
    const task = buildConsultTask({
      command: "pnpm test:int",
      cwd: "/repo",
      scripts: [
        {
          name: "test:int",
          body: "turbo run int",
          packageJson: "/repo/package.json",
        },
      ],
      opaque: true,
      groups: ["browser", "postgres-5432"],
    });
    assert.match(task, /Command: pnpm test:int/);
    assert.match(task, /test:int \(\/repo\/package.json\): turbo run int/);
    assert.match(task, /cannot see into/);
    assert.match(task, /Existing groups: browser, postgres-5432/);
  });

  it("strips skill front matter and falls back when the skill is missing", () => {
    const d = dir();
    const skill = join(d, "SKILL.md");
    writeFileSync(skill, "---\nname: x\n---\n# Body\ntext\n");
    assert.equal(readSkill(skill), "# Body\ntext");
    assert.match(readSkill(join(d, "missing.md")), /conflict group names/);
  });

  it("createConsult passes the skill, the task, and the timeout to the runner", async () => {
    let seen: OneShotInput | undefined;
    const consult = createConsult({
      run: async (input) => {
        seen = input;
        return '{"groups":["db"],"reason":"resets schema"}';
      },
      rulesFor: () =>
        parseTestRules("groups:\n  browser:\n    commands: [playwright]\n"),
      timeoutMs: 1234,
    });
    const verdict = await consult({
      request: { cwd: "/repo", test: "make itest" } as TestRequest,
      chain: { segments: [], scripts: [], opaque: false },
      classification: {
        kind: "unmatched",
        groups: [],
        matches: [],
        opaque: false,
      },
    });
    assert.deepEqual(verdict, { groups: ["db"], reason: "resets schema" });
    assert.equal(seen?.timeoutMs, 1234);
    assert.equal(seen?.cwd, "/repo");
    assert.match(seen?.task ?? "", /Existing groups: browser/);
  });
});

describe("runOneShot", () => {
  const base = { systemPrompt: "sys", task: "classify", timeoutMs: 5_000 };

  /** A fake pi that prints these NDJSON event lines and exits 0. */
  const fakePi = (events: unknown[]) => {
    const file = join(dir(), "events.ndjson");
    writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
    // pi's own args are appended after these; sh ignores them past $1.
    return { bin: "sh", args: ["-c", 'cat "$1"', "sh", file] };
  };
  const assistant = (text: string, extra: Record<string, unknown> = {}) => ({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
      ...extra,
    },
  });

  it("builds an isolated read-only pi invocation", () => {
    const args = oneShotArgs({ ...base, cwd: "/" }, "/tmp/p.md");
    assert.equal(args[args.indexOf("--mode") + 1], "json");
    for (const flag of [
      "-p",
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
    ]) {
      assert.ok(args.includes(flag), flag);
    }
    assert.equal(args[args.indexOf("--tools") + 1], "read,ls,grep,find");
    assert.equal(args[args.length - 1], "classify");
  });

  it("returns the last assistant message's text, trimmed", async () => {
    const out = await runOneShot({
      ...base,
      cwd: dir(),
      command: fakePi([
        { type: "session" },
        { type: "message_end", message: { role: "user", content: [] } },
        assistant("reading files", { stopReason: "toolUse" }),
        { type: "tool_execution_start", toolName: "read" },
        assistant('  {"groups":[]}  '),
      ]),
    });
    assert.equal(out, '{"groups":[]}');
  });

  it("tees the raw event stream to streamPath", async () => {
    const streamPath = join(dir(), "llm", "stream.ndjson");
    const events = [{ type: "turn_start" }, assistant("ok")];
    await runOneShot({
      ...base,
      cwd: dir(),
      streamPath,
      command: fakePi(events),
    });
    const lines = readFileSync(streamPath, "utf8").trim().split("\n");
    assert.deepEqual(
      lines.map((l) => JSON.parse(l).type),
      ["turn_start", "message_end"],
    );
  });

  it("rejects when the last assistant message errored, like pi -p", async () => {
    await assert.rejects(
      runOneShot({
        ...base,
        cwd: dir(),
        command: fakePi([
          assistant("", { stopReason: "error", errorMessage: "overloaded" }),
        ]),
      }),
      /overloaded/,
    );
    await assert.rejects(
      runOneShot({
        ...base,
        cwd: dir(),
        command: fakePi([assistant("half", { stopReason: "length" })]),
      }),
      /truncated/,
    );
  });

  it("rejects when no assistant message arrived", async () => {
    await assert.rejects(
      runOneShot({ ...base, cwd: dir(), command: fakePi([{ type: "x" }]) }),
      /no assistant message/,
    );
  });

  it("rejects on a non-zero exit with stderr", async () => {
    await assert.rejects(
      runOneShot({
        ...base,
        cwd: dir(),
        command: { bin: "sh", args: ["-c", "echo boom >&2; exit 3", "sh"] },
      }),
      /exit 3: boom/,
    );
  });

  it("kills the process on timeout", async () => {
    const started = Date.now();
    await assert.rejects(
      runOneShot({
        ...base,
        timeoutMs: 300,
        cwd: dir(),
        command: { bin: "sh", args: ["-c", "sleep 10", "sh"] },
      }),
      /timed out/,
    );
    assert.ok(Date.now() - started < 3_000);
  });

  it("rejects on abort", async () => {
    const ac = new AbortController();
    const p = runOneShot({
      ...base,
      cwd: dir(),
      signal: ac.signal,
      command: { bin: "sh", args: ["-c", "sleep 10", "sh"] },
    });
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(p, /aborted/);
  });
});
