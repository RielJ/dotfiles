---
name: test-conflicts
description: Format of test-conflicts.yaml and how to judge whether a test command can run alongside others. Loaded by the test coordinator's one-shot consult and rule-draft runs; also read it before editing a test-conflicts.yaml by hand.
disable-model-invocation: true
---

# Test conflicts

The subagents test coordinator runs tests that builders request through `request_test`. Two runs conflict when they share something that only one run can use at a time. The coordinator serializes conflicting runs and runs everything else in parallel. The rules that decide this live in YAML files, and this skill explains them. It contains no patterns of its own: the files are the single source of truth.

## Files

- Global: `~/.pi/agent/test-conflicts.yaml`.
- Per repo: `~/.pi/memory/repos/<key>/test-conflicts.yaml`. Never put rules inside the repo itself.

Both files are merged. A repo file adds groups, safe commands, and contention signatures. It cannot remove global ones.

## Format

```yaml
groups:              # name → what puts a run in the group
  <group>:
    commands: [...]  # command patterns, see below
    configFiles: [...]  # globs; a command whose arguments name a matching file joins the group (e.g. --config vitest.int.config.ts)
safe:
  commands: [...]    # known to conflict with nothing; skips the consult
contention:          # log lines that suggest another run caused a failure
  - pattern: "<regex>"
longRunning:
  seconds: 60
  nameHeuristic: "<regex on the script name>"
```

A command pattern is either:

- Words: `"vitest --project integration"` matches when the program is `vitest` and those arguments appear in that order.
- A regex in slashes: `"/@playwright\\/test/"` matches the whole command text, case-insensitively.

Group names are lowercase words joined by `-`, named after the shared thing: `browser`, `postgres-5432`, `port-3000`, `redis-6379`, `ios-simulator`.

## What counts as a conflict

Two runs conflict when they both need one of these, and the second would fail or corrupt the first:

- A fixed TCP port: a dev server, `webServer` in `playwright.config.*`, a database on its default port.
- A database, schema, or file that tests reset, migrate, or seed.
- A browser profile, simulator, emulator, or device.
- A global lock file, cache directory, or build output that tests write to.

These do not count as conflicts:

- CPU or memory load. The resource gate handles load separately.
- Read-only access to the same files.
- Unit tests that use in-memory fakes or temp directories.
- Ports picked at random or set to 0.

## Judging an unmatched command (consult)

You get the command, the `package.json` scripts it resolves through, and the existing group names. Read the scripts and the config they load: test runner config, `docker-compose*.yml`, `.env*` files the config reads, and global setup files. Then answer.

- If it needs a resource from the list above, return the groups. Reuse an existing group name when the resource is the same. Otherwise make up a name by the naming rule.
- If you read the config and it needs none of them, return `[]`.
- If you cannot tell, for example because a script calls a shell file you cannot read or the config is generated at runtime, return `"unknown"`. The run then executes alone. That is slower but always safe, so prefer `unknown` to a guess.

## Drafting a rule from contention

You get two logs: a failed run, and a rerun of the same command that ran alone and passed. You also get the runs that overlapped the failure and the contention signature that matched. Find the shared resource in the failed log, for example the port in `EADDRINUSE :::5432`. Then write the smallest rule that would have serialized these runs.

- Add the command patterns of both sides to one group. Use an existing group when one already names that resource.
- Target the repo file unless the resource is machine-wide (a browser profile, a simulator, a well-known port that every repo uses).
- Never remove or loosen a rule in a draft. Only the orchestrator decides that.
