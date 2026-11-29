#!/usr/bin/env bun
/**
 * Prompt budget check: measures the fixed prompt (tool schemas, system prompt,
 * skills catalog, context files) that every model call carries, for a main
 * session and for an `implement` subagent child, and fails when a budget is
 * exceeded or a known cost guard is off.
 *
 * No model request is sent: a probe extension captures the provider payload
 * in before_provider_request and exits the process before the HTTP call.
 *
 *   bun scripts/prompt-budget.ts [--cwd <project>] [--json]
 *
 * Token counts are estimates (chars / 3.6). Budgets sit ~10% above the values
 * measured on 2026-11-25 after the usage audit; raise one only on purpose.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { __test__ } from "../extensions/subagents/index.ts";

const BUDGETS = {
  // Measured 2026-11-25 (pi-chat, after the AGENTS.md trim): main 23.0k (tools 15.2k,
  // 26 skills 4.0k; 27 and 4.4k in the dotfiles cwd); implement child 9.2k
  // (tools 5.1k incl. subagent-done control tools, no catalog).
  main: { total: 25_300, tools: 16_700, skills: 4_900 },
  child: { total: 10_200, tools: 5_600, skills: 0 },
} as const;

const AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const CHARS_PER_TOKEN = 3.6;
const PROBE_TIMEOUT_MS = 90_000;

const tok = (chars: number) => Math.round(chars / CHARS_PER_TOKEN);
const say = (line: string) => process.stdout.write(`${line}\n`);

interface Capture {
  tools: Array<[string, number]>;
  system: string;
}

interface Measure {
  name: string;
  tools: number;
  system: number;
  skills: number;
  total: number;
  skillCount: number;
  contextFiles: string[];
  topTools: string;
}

function parseArgs(argv: string[]): { cwd: string; json: boolean } {
  let cwd = join(homedir(), "personal", "projects", "pi-chat");
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--cwd" && argv[i + 1]) cwd = resolve(argv[++i]);
    else if (argv[i] === "--json") json = true;
  }
  if (!existsSync(cwd)) cwd = process.cwd();
  return { cwd, json };
}

/** Temp HOME: keeps chat bridges and other side-effecting extensions inert, but
 * links the skill and config dirs that shape the prompt. */
function makeHome(root: string): string {
  const home = join(root, "home");
  spawnSync("mkdir", ["-p", home]);
  for (const name of [".agents", ".pi-lens", ".gitconfig"]) {
    const real = join(homedir(), name);
    if (existsSync(real)) symlinkSync(real, join(home, name));
  }
  return home;
}

const PROBE_SOURCE = `
import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("before_provider_request", (event) => {
    const p = event.payload ?? {};
    const tools = (p.tools ?? []).map((t) => [t.name, JSON.stringify(t).length]);
    const system = Array.isArray(p.system) ? p.system.map((s) => s.text ?? "").join("\\n") : String(p.system ?? "");
    writeFileSync(process.env.PROMPT_BUDGET_OUT, JSON.stringify({ tools, system }));
    process.exit(0);
  });
}
`;

/** The user's PATH without node_modules/.bin, so `npm run budget` measures the
 * installed pi, not the older dev-dependency copy that npm puts first. */
const USER_PATH = (process.env.PATH ?? "")
  .split(":")
  .filter((dir) => !dir.includes("node_modules/.bin"))
  .join(":");

function piVersion(): string {
  const res = spawnSync("pi", ["--version"], {
    env: { ...process.env, PATH: USER_PATH },
    encoding: "utf8",
    timeout: 10_000,
  });
  return (res.stdout ?? "").trim() || "unknown";
}

function runProbe(opts: {
  command: string;
  cwd: string;
  home: string;
  out: string;
}): Capture {
  const res = spawnSync("sh", ["-c", opts.command], {
    cwd: opts.cwd,
    env: {
      ...process.env,
      PATH: USER_PATH,
      HOME: opts.home,
      PI_CODING_AGENT_DIR: AGENT_DIR,
      PROMPT_BUDGET_OUT: opts.out,
    },
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  if (!existsSync(opts.out)) {
    const tail = `${res.stderr ?? ""}${res.stdout ?? ""}`
      .trim()
      .split("\n")
      .slice(-5)
      .join("\n");
    throw new Error(`probe captured nothing (exit ${res.status}):\n${tail}`);
  }
  return JSON.parse(readFileSync(opts.out, "utf8")) as Capture;
}

function measure(name: string, cap: Capture): Measure {
  const toolChars = cap.tools.reduce((sum, [, n]) => sum + n, 0);
  const skillsBlock =
    cap.system.match(/<available_skills>[\s\S]*?<\/available_skills>/)?.[0] ??
    "";
  const top = [...cap.tools]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([n, c]) => `${n}:${tok(c)}`)
    .join(" ");
  return {
    name,
    tools: tok(toolChars),
    system: tok(cap.system.length),
    skills: tok(skillsBlock.length),
    total: tok(toolChars + cap.system.length),
    skillCount: (skillsBlock.match(/<skill>/g) ?? []).length,
    contextFiles: [
      ...cap.system.matchAll(/<project_instructions path="([^"]+)"/g),
    ].map((m) => m[1]),
    topTools: top,
  };
}

