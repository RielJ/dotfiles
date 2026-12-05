---
name: pi-canopy
description: Talk to pi-canopy trees and nodes from the terminal with the `canopy` command. Use when the user pastes a pi-canopy URL (`/r/…`, `/t/…`, `/p/…/improve`), or asks to send a message to, read, list, or wait on a canopy tree, node, HEAD, or Improve request.
---

`canopy` calls the local pi-canopy server's HTTP API. Run `canopy` with no arguments for usage. It needs no login.

## Steps

1. **Resolve the target.** Pass a URL the user pasted as `<node>` unchanged: `/r/<root>` is that tree's HEAD and `/t/<thread>` is that node. With no URL, find it with `canopy trees --project <name>` and then `canopy nodes <tree>`. New Improve requests go to `improve:<project>`.
2. **Read before you send.** `canopy read <node>` shows the node's status and its last reply. If the status is `needs_you`, the node is waiting on an answer, so tell the user before you send.
3. **Send.** `canopy send <node> "<text>" --wait` blocks until the run ends, then prints the reply. Done when you have shown the user that reply, or the timeout error.

## Rules

- Each `send` starts a paid model run. Send only what the user asked for, once. If a send fails, show the error; resending can start a second run.
- `send` waits for a busy node's current run to finish (`followUp`). Use `--when-busy steer` to redirect the current run. Use `--when-busy interrupt --force` only when the user asks you to stop the run.
- Add `--json` before the command (`canopy --json read …`) when you parse the output.
- If the output says "no server running", the user starts it with `just canopy` in the pi-canopy repo.
