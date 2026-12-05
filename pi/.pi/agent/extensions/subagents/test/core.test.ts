// @ts-nocheck -- focused runtime tests use a minimal structural ExtensionAPI mock.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";

import subagentsExtension, {
  __test__,
  DEFAULT_SUBAGENT_MODEL,
} from "../index.ts";
import {
  loadoutSidecarPath,
  readSubagentLoadout,
  type SubagentLoadout,
  writeSubagentLoadout,
} from "../session.ts";
import {
  capturePane,
  createWindow,
  killWindow,
  POOL_SESSION,
  sanitizeWindowName,
  sendMessage,
  tmuxAvailable,
  windowAlive,
  windowTarget,
} from "../tmux-pool.ts";
import {
  exitStatusFile,
  lastErrorLine,
  pollForExit,
  sendLongCommand,
  shellEscape,
  wrapSubagentCommand,
} from "../tmux.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("tmux pool", () => {
  it("uses one _pi-agents session and safe task-oriented window names", () => {
    assert.equal(POOL_SESSION, "_pi-agents");
    assert.equal(
      sanitizeWindowName("OAuth Refresh: Worker #1"),
      "oauth-refresh-worker-1",
    );
    assert.equal(windowTarget("OAuth Refresh"), "=_pi-agents:=oauth-refresh");
  });

  // Regression: without `=`, tmux resolves a missing window name as a prefix or
  // glob, so killing `plan` removed an unrelated `plan-043707-a` window.
  it(
    "kills only the exact window name, never a prefix match",
    { skip: !tmuxAvailable() },
    () => {
      const base = `pi-prefix-${process.pid}`;
      const longer = createWindow(`${base}-a`, tmpdir());
      try {
        killWindow(base);
        assert.equal(windowAlive(longer), true);
      } finally {
        killWindow(longer);
      }
    },
  );

  it("shell-escapes single quotes", () => {
    assert.equal(shellEscape("it's fine"), "'it'\\''s fine'");
  });

  // Regression: `tmux display-message -t <missing-window>` exits 0 and falls back
  // to the session's current window. Liveness must therefore be an exact match
  // against list-windows, or dead agents look alive, pollForExit never finishes,
  // and steer messages land in another agent's window.
  it(
    "reports a killed window as dead and refuses to steer it",
    { skip: !tmuxAvailable() },
    () => {
      const name = `pi-subagent-test-${process.pid}`;
      createWindow(name, process.cwd());
      assert.equal(windowAlive(name), true);

      killWindow(name);
      assert.equal(windowAlive(name), false);
      assert.equal(capturePane(name, 3), "");
      assert.equal(sendMessage(name, "should not be delivered"), false);
    },
  );
});