function childCommand(root: string, probe: string): string {
  // Same profile lookup the spawn path uses (project, global, then bundled).
  const implement = __test__.loadAgentDefaults("implement");
  if (!implement?.tools)
    throw new Error("implement profile not found or has no tools");
  const toolAllowlist = __test__.buildSubagentToolAllowlist(implement.tools);
  // The launch always loads subagent-done.ts (ask_question, request_test).
  const parts: string[] = [
    "pi",
    "-e",
    `'${join(AGENT_DIR, "extensions", "subagents", "subagent-done.ts")}'`,
  ];
  __test__.applySandboxToParts(
    parts,
    {
      agent: "implement",
      toolAllowlist,
      noSkills: __test__.shouldDropSkillCatalog({
        toolAllowlist,
        profileSkills: implement.skills,
        sandbox: false,
      }),
      model: implement.model ?? null,
      thinking: implement.thinking ?? null,
      systemPromptMode: implement.systemPromptMode ?? "append",
      identity: implement.body ?? null,
      spawnable: null,
      autoExit: true,
      cwd: null,
      agentDir: null,
    },
    { artifactDir: root, name: "prompt-budget" },
  );
  return `${parts.join(" ")} -e '${probe}' -p --no-session 'budget probe'`;
}

function main(): void {
  const { cwd, json } = parseArgs(process.argv.slice(2));
  const root = mkdtempSync(join(tmpdir(), "prompt-budget-"));
  const failures: string[] = [];
  const warnings: string[] = [];
  try {
    const home = makeHome(root);
    const probe = join(root, "probe.mjs");
    writeFileSync(probe, PROBE_SOURCE);

    const main = measure(
      "main",
      runProbe({
        command: `pi -p --no-session --model anthropic/claude-opus-5-5 --thinking high -e '${probe}' 'budget probe'`,
        cwd,
        home,
        out: join(root, "main.json"),
      }),
    );
    const child = measure(
      "child (implement)",
      runProbe({
        command: childCommand(root, probe),
        cwd,
        home,
        out: join(root, "child.json"),
      }),
    );

    for (const [m, budget] of [
      [main, BUDGETS.main],
      [child, BUDGETS.child],
    ] as const) {
      for (const key of ["total", "tools", "skills"] as const) {
        if (m[key] > budget[key]) {
          failures.push(
            `${m.name}: ${key} ≈${m[key]} tok > budget ${budget[key]}`,
          );
        }
      }
      const real = m.contextFiles.map((f) => {
        try {
          return realpathSync(f);
        } catch {
          return f;
        }
      });
      if (new Set(real).size !== real.length) {
        failures.push(
          `${m.name}: the same AGENTS.md is loaded twice (extensions/context-dedupe not loaded?) (${m.contextFiles.join(", ")})`,
        );
      }
    }

    // pi-lens must keep its turn-end findings in history, or every turn after
    // one with findings rewrites the whole prompt cache (2026-11-25 audit).
    try {
      const cfg: unknown = JSON.parse(
        readFileSync(join(homedir(), ".pi-lens", "config.json"), "utf8"),
      );
      const ci: unknown =
        cfg && typeof cfg === "object"
          ? Reflect.get(cfg, "contextInjection")
          : null;
      if (!ci || typeof ci !== "object" || Reflect.get(ci, "retain") !== true) {
        failures.push(
          "~/.pi-lens/config.json: contextInjection.retain is not true (prompt cache rewrites every turn)",
        );
      }
    } catch {
      failures.push(
        "~/.pi-lens/config.json missing or invalid: contextInjection.retain must be true",
      );
    }

    const pi = piVersion();
    if (json) {
      say(
        JSON.stringify(
          { cwd, pi, main, child, budgets: BUDGETS, failures, warnings },
          null,
          2,
        ),
      );
    } else {
      say(
        `Prompt budget (pi ${pi}, cwd ${cwd}; ≈tokens = chars/${CHARS_PER_TOKEN})`,
      );
      for (const m of [main, child]) {
        const b = m === main ? BUDGETS.main : BUDGETS.child;
        say(
          `  ${m.name.padEnd(18)} total ${String(m.total).padStart(6)}/${b.total}  tools ${String(m.tools).padStart(6)}/${b.tools}  ` +
            `skills ${String(m.skills).padStart(5)}/${b.skills} (${m.skillCount} listed)  system ${m.system}`,
        );
        say(`  ${"".padEnd(18)} top tools: ${m.topTools}`);
      }
      for (const w of warnings) say(`WARN ${w}`);
      for (const f of failures) say(`FAIL ${f}`);
      say(failures.length ? `${failures.length} budget check(s) failed` : "OK");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  process.exit(failures.length ? 1 : 0);
}

main();
