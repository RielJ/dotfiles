# How Lauren Tan (poteto) codes with agents, and what to take from it

Researched 2026-11-22. Every number and quote below comes from her own words: talk transcripts, her X posts, or her repositories. Third-party write-ups were used only to locate claims, and anything that appears only there is marked *secondary*.

## Who she is

Lauren Tan (`poteto` on GitHub and X) was a tech lead and engineering manager at Netflix, then joined the React Compiler core team at Meta. She joined Cursor in March 2026. After SpaceX acquired Cursor in August 2026, she became a principal engineer and the engineering lead of Grok Bot at SpaceXAI. She wrote **pstack** (`cursor/plugins/pstack`), a set of skills, playbooks and principles for agents. Seven of its skills are already ported into `~/.pi/agent/skills/`.

## Sources

| Source | Type | Date |
|---|---|---|
| "All Code Is Slop (Except Mine)", AI Engineer CODE ([video](https://www.youtube.com/watch?v=O_zcc6Xl12g)) | talk, 17 min | 2026-11-11 |
| "How I merged 1000 PRs in a month" Maven workshop ([video](https://www.youtube.com/watch?v=Zc07HI9Ppxk)) | workshop, 57 min | 2026-08-24 |
| "How I shipped 2,500 PRs" ([X video](https://x.com/poteto/status/2102050467505430555)), recorded for Cursor Compile London | talk | 2026-09-21 |
| [X: how do you trust your agents' work more?](https://x.com/poteto/status/2111133080526495985) | post | 2026-10-16 |
| [X: the two skills everyone should use](https://x.com/poteto/status/2082874054483255805) | post | 2026-07-30 |
| `cursor/plugins/pstack` v0.15.46 (last commit 2026-11-19), `poteto/noodle`, `poteto/brainmaxxing`, `poteto/how`, `poteto/verification-skill-example` | code | — |

Her blog (no.lol) has no posts about AI; the newest is from 2020. Viral claims such as "50+ agents do the work of 20 engineers" or "97% of SpaceXAI engineers" appear in none of these sources. Don't repeat them.

## The numbers

- **Her own output.** In the workshop she says she shipped 1,000 PRs the month before, and woke up to about 20 PRs that had landed overnight. In the X video she says "2000" aloud while the tweet text says 2,500. At AI Engineer in November she said 3,000 PRs in one month. These counts overlap, so don't add them up.
- **Her team.** About 11,000 PRs a month and about 227 contributors in October. A stable release ships roughly once a day. The revert rate is "steady at about half a percent".
- **Setup cost.** "It took me six months to get to a point where I could ship thousands of pull requests." The Dune refactor alone took over 600 PRs, and she did it with "unlimited tokens" at an AI lab. She calls it a return-on-investment decision, not a free lunch.
- **Where the tokens go.** "Most of my token usage goes to verification."

## Her method in eight ideas

### 1. Fix each mistake where it can never happen again (the inverse pyramid)

Her central rule: when you correct an agent, don't add a line to AGENTS.md. Put the fix as high up this list as it will go. She puts most of her effort at the top:

1. **Codebase:** architecture, API design, types, refactoring, so that the mistake is impossible.
2. **Static analysis:** lint rules, compiler checks, tests, CI. "Very token efficient ways to catch issues ahead of time."
3. **Verification:** runtime checks and formal checks. In the AI Engineer talk this is its own layer. In the X post it sits inside static analysis.
4. **Prose:** rules, skills, AGENTS.md, Bugbot. "Anything that can't be enforced and requires agent judgment. Use it minimally."
5. **Human review:** "The hardest to scale." When a human reviewer keeps catching the same thing, treat that as a code smell. Ask how to turn it into a lint rule or a CI failure, or how to remove the problem entirely.

> "Every time we correct our agents, it turns into one of these deterministic checks … at some point you'll realize there's nothing left to review. And you can just let agents merge most of their own pull requests." (AI Engineer, about 09:00)

The order of the top two layers and the last one is the same in every source. In the workshop and the Compile video she groups rules, Bugbot and skills into one "soft" tier. The exact numbering of layers 3–5 comes from her slide as reported by Superbash, which is *secondary*.

### 2. The codebase is the agent's strongest memory

> "The code base is really like the best form of memory, because agents love to extend existing patterns that they see." (Compile)

Agents copy whatever looks like the established pattern, including workarounds, deprecated code and comments that explain a hack. "These will spread kind of like a virus … in a matter of a few days or a few weeks it has become like a de facto pattern for all agents." So she keeps the codebase "constantly kept in a state where you would be happy if an agent were to copy it", and proposes a **gardener** role on every team.

### 3. Make the shortcut the right path (Dune)

She built Dune, "Next.js for Electron apps … designed for agents to write", around the fact that agents always take the shortest path:

- **One way to build each kind of thing.** Each feature, entry point and transcript card has one conventional way to create it, and each feature lives in a single folder.
- **Blocked boundaries.** Imports between Electron's main and renderer code fail CI through a dependency-graph check.
- **Banned patterns.** `useEffect` is banned outside Dune's own APIs: "anything that requires nuance to use well often leads to slop … this problem has now been categorically eliminated." About 99% of code comments are banned, because agents used comments "as justification for why it wasn't going to solve the actual problem".
- **Error messages that point at the fix.** "Good and very helpful error messages telling the agent to fix the root cause rather than just patch around it."
- **The lint rule comes first.** For new bad patterns, write the lint rule before anything else, to "stop the bleeding". Clean up the old instances later.

> "It's actually very annoying to write code in GrokBot, but agents absorb all of that annoyance." (workshop)

### 4. Verification is the number-one skill

> "The most important skill that you should have in your toolbox when you work with agents is verification … it doesn't guarantee your agent writes good code, but it allows them to at least write correct code." (workshop)
>
> "Without it, you are the verifier … you're the bottleneck … there's really no way to parallelize."

Her setup, which she calls *control-glass*:

- **A driver.** The agent runs the real app over the Chrome DevTools Protocol. It can click, type, take screenshots, capture CPU traces and heap snapshots, and read the console.
- **A CLI inside the skill folder.** "Rather than have your agents create scripts every time that can differ between agent sessions … your agents will just use that every time." This cuts token use and makes the driver testable.
- **A feature map.** It works like a sitemap of every feature from the user's side: how to reach it, sub-features, shortcuts, and selectors. She calls it "a form of materialized memory". Without it the agent "would just be kind of flailing around".
- **A daily refresh.** A daily cloud-agent automation runs `/maintain-verification-skill` so the feature map keeps up with the app.

pstack can generate this setup for any project with `create-verification-skill`. Its rule: "A generated skill that was never executed is a draft, not a deliverable."

On top of the driver she layers TLA+ for flows across several devices, Lean for algorithms, property-based UI tests (Bombadil), and a fuzzing run on every release that opens and auto-merges fix PRs. She says formal methods are "certainly not a silver bullet", and that verification skills alone get you very far.

### 5. Review the evidence, not the diff

> "Our code review process has now really shrunk into looking at verification artifacts instead. So things like videos, screenshots, diagrams, formal verification." (AI Engineer)

pstack's `interrogate` skill turns this into a review standard: **"A finding survives only when a run proves it."** Each adversary works in its own worktree and reports the exact command, the output it printed, and the output the intent requires. The lead reruns every command. It keeps a finding only when the output shows the failure and the failure breaks the intent. Every dropped finding is counted with a reason.

### 6. Build skills from observed failures, then evaluate them like unit tests

Skills come from watching failures. Her examples are an agent guessing at a cause, not reading the relevant code, and claiming success without evidence. She finds them by reading tool calls and thinking blocks: "you don't want to just be a passive observer", be a "backseat driver".

Every skill change is evaluated:

- A coordinator agent writes a rubric of 3–6 criteria. The candidates never see it.
- Candidates run in **neutrally named folders**, and their prompts avoid words like eval, test, judge, rubric, benchmark or arena. "Agents can actually tell and when they do they change their behavior."
- The skill runs on several models.
- A **judge from a different model family** scores the results.
- The orchestrator reads the candidates' transcripts and grades what they did, not what they say they did.
- `/loop` repeats the eval until every criterion scores 10/10.

### 7. Build trust gradually

1. Start local with one to five agents, and watch every one. "The hardest to get out of."
2. Add verification skills until you trust the output.
3. Move to cloud agents fed by real signals. *Benny* reproduces every incoming bug report on a cloud desktop. Grok Bot routines watch Slack and Sentry.
4. Let agents auto-merge, and review afterwards on main.

> "You can't spawn 100 agents when you don't even trust the output of one agent." (workshop)
>
> "If your inner coding loop produces slop, then automating that loop just produces more slop." (AI Engineer)

### 8. Smaller rules in pstack worth knowing

- **The shared worker contract.** `worker.md` is read first by every spawned agent: "The bar in your kickoff is the whole bar. Add no check, gate, sign-off or review round above it." Also: "Hold or block only for a failing run at this head or a bug a user would hit," and "Never call a tool that shows a person a question. Make any choice you can undo, then say what you chose and why."
- **Fresh agents by default.** A fix round or retry goes to a *new* agent that gets the original brief plus the earlier report. Resume an old agent only when state lives in it: a checkout, uncommitted changes, or a running process.
- **Panels are for contested decisions only.** Her default is one strong model per role. Multi-model panels run only for `arena` (picking between candidate implementations) and `interrogate`. A second opinion means the same prompt on another vendor's model. She also cut `how` from a fan-out of explorers and critics down to one read-only subagent, because the fan-out added little.
- **Prototype instead of asking.** "A fork you could settle by running something → prototype it … instead of asking."
- **Candor.** "No is an acceptable answer … candor over sycophancy." And: "Never hand the human a check you could run."
- **Clarify the task before starting.** `/sharpen` asks what a top professional would do that you didn't ask for, which raw material they'd start from, which methods they'd use, and what outside signal would show the result is right. It then rewrites the prompt. `/in-your-own-words` has the agent restate the goal before starting.
- **Memory hygiene** (brainmaxxing). A note earns its place only if it is "high-signal (Claude would reliably get this wrong without it), high-frequency, or high-impact". Before writing a note, ask whether it could be a lint rule, script or check instead. A periodic pass merges narrow notes into broader principles; a principle needs evidence from at least two notes.

## How our setup compares

| Her practice | Our state | Gap |
|---|---|---|
| Correction hierarchy | AGENTS.md "fix the class at the highest level", the `correct` skill, and an enforcer table | Three rows are still "text only": no commit or push unless asked, ffgrep/fffind, and `@/` imports. By her rule these should be checks. |
| Findings proven by a run | `/review` asks for "how to show it fails". The synthesis checks findings against the code by reasoning. | Nobody runs the repro. Reviewers can list problems that sound plausible but don't reproduce. |
| Worker contract | Profiles and AGENTS.md; each kickoff is written by hand | No shared contract is injected into every subagent, so the bar varies from kickoff to kickoff. |
| Verification skill with a driver and feature map | `agent-browser` (CDP), `break-ui`, `click-path-audit`, `validate-plan` | No project-local `verify-<app>` skill, feature map, or reusable driver. Each session drives the app from scratch. |
| Blinded skill evals | `agent-evaluation` freezes cases and compares versions | No blinding rule and no judge from a different model family. |
| Memory quality gate | `memory_write` requires one claim plus a why | No high-signal/frequency/impact test, no "make it structural instead" check, and no periodic distill pass. |
| Panels only for contested decisions | `/plan` and `/review` always run 4 models | Cost on routine tasks. Her default is one strong model plus another vendor for a second opinion. |
| Fresh agent per retry | Subagents stay open; follow-ups resume the same session | Opposite default. A resumed session carries its earlier wrong assumptions. |
| TS brands via a type guard | `typescript-best-practices/references/patterns.md` still uses `return input as AgentId` | Stale port, and it contradicts our own "no `as`" row. |
| Lint error names the fix | oxlint with a stock rule set | No custom rules yet. Add them as mistakes recur. |

## Recommendations, ranked

### Do now (cheap, high value)

1. **Add the run-proven gate to `/review`.**
   - In `superpowers/reviewer.ts`, tell reviewers to *run* each repro and paste the command and its output, and to omit any finding they didn't run.
   - Change synthesis step 2 from "check against the code" to "rerun each finding's command, keep it only if the output shows the failure, and list dropped findings per reviewer with the reason".
   - This applies her strongest review rule to a tool we use daily.
2. **Inject a worker contract into every subagent kickoff.**
   - Put it in the subagents extension, not in prose. That way it holds even when the orchestrator forgets, which is her own layer-1 argument.
   - Content: the kickoff's bar is the whole bar; block only on a failing run; report evidence, not self-assessment; make choices you can undo, and say what you chose and why.
   - Keep our global rules on top: **no force push of any kind** (her `autopilot-full` playbook uses `--force-with-lease`, which we forbid), and no commit or push unless asked.
3. **Pull the TS brand fix.** Replace the `as AgentId` example with an `isAgentId(input): input is AgentId` guard, and extend the Branded types row to say so.
4. **Turn the "text only" enforcer rows into checks.** Add a `damage-control` ask rule for `grep`/`find` in bash that points at ffgrep/fffind, and one for `git commit`/`git push` that asks for confirmation. The `@/` alias rule can be an oxlint `no-restricted-imports` pattern for `../../` where a project configures the alias. Update the enforcer table in AGENTS.md in the same change.

### Do next (medium effort)

5. **Write a `create-verification-skill` skill**, adapted from pstack, for the app repos.
   - The generated `verify-<app>` skill has sections for Launch, Doctor, Drive (through agent-browser), Evidence and Cleanup.
   - It keeps a small driver CLI in the skill folder and a `references/features/` map. Each feature file has four sections: what exists, how a user reaches it, how to drive it, and what usually goes wrong.
   - It is not done until it has run end to end once.
   - Of everything here, this is the piece she calls the most important.
6. **Blind `agent-evaluation`.** Add the neutral-names rule, a rubric held back from candidates, a judge from a different model family, and grading from the transcript rather than self-report.
7. **Tighten memory.**
   - Add brainmaxxing's gate to the `memory_write` description and to the extraction prompt in `memory/extract.ts`: high-signal, high-frequency or high-impact; skip a note if a check can encode it.
   - Add a periodic prune and distill pass over `~/.pi/memory`.
8. **Add `/sharpen` and `/in-your-own-words` as prompt templates.** Each is about 10 lines and complements `interview` and `grilling`.
9. **Rethink defaults for panels and retries.**
   - Consider a cheap single-model `/review` mode, and keep the 4-model panel for contested or risky changes.
   - For subagents, prefer a fresh agent with the original brief plus the earlier report for retries. Resume only when the agent holds state, such as a worktree with uncommitted changes or a running process.

### Skip or defer

- `poteto-mode`, `setup-pstack`, `automate-me`: tied to Cursor. Our AGENTS.md, profiles and superpowers model map already cover routing and per-role models. `automate-me`'s transcript mining is a possible later experiment for a personal mode skill.
- `autopilot-full`, auto-merge, and noodle's scheduler: built for hundreds of PRs a day. At our scale, the inner loop (items 1–6) is the prerequisite, and she says the same.
- Formal verification (TLA+, Lean, `statechart`): only worth it for a real distributed or algorithmic invariant.
- `no-comments` and the comment ban: Dune-specific. We can get most of the benefit by having the `correct` skill flag comments that justify workarounds.

## Primary quotes to keep

- "If you want to go fast, go deep first." (pstack README)
- "Whenever you're correcting your agent, think about how you can make that a deterministic check instead of adding another line to your rules or your agents.md." (AI Engineer)
- "Make the easy thing the right thing. Categorically eliminate problems through code and you won't need to think about it again." (X, 2026-10-16)
- "A finding survives only when a run proves it." (`pstack/skills/interrogate`)
- "Verify every output by checking the real thing directly … Proxies (file mtimes, self-reports, cached output, 'it compiles') do not count." (`principle-prove-it-works`)
- "Never hand the human a check you could run." (`poteto-mode`)
- "It's not really a secret. It's a lot of hard work." (Compile)
