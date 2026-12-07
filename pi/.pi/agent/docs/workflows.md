# Workflows: what to invoke, when

A playbook for the five common kinds of work. Every command, skill, and tool named here is loaded in the current setup. Skills run with `/skill:<name>`; tools such as `subagent` or `memory_search` are things you ask the agent to use ("explore this with a subagent").

Skills marked **(manual)** have `disable-model-invocation: true`. The agent never picks them on its own, so they only run when you type `/skill:<name>`. They are: `sharpen`, `in-your-own-words`, `grill-me`, `prototype`, `pick-ui-library`, `review-animations`, `improve-codebase-architecture`, `teach`, and `maintain-verification-skill`.

## The loop every scenario shares

Most work follows the same seven steps. The scenarios below change which skills fill each step.

| Step | Default | Skip when |
|---|---|---|
| 1. Make sure the agent understood | `/skill:in-your-own-words` (manual; restates the goal and its assumptions) or `/skill:sharpen` (manual; makes a vague ask deeper and rewrites the prompt) | The task is one line and obvious |
| 2. Recall | `memory_search` if the choice may depend on an earlier decision | New repo, or nothing earlier applies |
| 3. Explore | `subagent` with `profile: "explore"`, or `project_report`, `module_report`, `symbol_search`, `ffgrep`, `fffind` | You already know the files |
| 4. Plan | `/plan <task>` (four models in parallel), then merge or pick one | Small, single-file change |
| 5. Build in slices | Task list with `blockedBy`; one slice = implement, test, verify | Never skip |
| 6. Check | `/skill:blast-radius`, `/review-changes`, `/skill:validate-plan` | Trivial edits |
| 7. Ship | `/commit` (grouped by file), `/pr` | You want to keep working |

Cross-cutting helpers you can use at any step:

- `/btw <question>`: a side conversation that doesn't interrupt the running work.
- `/skill:handoff`: save context before ending a session; "resume the handoff" picks it up.
- `/skill:show-me-your-work`: a decision log for long or unattended runs.
- `/skill:principles`: when stuck, or when a design choice needs a reason.
- `memory_write`: save a lasting decision or gotcha (one claim, with a why).
- `/skill:correct`: when the agent makes the same mistake twice.
- `/skill:no-comments` (manual): before shipping a diff. Deletes narration and workaround comments, and flags the code they excuse.
- `/skill:prune-docs` (manual): every few weeks, or after a big change. Deletes stale, duplicated, and no-op lines from `AGENTS.md`, skills, and docs.
- `writing-for-agents`: loads on its own whenever you write a skill, an agent profile, or `AGENTS.md`.
- `/skill:teach` (manual): learn a concept or tool you'll need, inside this workspace.
- `/skill:improve-codebase-architecture` (manual): scan for structural fixes (shallow modules, leaky boundaries) as an HTML report, then grill through the one you pick. Run it before a big feature in tangled code, or when bugs keep landing in the same area.

---

## 1. Starting a new project

**Scenario:** you want a small web app that tracks reading lists, deployed on Cloudflare.

1. **Turn the idea into a spec.** `/skill:interview`. It asks focused rounds of questions and saves a spec to `.plans/`.
2. **Attack the spec.** `/skill:grill-me` (manual; runs `grilling` with every question asked through `ask_user_question`). Fix the holes it finds before any code exists.
3. **Research outside facts first.** Framework versions, platform limits, pricing. Ask for a `subagent` with `profile: "research"` to write a report, or let the planner search with `/plan --web`. Don't research in parallel with the planner; it can't see the result.
4. **Plan.** `/plan --context <research report> <task>`. Compare the four plans, then pick, merge, or re-plan. Ask a follow-up of one planner with `plan_followup`.
5. **Pick the platform skill.** For Cloudflare: `/skill:cloudflare` to choose products, `/skill:frameworks-on-cloudflare` to scaffold, `/skill:cloudflare-app-bootstrap` to reach a working local request. For UI: `/skill:pick-ui-library` (manual) for charts, toasts, state and the like, then `/skill:shadcn` and `/skill:design`.
6. **Settle the look by trying it.** `/skill:prototype` (manual) builds several different versions of a screen behind a live picker. Flip through them and promote one, instead of arguing about mockups.
7. **Vet anything third-party** before you install it: `/skill:extension-security-audit`, or a `subagent` with `isolation: "container"` to run untrusted code in a disposable sandbox.
8. **Build the first vertical slice:** one page, one route, one table, end to end. Use `/skill:typescript-best-practices` while writing types.
9. **Give the project a way to prove itself.** Once the app starts locally: `/skill:create-verification-skill`. It generates `.pi/skills/verify-<app>/` that launches the app, drives it, and captures evidence.
10. **Record decisions.** The repo's `core.md` in `~/.pi/memory/repos/<key>/` is created on first open. Save choices like "D1 over KV because ..." with `memory_write`.
11. **End the session** with `/skill:handoff` if the work continues tomorrow.

