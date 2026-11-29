import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  buildDraftTask,
  createDrafter,
  parseDraftReply,
} from "../test-coordinator/drafter.ts";
import {
  applyAdditions,
  createDraft,
  decideDraft,
  type DraftEvidence,
  dryRunDraft,
  lineDiff,
  parseAdditions,
  readDraft,
  readRuleLog,
  undoRuleChange,
} from "../test-coordinator/rule-changes.ts";
import type { HistoryEntry } from "../test-coordinator/store.ts";

let root: string;
let globalFile: string;

const GLOBAL = `# shared rules
groups:
  browser:
    commands:
      - playwright # e2e
`;

function logs(): { firstLogPath: string; rerunLogPath: string } {
  const firstLogPath = join(root, "first.log");
  const rerunLogPath = join(root, "rerun.log");
  writeFileSync(firstLogPath, "Error: listen EADDRINUSE :::5432\n");
  writeFileSync(rerunLogPath, "1 passed\n");
  return { firstLogPath, rerunLogPath };
}

function evidence(
  cwd: string,
  command = "vitest --project int",
): DraftEvidence {
  return {
    requestId: "t-1",
    command,
    cwd,
    signature: "EADDRINUSE",
    overlapped: [{ requestId: "t-0", command: "vitest --project db", cwd }],
    ...logs(),
    window: { startedAt: 0, endedAt: 1 },
  };
}

function hist(cwd: string, command: string): HistoryEntry {
  return {
    requestId: `t-${command}`,
    sessionId: "s",
    repo: null,
    cwd,
    command,
    key: command,
    groups: [],
    classifiedBy: "rule",
    status: "passed",
    startedAt: 0,
    endedAt: 1,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tc-rules-"));
  globalFile = join(root, "test-conflicts.yaml");
  writeFileSync(globalFile, GLOBAL);
  process.env.PI_TEST_STATE_DIR = join(root, "state");
  process.env.PI_TEST_RULES_GLOBAL = globalFile;
  process.env.PI_MEMORY_DIR = join(root, "memory");
});

afterEach(() => {
  delete process.env.PI_TEST_STATE_DIR;
  delete process.env.PI_TEST_RULES_GLOBAL;
  delete process.env.PI_MEMORY_DIR;
  rmSync(root, { recursive: true, force: true });
});

describe("parseAdditions", () => {
  it("accepts a valid addition and dedupes", () => {
    assert.deepEqual(
      parseAdditions([{ group: "postgres-5432", commands: ["a", "a"] }]),
      [{ group: "postgres-5432", commands: ["a"], configFiles: [] }],
    );
  });

  it("rejects bad group names, empty additions, and bad regexes", () => {
    assert.throws(() => parseAdditions([]));
    assert.throws(() =>
      parseAdditions([{ group: "Bad Name", commands: ["x"] }]),
    );
    assert.throws(() => parseAdditions([{ group: "g", commands: [] }]));
    assert.throws(() => parseAdditions([{ group: "g", commands: ["/(/"] }]));
  });
});

