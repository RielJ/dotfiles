---
name: prune-docs
description: Clean up Markdown docs, AGENTS.md, skills, and READMEs. Finds stale, duplicated, cached, and no-op lines with evidence, then deletes the ones you approve.
disable-model-invocation: true
---

# Prune docs

Docs gather **sediment**: stale layers that settle because adding feels safe and removing feels risky. This skill cores through them. The definitions come from `writing-for-agents`; read its "Pruning" and "Context pointers" sections at `~/.pi/agent/skills/writing-for-agents/SKILL.md` before step 2. Don't restate them here.

## Scope

Use the caller's paths. Otherwise: every `AGENTS.md`, `skills/*/` and `.pi/skills/*/` (SKILL.md plus references), `docs/**/*.md`, and `README.md` in the repo. Include a memory `core.md` only when asked. Skip vendored and generated files, licenses, and changelogs.

## Steps

1. **Inventory.** List each file with its line count. Mark the always-loaded ones: `AGENTS.md`, model-invoked skill descriptions, `core.md`. Every line there costs on every turn, so they get the strictest pass. Done when every file in scope is listed.
2. **Hunt.** For large scopes, split the files across read-only `subagent({ profile: "explore", keepAlive: false })` runs, one group each, launched together. Each finding gets one label and one piece of evidence:
   - **stale**: the behaviour, path, command, or option it describes no longer exists. Evidence: the `ffgrep`/`fffind` that finds nothing, the `--help` output, or the file:line that now says otherwise.
   - **cache**: it restates a one-command lookup (`package.json` scripts, config values, directory layout). Evidence: the command that returns it.
   - **duplicate**: its meaning already lives elsewhere. Evidence: the file:line that should be the single source of truth.
   - **sprawl**: live, but only some branches need it. Evidence: which branches. The fix is to move it behind a pointer, not delete it.
   - **suspected no-op**: the model likely does this by default. Reading cannot prove it. Mark it suspected, and settle the important ones with `/skill:agent-evaluation`.
   - **dead link**: a relative link or file reference that does not resolve.
   A finding without evidence is dropped. Done when every file has findings or an explicit "clean".
3. **Propose.** Show one table: file, label, the passage's first words, the evidence, and the fix (delete, move behind a pointer, replace with a pointer to the source). Ask which groups to apply with `ask_user_question` (multi-select by file or label). Wait.
4. **Apply.** Delete whole sentences rather than trimming words. When you delete or move a file, `ffgrep` for its name and fix every reference. When a duplicate loses, point at the survivor only if a reader would otherwise miss it.
5. **Check.** Every relative link resolves. Frontmatter still parses. Markdown lint is clean. `ffgrep` for each deleted file name returns nothing. Done when all four pass.
6. **Report.** Lines removed per file, the before and after size of the always-loaded files, findings you skipped and why, and the suspected no-ops left to test. Leave every change uncommitted.