---

## 2. Building a new feature or solving a new problem

**Scenario:** add CSV import to the reading list app.

1. **Clarify.** `/skill:in-your-own-words`. If the ask is vague ("make import better"), use `/skill:sharpen` instead.
2. **Recall.** `memory_search "import"` or similar, in case an earlier decision constrains it.
3. **Explore.** A `subagent` with `profile: "explore"` maps the files involved, or use `module_report` on the entry file. You want the existing patterns before you add a new one.
4. **Plan.** For anything that touches more than a couple of files: `/plan`. For a small change, plan in the chat.
5. **Slice.** Create tasks with acceptance criteria and `blockedBy` links. Example: parser (blocks) API route (blocks) upload UI.
6. **Parallelize safely.** Independent slices can go to `subagent`s with `isolation: "worktree"`. Each one owns separate files. Define a shared API contract in its own task first.
7. **Use the skill that matches the slice:**
   - UI: `/skill:prototype` (manual) when you're unsure how it should look, `/skill:pick-ui-library` (manual) before adding a dependency, `/skill:design` to build, then `/skill:break-ui` (worst-case data), `/skill:click-path-audit` (handlers that undo each other), `/skill:mobile-native` for phones.
   - Motion: `/skill:design` to build it, then `/skill:review-animations` (manual) for a strict craft review.
   - Data passed between separate pieces (payloads, JSON files, schemas): `/skill:contract-testing`.
   - A tool the model calls: `/skill:agent-tool-design`.
   - Shell scripts or hooks: `/skill:shell-safety`.
   - Retry, resume, or cleanup code: `/skill:agent-recovery-testing`.
8. **Check.** `/skill:blast-radius` for what could break outside the diff, `/review-changes` for four independent reviews (`review_followup` to question one), `/skill:validate-plan` against the plan.
9. **Verify like a user.** If the project has a `verify-<app>` skill, drive the feature with it and keep the evidence. When the feature changes what users see, run `/skill:maintain-verification-skill` (manual) so the feature map stays true.
10. **Ship.** `/commit`, then `/pr`.

---

## 3. Fixing a problem (something is broken, not necessarily a code bug)

**Scenario:** `npm run check` fails after a dependency bump, or a deploy fails, or a script half-finished.

1. **Read the error first.** If it names the cause ("module not found", "type X is not assignable"), fix it directly. No skill needed.
2. **If the cause isn't obvious:** `/skill:systematic-debugging`. Reproduce it, check what changed (`git log`, lockfile diff), find where good turns bad, test one hypothesis at a time.
3. **Match the domain:**
   - Cloudflare or Wrangler errors: `/skill:wrangler`, `/skill:workers-development`, or `/skill:cloudflare` for a Cloudflare error page.
   - Scripts that edit files or config: `/skill:shell-safety`.
   - Something third-party that behaves strangely: `/skill:extension-security-audit` before trusting it.
4. **Before applying the fix:** `/skill:blast-radius` if it touches shared config, dependencies, or a lockfile.
5. **Risky commands** (deleting, killing processes, touching secrets) prompt through damage-control. Read the prompt; don't approve on reflex.
6. **If the agent caused it, or it's the second time:** `/skill:correct` to make the mistake impossible (types, a lint rule, a test) rather than adding another rule to `AGENTS.md`.
7. **Save the gotcha** with `memory_write` so the next session doesn't repeat it.

---

## 4. Finding and fixing a bug

