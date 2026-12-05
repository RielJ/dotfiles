# progress

Compaction summaries record what happened. They lose where the agent was going: the current step, the decisions behind it, and what comes next. This extension lets the agent write that state down and restores it after compaction.

## How it works

1. The agent calls `progress_update({ note })` with its whole working note (goal, decisions with reasons, done, current step, next, open questions). Each call replaces the previous note. A note can be up to 6,000 characters.
2. The note is stored in the session as the tool call's arguments. There is no file per session, and the note follows branches and survives resume.
3. On each model request, the `context` handler checks the latest compaction. If the newest note was summarized away, the handler inserts it as a message right after the compaction summary. If the newest note is still in the kept tail, or there has been no compaction yet, the prompt is not changed.

The insertion is computed again from the session on every request, so nothing is parsed back out of a summary. The prompt changes only when a compaction or a new note changes the result, which keeps the prompt cache stable.

## Where it runs

- Main sessions load it from `extensions/`.
- Subagent children load it through the base extension list in `extensions/subagents/index.ts` (`getChildBaseExtensionPaths`), and `progress_update` is one of the control tools every restricted child is granted. Long builders compact several times, so they gain the most from it.
- Container (audit) children do not load it.

condensed-milk masks only long edit, write, and bash arguments, so a note in the kept tail stays readable.

## Controls

- `/progress` shows the newest note and whether it is being restored.
- `PI_PROGRESS_DISABLE=1` turns the extension off.

## Evidence

`evals/compaction` has a `pi-vcc+inject[:N]+progress` method and a `synthetic-progress` case: the planted session saves notes with `progress_update`, then moves on until compaction summarizes those notes away.

```sh
node evals/compaction/run.ts --synthetic --variants pi-vcc+inject,pi-vcc+inject+progress
```

Result on 2026-10-24, under the stress threshold (72 compactions):

| Method | Note facts kept (of 3) | Median context after compaction |
|---|---|---|
| `pi-vcc+inject:4000` | 0 | 24,725 tokens |
| `pi-vcc+inject:4000+progress` | 3 | 24,792 tokens |

At real thresholds, both methods keep the note, because it is still in the kept tail.

This measures retention only. It does not show that agents call `progress_update` at the right times, or that they resume better because of it. Measuring that needs a behavior eval (see the `agent-evaluation` skill).

## Tests

```sh
node --test extensions/progress/test/*.test.ts
```