describe("applyAdditions", () => {
  it("adds to an existing group, keeps comments, and is idempotent", () => {
    const add = [
      {
        group: "browser",
        commands: ["cypress", "playwright"],
        configFiles: [],
      },
    ];
    const once = applyAdditions(GLOBAL, add);
    assert.match(once, /# shared rules/);
    assert.match(once, /# e2e/);
    assert.match(once, /- cypress/);
    assert.equal(once.match(/playwright/g)?.length, 1);
    assert.equal(applyAdditions(once, add), once);
  });

  it("creates a group in an empty file", () => {
    const out = applyAdditions("", [
      { group: "pg", commands: ["x"], configFiles: ["docker-compose.yml"] },
    ]);
    assert.match(out, /pg:/);
    assert.match(out, /docker-compose\.yml/);
  });
});

describe("lineDiff", () => {
  it("marks added and removed lines", () => {
    assert.equal(lineDiff("a\nb\n", "a\nc\n"), "  a\n- b\n+ c");
    assert.equal(lineDiff("", "x\n"), "+ x");
  });
});

describe("drafts: dry run, decide, undo", () => {
  it("dry run lists exactly the requests whose class changes", () => {
    const cwd = join(root, "app");
    mkdirSync(cwd, { recursive: true });
    const draft = createDraft({
      target: "global",
      additions: [
        {
          group: "postgres",
          commands: ["vitest --project int"],
          configFiles: [],
        },
      ],
      rationale: "shared db",
      evidence: evidence(cwd),
    });
    const dry = dryRunDraft(draft, [
      hist(cwd, "vitest --project int"),
      hist(cwd, "vitest --project int"),
      hist(cwd, "vitest run"),
      hist(cwd, "playwright test"),
    ]);
    assert.equal(dry.checked, 3);
    assert.deepEqual(
      dry.changed.map((c) => [c.command, c.before, c.after]),
      [["vitest --project int", "unmatched", "conflict: postgres"]],
    );
  });

  it("decide requires a dry run and a reason", () => {
    const cwd = join(root, "app");
    mkdirSync(cwd, { recursive: true });
    const draft = createDraft({
      target: "global",
      additions: [{ group: "postgres", commands: ["x"], configFiles: [] }],
      rationale: "r",
      evidence: evidence(cwd),
    });
    assert.throws(
      () => decideDraft(draft.id, "approve", "because the dry run is fine"),
      /test_rule_dryrun/,
    );
    dryRunDraft(draft, []);
    assert.throws(() => decideDraft(draft.id, "approve", "ok"), /reason/);
  });

  it("approve writes the file and logs it; undo restores it exactly", () => {
    const cwd = join(root, "app");
    mkdirSync(cwd, { recursive: true });
    const draft = createDraft({
      target: "global",
      additions: [
        {
          group: "postgres",
          commands: ["vitest --project int"],
          configFiles: [],
        },
      ],
      rationale: "shared db",
      evidence: evidence(cwd),
    });
    dryRunDraft(draft, [hist(cwd, "vitest --project int")]);
    const msg = decideDraft(
      draft.id,
      "approve",
      "dry run: 1 request changes, the db suite, wanted",
    );
    assert.match(msg, /Undo with \/tests rules undo/);
    assert.match(readFileSync(globalFile, "utf8"), /postgres:/);
    assert.equal(readDraft(draft.id)?.status, "approved");
    const log = readRuleLog();
    assert.equal(log.length, 1);
    assert.equal(log[0]?.kind, "decision");

    undoRuleChange(draft.id);
    assert.equal(readFileSync(globalFile, "utf8"), GLOBAL);
    assert.equal(readDraft(draft.id)?.status, "undone");
    assert.throws(() => undoRuleChange(draft.id), /already undone/);
  });

  it("approve refuses when the file changed after the dry run", () => {
    const cwd = join(root, "app");
    mkdirSync(cwd, { recursive: true });
    const draft = createDraft({
      target: "global",
      additions: [{ group: "postgres", commands: ["x"], configFiles: [] }],
      rationale: "r",
      evidence: evidence(cwd),
    });
    dryRunDraft(draft, []);
    writeFileSync(globalFile, `${GLOBAL}\n# hand edit\n`);
    assert.throws(
      () => decideDraft(draft.id, "approve", "dry run: 0 changes, fine"),
      /changed since the dry run/,
    );
  });

  it("undo of a file the change created removes it; reject writes nothing", () => {
    rmSync(globalFile);
    const cwd = join(root, "app");
    mkdirSync(cwd, { recursive: true });
    const a = createDraft({
      target: "global",
      additions: [{ group: "pg", commands: ["x"], configFiles: [] }],
      rationale: "r",
      evidence: evidence(cwd),
    });
    dryRunDraft(a, []);
    decideDraft(a.id, "approve", "dry run: 0 changes, fine");
    assert.equal(existsSync(globalFile), true);
    undoRuleChange(a.id);
    assert.equal(existsSync(globalFile), false);

    const b = createDraft({
      target: "global",
      additions: [{ group: "pg", commands: ["x"], configFiles: [] }],
      rationale: "r",
      evidence: evidence(cwd),
    });
    dryRunDraft(b, []);
    decideDraft(b.id, "reject", "dry run: no request uses it");
    assert.equal(existsSync(globalFile), false);
    assert.throws(() => undoRuleChange(b.id), /no applied rule change/);
  });

  it("a repo target outside a git repo falls back to global", () => {
    const cwd = join(root, "plain");
    mkdirSync(cwd, { recursive: true });
    const d = createDraft({
      target: "repo",
      additions: [{ group: "pg", commands: ["x"], configFiles: [] }],
      rationale: "r",
      evidence: evidence(cwd),
    });
    assert.equal(d.target, "global");
    assert.equal(d.path, globalFile);
  });
});

describe("drafter", () => {
  it("task includes the evidence and existing groups", () => {
    const t = buildDraftTask(evidence("/x"), ["browser"]);
    assert.match(t, /EADDRINUSE :::5432/);
    assert.match(t, /vitest --project db/);
    assert.match(t, /browser/);
  });

  it("parses the last JSON line of a reply", () => {
    const r = parseDraftReply(
      'thinking...\n{"target":"repo","additions":[{"group":"pg","commands":["x"]}],"rationale":"port 5432"}',
    );
    assert.equal(r.target, "repo");
    assert.equal(r.additions[0]?.group, "pg");
    assert.throws(() => parseDraftReply("no json"));
    assert.throws(() =>
      parseDraftReply(
        '{"target":"elsewhere","additions":[{"group":"pg","commands":["x"]}],"rationale":"r"}',
      ),
    );
  });

  it("notifies with a draft on a good reply, and with an error on a bad one", async () => {
    const cwd = join(root, "app");
    mkdirSync(cwd, { recursive: true });
    const sent: Array<{ text: string; details: Record<string, unknown> }> = [];
    const notify = (text: string, details: Record<string, unknown>) =>
      sent.push({ text, details });
    const ev = {
      request: { requestId: "t-1", test: "vitest --project int", cwd },
      signature: "EADDRINUSE",
      overlapped: [],
      ...logs(),
      window: { startedAt: 0, endedAt: 1 },
    };
    const good = createDrafter({
      run: async () =>
        '{"target":"global","additions":[{"group":"pg","commands":["vitest --project int"]}],"rationale":"port"}',
      timeoutMs: 1000,
      notify,
    });
    await good(ev as never);
    assert.equal(sent.length, 1);
    assert.match(sent[0]?.text ?? "", /test_rule_dryrun/);
    const id = String(sent[0]?.details.draftId);
    assert.equal(readDraft(id)?.status, "pending");

    const bad = createDrafter({
      run: async () => {
        throw new Error("timeout");
      },
      timeoutMs: 1000,
      notify,
    });
    await bad(ev as never);
    assert.equal(sent.length, 2);
    assert.doesNotMatch(sent[1]?.text ?? "", /test_rule_dryrun/);
    assert.match(sent[1]?.text ?? "", /first\.log/);
  });
});