**Scenario:** users report that deleting a book sometimes removes the wrong one.

1. **Find the cause before touching code.** `/skill:systematic-debugging`. Reproduce it reliably first. "Sometimes" usually means a race, stale state, or an index used as an ID.
2. **UI bugs** where a control "does nothing" or lands in the wrong state: `/skill:click-path-audit` traces every state write the handler makes.
3. **Write the failing test.** `/skill:tdd`: a regression test that fails for the right reason, the smallest fix, then the test passes.
4. **Stuck after two failed fixes?** Stop guessing. `/skill:principles` (root causes), or ask a side question with `/btw` while the main thread keeps its state.
5. **Check the reach of the fix.** `/skill:blast-radius`. A fix in shared code can break other callers.
6. **Review.** `/review-changes the delete handler`.
7. **Bugs in agent behavior** (a prompt, skill, or rule that makes the agent do the wrong thing): don't write a unit test. Use `/skill:agent-evaluation` to compare old and new versions on fixed cases.
8. **Prevent the class of bug.** If it can recur (for example IDs as array indices), `/skill:correct` adds a type or lint check. If bugs keep landing in the same module, the shape is the problem: `/skill:improve-codebase-architecture` (manual).

---

## 5. Optimizing (speed, memory, cost, bundle size)

**Scenario:** the book list page takes 4 seconds to load.

1. **Measure before changing anything.** `/skill:benchmark-optimization-loop`: take a baseline, try one idea per variant, reject variants that fail a correctness check, keep the fastest safe one, with commands that reproduce the numbers.
2. **Pick the domain skill:**
   - Page load, Core Web Vitals, Lighthouse: `/skill:web-perf`.
   - React or Next.js rendering and bundles: `/skill:vercel-react-best-practices`.
   - Cloudflare Worker CPU or memory: `/skill:workers-profiling`.
   - Prompts, models, or skills (agent cost or quality): `/skill:agent-evaluation`.
   - A slow or CPU-heavy test suite: `/skill:test-suite-speed`.
3. **Explain the number.** `/skill:principles` ("explain the number"). A speedup without a cause is a guess. Say why it got faster.
4. **Long or unattended runs:** `/skill:show-me-your-work` keeps a log of every variant and why it was kept or dropped.
5. **Check and ship.** `/skill:blast-radius`, then `/review-changes`, then `/commit`.

---

## Quick reference

| Situation | First move |
|---|---|
| Vague idea | `/skill:interview` |
| Plan you're unsure of | `/skill:grill-me` (manual) |
| Vague ask | `/skill:sharpen` (manual) |
| Long task, risk of misreading | `/skill:in-your-own-words` (manual) |
| Unsure how a screen should look | `/skill:prototype` (manual) |
| Which library for X? | `/skill:pick-ui-library` (manual) |
| Animation feels off | `/skill:review-animations` (manual) |
| Code is tangled before a big change | `/skill:improve-codebase-architecture` (manual) |
| Need to learn a concept | `/skill:teach` (manual) |
| App changed, verify skill may be stale | `/skill:maintain-verification-skill` (manual) |
| Non-trivial change | `/plan` |
| Unknown cause | `/skill:systematic-debugging` |
| Known cause, cheap test | `/skill:tdd` |
| Too many tests, or tests of doubtful value | `/skill:test-audit` (report-only until you approve a batch) |
| Tests that fail sometimes | `/skill:flaky-tests` |
| Test suite slow or eating CPU | `/skill:test-suite-speed` |
| "Is this safe to merge?" | `/skill:blast-radius`, then `/review-changes` |
| "Did we finish the plan?" | `/skill:validate-plan` |
| "Make it faster" | `/skill:benchmark-optimization-loop` |
| Untrusted code or package | `subagent` with `isolation: "container"` |
| Same mistake twice | `/skill:correct` |
| Diff full of comments that excuse workarounds | `/skill:no-comments` (manual) |
| Docs, skills, or `AGENTS.md` feel bloated or stale | `/skill:prune-docs` (manual) |
| Writing a skill or `AGENTS.md` | `writing-for-agents` (loads automatically) |
| Ending a session | `/skill:handoff` |
| Explaining work to someone | `/skill:technical-writing`, `/skill:ste` |