// Regression: a subagent killed by SIGTERM (exit 143) left its tmux window at
// a shell prompt with no .exit sidecar and no sentinel line, so pollForExit
// reported it as running forever. Each case launches a wrapped command in a
// real window, ends it the given way, and checks what the watcher reports.
describe("crash detection", () => {
  const launch = (label: string, command: string) => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-crash-"));
    tempDirs.push(dir);
    const name = `pi-crash-test-${label}-${process.pid}`;
    const session = join(dir, "child.jsonl");
    const surface = createWindow(name, dir);
    const scriptPath = join(dir, "launch.sh");
    sendLongCommand(
      surface,
      wrapSubagentCommand(command, exitStatusFile(session)),
      { scriptPath },
    );
    return { name, surface, session, scriptPath };
  };
  const pgrep = (args: string[]): string | undefined => {
    try {
      return execFileSync("pgrep", args, { encoding: "utf8" })
        .trim()
        .split("\n")[0];
    } catch {
      return undefined; // pgrep exits 1 when nothing matches
    }
  };
  const killJob = async (scriptPath: string, signal: "TERM" | "KILL") => {
    // Find the launch script by path (not "first child of the pane shell": prompt hooks spawn
    // short-lived children too), and signal its process group only once its `sleep` runs, so
    // everything before it (the stderr line) has already happened.
    for (let i = 0; i < 150; i++) {
      const script = pgrep(["-f", `bash ${scriptPath}`]);
      if (script && pgrep(["-g", script, "-x", "sleep"])) {
        execFileSync("kill", [`-${signal}`, `-${script}`]);
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("launch script never reached its sleep");
  };
  const watch = (surface: string, session: string) =>
    pollForExit(surface, AbortSignal.timeout(10_000), {
      interval: 200,
      sessionFile: session,
    });

  it(
    "reports SIGTERM as a crash with the last error line",
    { skip: !tmuxAvailable() },
    async () => {
      const { name, surface, session, scriptPath } = launch(
        "term",
        "echo 'Error: extension ctx is stale after session replacement or reload' >&2; sleep 30",
      );
      try {
        await killJob(scriptPath, "TERM");
        const result = await watch(surface, session);
        assert.equal(result.reason, "crashed");
        assert.equal(result.exitCode, 143);
        assert.match(result.errorMessage ?? "", /signal 15/);
        assert.match(result.errorMessage ?? "", /extension ctx is stale/);
      } finally {
        killWindow(name);
      }
    },
  );

  it(
    "reports SIGKILL as a crash even though no exit status is written",
    { skip: !tmuxAvailable() },
    async () => {
      const { name, surface, session, scriptPath } = launch("kill", "sleep 30");
      try {
        await killJob(scriptPath, "KILL");
        const result = await watch(surface, session);
        assert.equal(result.reason, "crashed");
        assert.equal(existsSync(exitStatusFile(session)), false);
        assert.match(
          result.errorMessage ?? "",
          /without reporting an exit status/,
        );
      } finally {
        killWindow(name);
      }
    },
  );

  it(
    "reports a non-zero exit as a crash and a zero exit as done",
    { skip: !tmuxAvailable() },
    async () => {
      const failed = launch("fail", "sleep 0.5; (exit 3)");
      const clean = launch("clean", "sleep 0.5");
      try {
        const [bad, good] = await Promise.all([
          watch(failed.surface, failed.session),
          watch(clean.surface, clean.session),
        ]);
        assert.equal(bad.reason, "crashed");
        assert.equal(bad.exitCode, 3);
        assert.deepEqual(good, { reason: "sentinel", exitCode: 0 });
        // The status file is consumed so a later resume can't reread it.
        assert.equal(existsSync(exitStatusFile(clean.session)), false);
      } finally {
        killWindow(failed.name);
        killWindow(clean.name);
      }
    },
  );

  it("prefers real error output over the shell's signal notice", () => {
    const screen = [
      "working…",
      "Error: extension ctx is stale after session replacement or reload",
      "zsh: terminated  pi --session x",
      "__SUBAGENT_DONE_143__",
    ].join("\n");
    assert.equal(
      lastErrorLine(screen),
      "Error: extension ctx is stale after session replacement or reload",
    );
    assert.equal(
      lastErrorLine("zsh: killed  bash launch.sh"),
      "zsh: killed  bash launch.sh",
    );
    assert.equal(lastErrorLine("all good"), null);
  });

  it("presents a crash as a crash, not as a completed result", () => {
    const text = __test__.resolveResultPresentation(
      {
        exitCode: 143,
        elapsed: 42,
        summary: "Halfway through the refactor.",
        errorMessage: "Sub-agent process exited with code 143 (signal 15).",
        crashed: true,
      },
      "lane-a",
    );
    assert.match(text, /^Sub-agent "lane-a" crashed after/);
    assert.match(text, /exit code 143/);
    assert.match(
      text,
      /Last message before the crash:\nHalfway through the refactor\./,
    );
    assert.doesNotMatch(text, /auto-retry exhausted|completed/);
  });

  it("tells the orchestrator to retry fresh on failure, not on success", () => {
    const base = { elapsed: 5, summary: "report" };
    const failures = [
      { ...base, exitCode: 143, crashed: true, errorMessage: "killed" },
      { ...base, exitCode: 1, errorMessage: "rate limited" },
      { ...base, exitCode: 2 },
    ];
    for (const result of failures) {
      const text = __test__.resolveResultPresentation(result, "lane-a");
      assert.ok(text.includes(__test__.RETRY_GUIDANCE), text);
      assert.match(text, /\n\nFollow up with subagent_message[\s\S]+$/);
    }
    const ok = __test__.resolveResultPresentation(
      { ...base, exitCode: 0 },
      "lane-a",
    );
    assert.ok(!ok.includes(__test__.RETRY_GUIDANCE));
    assert.match(__test__.RETRY_GUIDANCE, /fresh subagent/);
    assert.match(
      __test__.RETRY_GUIDANCE,
      /worktree|uncommitted|running process/,
    );
  });
});

describe("automatic resume after a crash", () => {
  const { shouldAutoResume, crashResumeMessage, MAX_CRASH_RESUMES } = __test__;
  const piChild = {
    interactive: false,
    artifactDir: "/tmp/artifacts",
    crashResumes: 0,
  };
  const crash = { crashed: true, exitCode: 143 };

  it("resumes a pi child that crashed mid-turn", () => {
    assert.equal(shouldAutoResume(piChild, crash), true);
  });

  it("stops after MAX_CRASH_RESUMES attempts in a row", () => {
    assert.equal(MAX_CRASH_RESUMES, 2);
    assert.equal(
      shouldAutoResume({ ...piChild, crashResumes: 1 }, crash),
      true,
    );
    assert.equal(
      shouldAutoResume({ ...piChild, crashResumes: MAX_CRASH_RESUMES }, crash),
      false,
    );
  });

  it("leaves clean exits, closes, Ctrl+C, user-driven and Claude children alone", () => {
    assert.equal(
      shouldAutoResume(piChild, { crashed: false, exitCode: 0 }),
      false,
    );
    assert.equal(shouldAutoResume(piChild, { exitCode: 1 }), false);
    assert.equal(
      shouldAutoResume(piChild, { crashed: true, exitCode: 130 }),
      false,
    );
    assert.equal(
      shouldAutoResume({ ...piChild, closeReason: "orchestrator" }, crash),
      false,
    );
    assert.equal(
      shouldAutoResume({ ...piChild, interactive: true }, crash),
      false,
    );
    assert.equal(shouldAutoResume({ ...piChild, cli: "claude" }, crash), false);
    assert.equal(
      shouldAutoResume({ ...piChild, artifactDir: undefined }, crash),
      false,
    );
  });

  it("tells the resumed child why it restarted and to re-check its work", () => {
    const text = crashResumeMessage({
      exitCode: 143,
      errorMessage: "Sub-agent process exited with code 143 (signal 15).",
    });
    assert.match(text, /crashed \(exit 143\)/);
    assert.match(text, /git status/);
    assert.match(text, /continue the original task/);
  });
});

describe("profiles and sandbox loadout", () => {
  it("loads the bundled general profile and derives a task name", () => {
    const profile = __test__.loadAgentDefaults("general");
    assert.ok(profile);
    assert.match(profile.tools, /ffgrep/);
    assert.equal(
      __test__.taskName("Investigate OAuth refresh failures now"),
      "investigate-oauth-refresh-failures-now",
    );
  });

  it("persists shared/worktree metadata for safe resume", () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-loadout-"));
    tempDirs.push(dir);
    const session = join(dir, "child.jsonl");
    const loadout: SubagentLoadout = {
      agent: "implement",
      toolAllowlist: "read,edit,ask_question",
      model: null,
      thinking: null,
      systemPromptMode: "append",
      identity: "Implement carefully",
      spawnable: null,
      autoExit: true,
      cwd: "/tmp/project",
      agentDir: null,
      isolation: "worktree",
      worktree: {
        id: "token-fix",
        path: "/tmp/token-fix",
        branch: "_wt/token-fix",
      },
      context: "Only touch auth files",
      profile: "implement",
    };
    writeSubagentLoadout(session, loadout);
    assert.ok(existsSync(loadoutSidecarPath(session)));
    assert.deepEqual(readSubagentLoadout(session), loadout);
  });

  it("resolves verified local tool extensions", () => {
    for (const tool of [
      "ffgrep",
      "fffind",
      "web_search",
      "qmd_search",
      "lens_diagnostics",
    ]) {
      const path = __test__.getToolExtensionPath(tool);
      assert.ok(path, `${tool} should resolve`);
      assert.ok(existsSync(path), `${tool} backing extension should exist`);
    }
  });
});

