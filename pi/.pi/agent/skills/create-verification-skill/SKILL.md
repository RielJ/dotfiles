---
name: create-verification-skill
description: Generate a project-local verify-<app> skill that drives the real app the way a user does (web, CLI/TUI, service, desktop) and returns evidence. Use for /skill:create-verification-skill, "create a verification skill", "make a verify-<app> skill", or when a project has no scripted way to prove UI, CLI, or service behavior. Skip for unit-testable logic (use tdd).
metadata:
  source: "cursor/plugins pstack/skills/create-verification-skill (Lauren Tan), commit 7a58391"
  license: "MIT, Copyright (c) 2026 Lauren Tan. See LICENSE. Modified: .pi paths, Pi tools (agent-browser, tmux, subagents), optional driver template, no commits."
---

# Create a verification skill

Every serious project needs a scripted way to drive the real app and prove behavior: launch it, exercise a feature the way a user would, and capture evidence. This skill generates that as a project-local skill at `.pi/skills/verify-<app>/`, tailored to the repo. You write it for the next agent, not for a human: an agent that has never seen the app will read it cold, mid-task.

`.pi/` is ignored by the global git ignore, so the generated skill stays on this machine. Don't add `.pi` to the project's `.gitignore`, and don't commit the skill.

## 1. Interview the repo, not the user

Answer these from the codebase. Ask the user (with `ask_user_question`) only what you cannot observe:

- **Surface:** what does a user actually touch? A web UI, a CLI/TUI, a desktop app, an API, a mobile app, a library? A repo can have several. Pick the primary one and note the rest.
- **Run:** how does the app start locally? Prefer the repo's own documented dev command (package scripts, Makefile, README quickstart). Note ports, env var names (never their values), seed data, and auth.
- **Drive:** how can an agent interact with it programmatically? Existing harnesses first: Playwright or Cypress specs, expect scripts, PTY helpers, curl-able endpoints, a debug port. Only then pick a generic recipe: `agent-browser` for web and Electron, a tmux session for CLI/TUI, plain HTTP (`curl`) for services.
- **Observe:** what evidence can be captured? Screenshots, ARIA snapshots, terminal transcripts, response bodies, logs, exit codes, database state.
- **Isolate:** can two instances run side by side (ports, data dirs, profiles)? If not, say so in the generated skill. Refusing to drive a shared instance twice beats corrupting the user's session.

If the checkout doesn't build or start as-is, fix that first or report it precisely before generating. A skill written against a broken base teaches wrong steps. When an irrelevant missing asset blocks startup (a static dir the API never serves, a sample config), the generated skill may create it, clearly marked as verification scaffolding, and remove it in cleanup.

Start servers in the background with a short timeout, never as a blocking call.

## 2. Generate the skill

Write `.pi/skills/verify-<app>/SKILL.md` with YAML frontmatter: `name: verify-<app>` and a `description` that names the app, the surface, and when to reach for it. Without frontmatter the skill never registers. Then write these sections, each grounded in what the interview found, with no placeholders left:

- **Launch:** the exact command that starts the app for verification, and how to tell it's ready (a log line, a prompt, a URL that answers with the real page). Launch must reach a usable state from an empty data dir, including migrations and seed data. Ready means usable, not just that a process answers: a database health check can pass while its init scripts are still running. Poll with a timeout; never sleep and hope. Include teardown. For a short-lived CLI or TUI there is no server to keep alive: launch means build the binary (or install deps) once, then start each drive in its own isolated tmux session.
- **Doctor:** one read-only check that answers "is this instance worth driving?": process up, right version or build, port owned by us, auth valid. An agent runs it first, and again whenever anything looks off.
- **Drive:** the harness recipe with real selectors and commands from this repo, not examples. Prefer stable handles (ARIA roles and names, data attributes, prompt strings, route paths) over coordinates and tab order. For web, that means `agent-browser find role|label|testid` over snapshot refs, which change between snapshots.
- **Evidence:** what to capture for a proof and where it goes. State the proof standards: exercise the real user path, not internal setters or test-only endpoints; capture the action and the resulting state, not just the final screen; verify side effects (files written, rows inserted, messages sent) alongside what's visible; use mocks only where a production boundary already isolates the external system. When the safe path is a dry run or test mode, verify what it actually skips by observing files, network, and git refs rather than trusting its name. Some dry runs still touch the network or open a browser.
- **Cleanup:** how to tear down the instances this run created. Never kill by process name; kill what you started (record its PID). Cleanup removes instances and scratch state, never the evidence: proof artifacts survive the teardown, in a location the skill names (for example `.pi/verify-runs/<timestamp>/`).
- **Helpers:** any script the skill ships is executable, and its invocation is shown in the skill body. A helper the reader has to reverse-engineer is not a helper. For a web app with no existing harness, [`references/driver-template.md`](references/driver-template.md) is a starting point for a `driver.sh` with `launch`, `doctor`, `goto`, `shot`, and `cleanup` subcommands.

## 3. Seed the feature map

Create `.pi/skills/verify-<app>/features/README.md` plus one file per user-facing feature you can identify. Aim for the top 3 to 5 to start, chosen from routes, commands, menus, docs, and what `git log --stat` shows changes most. Follow the shape in [`references/feature-map-example/`](references/feature-map-example/): a README index (baseline preconditions, driving conventions, proof and skip reporting, the feature entry contract) and one file per feature.

Each feature file answers, from the user's point of view: what the feature is, how to reach it, how to drive it with the harness, and what observable end state proves it works. The four H2s are `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, and `Gotchas`.

If the seed data lacks a precondition that a journey needs, the journey reports a failure and the reason goes in that feature's `Gotchas`. Never weaken the journey to make it pass. The map is the repo's maintained verification source: a proof that drives one convenient entry point is incomplete when the map lists others.

## 4. Prove the generated skill before handing it over

Run its own instructions end to end once: launch, doctor, drive ONE mapped feature (one is enough; the map exists so later runs can cover the rest), capture evidence, clean up. After cleanup, confirm the evidence still exists at the named location. A cleanup that eats the proof fails this step.

Fix what fails, and run the generated cleanup after every failed iteration too, so broken attempts don't strand processes and ports. **A generated skill that was never executed is a draft, not a deliverable.**

If you proved it in a stand-in for the real target (a container instead of a fresh VM, a local stack instead of a remote one), list every setup step the stand-in did that the target will not. Those steps stay unverified until a run on the real target covers them.

## 5. Offer the maintenance loop

Point the user at `/skill:maintain-verification-skill` for keeping the map honest as the app changes. Suggest a cadence only if they ask.

**Reply:** the generated file tree, the commands you ran in step 4, and the evidence paths that survived cleanup.