describe("model selection", () => {
  it("pins every bundled profile to an anthropic model", () => {
    for (const name of [
      "general",
      "explore",
      "research",
      "review",
      "implement",
    ]) {
      const profile = __test__.loadAgentDefaults(name);
      assert.ok(profile, `${name} profile should load`);
      assert.match(
        profile.model ?? "",
        /^anthropic\//,
        `${name} must run on Claude`,
      );
    }
  });

  it("falls back to Claude rather than the session default", () => {
    // A profile with no `model:` must not inherit settings.json's default
    // provider, which is currently openai-codex.
    assert.match(DEFAULT_SUBAGENT_MODEL, /^anthropic\/claude-/);
  });

  it("passes the resolved model through to the child command", () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-model-"));
    tempDirs.push(dir);
    const parts: string[] = ["pi"];
    __test__.applySandboxToParts(
      parts,
      {
        agent: "review",
        toolAllowlist: null,
        model: "anthropic/claude-opus-5",
        thinking: "high",
        systemPromptMode: null,
        identity: null,
        spawnable: null,
        autoExit: true,
        cwd: dir,
        agentDir: null,
      },
      { artifactDir: dir, name: "login-review" },
    );
    assert.match(parts.join(" "), /--model 'anthropic\/claude-opus-5:high'/);
  });
});

describe("child sandbox", () => {
  it("always grants the control tools the child needs to answer back", () => {
    const allowlist = __test__.buildSubagentToolAllowlist("read, ffgrep");
    assert.deepEqual(allowlist.split(",").sort(), [
      "ask_question",
      "ffgrep",
      "progress_update",
      "read",
      "request_test",
    ]);
    // No restriction requested → child keeps its default toolset.
    assert.equal(__test__.buildSubagentToolAllowlist(""), null);
  });

  it("replays a default-deny sandbox with only the backing extensions", () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-sandbox-"));
    tempDirs.push(dir);
    const parts: string[] = ["pi"];
    __test__.applySandboxToParts(
      parts,
      {
        agent: "research",
        toolAllowlist: "read,web_search,ffgrep,ask_question",
        model: "gpt-5.6",
        thinking: null,
        systemPromptMode: "append",
        identity: "Research carefully",
        spawnable: null,
        autoExit: true,
        cwd: dir,
        agentDir: null,
      },
      { artifactDir: dir, name: "auth-docs" },
    );

    const command = parts.join(" ");
    assert.match(command, /--no-extensions/);
    assert.match(command, /--tools 'read,web_search,ffgrep,ask_question'/);
    assert.match(command, /--model 'gpt-5\.6'/);
    assert.match(command, /--append-system-prompt/);

    const extensionArgs = parts.filter((_, index) => parts[index - 1] === "-e");
    const base = new Set(
      __test__
        .getChildBaseExtensionPaths("read,web_search,ffgrep,ask_question")
        .map(shellEscape),
    );
    const toolExtensions = extensionArgs.filter((arg) => !base.has(arg));
    assert.equal(
      toolExtensions.length,
      2,
      "web_search and ffgrep back one extension each",
    );
    for (const arg of extensionArgs) {
      assert.ok(existsSync(arg.replace(/^'|'$/g, "")));
    }
  });

  it("drops the skills catalog only when the loadout asks for it", () => {
    // The catalog costs ~5k tokens per child call; orchestrator-selected
    // skills arrive inlined in the kickoff, so restricted children skip it.
    const dir = mkdtempSync(join(tmpdir(), "subagent-noskills-"));
    tempDirs.push(dir);
    const spawn = (overrides: {
      toolAllowlist: string | null;
      noSkills?: boolean;
    }) => {
      const parts: string[] = ["pi"];
      __test__.applySandboxToParts(
        parts,
        {
          agent: "implement",
          model: null,
          thinking: null,
          systemPromptMode: null,
          identity: null,
          spawnable: null,
          autoExit: true,
          cwd: dir,
          agentDir: null,
          ...overrides,
        },
        { artifactDir: dir, name: "slice" },
      );
      return parts;
    };
    assert.ok(
      spawn({ toolAllowlist: "read,bash", noSkills: true }).includes(
        "--no-skills",
      ),
    );
    // Loadouts written before the flag existed resume unchanged.
    assert.ok(!spawn({ toolAllowlist: "read,bash" }).includes("--no-skills"));
    // An unrestricted spawn replays the parent's full setup.
    assert.ok(
      !spawn({ toolAllowlist: null, noSkills: true }).includes("--no-skills"),
    );
  });

  it("keeps skill discovery when the profile delivers /skill: prompts", () => {
    const drop = __test__.shouldDropSkillCatalog;
    assert.equal(
      drop({ toolAllowlist: "read", profileSkills: undefined, sandbox: false }),
      true,
    );
    assert.equal(
      drop({ toolAllowlist: "read", profileSkills: "tdd", sandbox: false }),
      false,
    );
    assert.equal(
      drop({ toolAllowlist: null, profileSkills: undefined, sandbox: false }),
      false,
    );
    // Container children already get --no-skills from CONTAINER_CHILD_FLAGS.
    assert.equal(
      drop({ toolAllowlist: "read", profileSkills: undefined, sandbox: true }),
      false,
    );
  });

  it("loads the base extensions in every default-deny child, pi-bash-bg only with bash", () => {
    // pi-vcc matters most: without it the child falls back to pi's
    // model-written summary, which is capped at 0.8 x reserveTokens and fails
    // once thinking plus summary outgrow it.
    const agentDir = mkdtempSync(join(tmpdir(), "subagent-agentdir-"));
    tempDirs.push(agentDir);
    const npm = join(agentDir, "npm", "node_modules");
    const vcc = join(npm, "@sting8k", "pi-vcc", "index.ts");
    const milk = join(npm, "@tomooshi", "condensed-milk-pi", "index.ts");
    const imageGuard = join(
      agentDir,
      "extensions",
      "image-media-type-guard.ts",
    );
    const schemaCompat = join(
      agentDir,
      "extensions",
      "anthropic-tool-schema-compat",
      "index.ts",
    );
    const progress = join(agentDir, "extensions", "progress", "index.ts");
    const bashBg = join(npm, "pi-bash-bg", "dist", "index.js");
    for (const file of [
      vcc,
      milk,
      imageGuard,
      schemaCompat,
      progress,
      bashBg,
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "export default () => {};\n");
    }
    const spawn = (toolAllowlist: string) => {
      const parts: string[] = ["pi"];
      __test__.applySandboxToParts(
        parts,
        {
          agent: "implement",
          toolAllowlist,
          model: null,
          thinking: null,
          systemPromptMode: null,
          identity: null,
          spawnable: null,
          autoExit: true,
          cwd: agentDir,
          agentDir: null,
        },
        { artifactDir: agentDir, name: "docs" },
      );
      return parts.filter((_, index) => parts[index - 1] === "-e");
    };
    const base = [vcc, milk, imageGuard, schemaCompat, progress].map(
      shellEscape,
    );
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      assert.deepEqual(spawn("read,bash,ask_question"), [
        ...base,
        shellEscape(bashBg),
      ]);
      assert.deepEqual(spawn("read,ls,ask_question"), base);
      // A missing extension is skipped rather than passed to pi as a bad -e.
      rmSync(milk);
      assert.deepEqual(
        spawn("read,ls,ask_question"),
        base.filter((arg) => arg !== shellEscape(milk)),
      );
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});

describe("extension registration", () => {
  it("registers spawn, message, close, list, and attach tools", () => {
    const tools: string[] = [];
    const commands: string[] = [];
    const api = {
      on() {},
      registerTool(definition: { name: string }) {
        tools.push(definition.name);
      },
      registerCommand(name: string) {
        commands.push(name);
      },
      registerMessageRenderer() {},
      sendUserMessage() {},
      sendMessage() {},
    };
    // The rule tools register only at depth 0. Clear the ambient depth so the
    // test passes when a subagent runs it too.
    const previousDepth = process.env.PI_SUBAGENT_DEPTH;
    delete process.env.PI_SUBAGENT_DEPTH;
    try {
      subagentsExtension(api);
    } finally {
      if (previousDepth !== undefined)
        process.env.PI_SUBAGENT_DEPTH = previousDepth;
    }
    assert.deepEqual(
      [
        "subagent",
        "subagent_message",
        "subagent_close",
        "subagents_list",
        "subagent_attach",
        // test coordinator, top-level session only
        "test_rule_dryrun",
        "test_rule_decide",
      ].sort(),
      tools.sort(),
    );
    assert.ok(commands.includes("subagent"));
    assert.ok(commands.includes("subagent-attach"));
    assert.ok(commands.includes("tests"));
  });
});

describe("external widget rows", () => {
  const strip = (s: string) => stripVTControlCharacters(s);
  const { renderSubagentWidgetLines, externalRowsHost, collectExternalRows } =
    __test__;

  afterEach(() => {
    externalRowsHost().sources.clear();
  });

  it("renders provider rows inside the Subagents box and counts running ones", () => {
    const lines = renderSubagentWidgetLines(
      [],
      70,
      [
        {
          status: "running",
          startedAt: 0,
          name: "Opus 5.5",
          tag: "plan r3k2",
          detail: "read plan.ts",
        },
        {
          status: "done",
          startedAt: 0,
          elapsedMs: 41_000,
          name: "Explorer",
          tag: "plan r3k2",
          detail: "context 3.2KB",
        },
        {
          status: "error",
          startedAt: 0,
          elapsedMs: 5_000,
          name: "GLM 5.2",
          tag: "plan r3k2 follow-up",
          detail: "stopped",
        },
      ],
      72_000,
    ).map(strip);
    assert.equal(lines.length, 5);
    assert.match(lines[0] ?? "", /^╭─ Subagents ─+ 1 running ─╮$/);
    assert.match(
      lines[1] ?? "",
      /^│ ⟳ 01:12 {2}Opus 5\.5 \(plan r3k2\) +read plan\.ts │$/,
    );
    assert.match(
      lines[2] ?? "",
      /^│ ✓ 00:41 {2}Explorer \(plan r3k2\) +context 3\.2KB │$/,
    );
    assert.match(
      lines[3] ?? "",
      /^│ ✗ 00:05 {2}GLM 5\.2 \(plan r3k2 follow-up\) +stopped │$/,
    );
    for (const line of lines) assert.equal(line.length, 70);
  });

  it("collects rows from every provider and survives a throwing one", () => {
    const host = externalRowsHost();
    host.sources.set("a", () => [
      { status: "running", startedAt: 0, name: "x" },
    ]);
    host.sources.set("b", () => {
      throw new Error("boom");
    });
    assert.deepEqual(
      collectExternalRows().map((r: { name: string }) => r.name),
      ["x"],
    );
  });

  it("registers itself as the host on load", () => {
    const pi = {
      on() {},
      registerTool() {},
      registerCommand() {},
      registerShortcut() {},
      registerMessageRenderer() {},
      events: { on() {}, emit() {} },
    } as unknown as Parameters<typeof subagentsExtension>[0];
    externalRowsHost().refresh = undefined;
    subagentsExtension(pi);
    assert.equal(typeof externalRowsHost().refresh, "function");
  });
});
