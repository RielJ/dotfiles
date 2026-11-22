---
name: in-your-own-words
description: Restate the user's goal and the problem behind it in your own words before starting, with the assumptions the restatement depends on. Use for /skill:in-your-own-words, or before a long task where a misread would waste the run.
disable-model-invocation: true
metadata:
  source: "cursor/plugins pstack/skills/in-your-own-words (Lauren Tan), commit 7a58391"
  license: "MIT, Copyright (c) 2026 Lauren Tan. See LICENSE. Modified: upstream is one sentence; added done condition, assumptions, scope, and ask_user_question."
---

# In your own words

Before you do anything else, show that you understood the request. Write:

1. **Goal.** What the user wants to end up with, in one or two sentences of your own. Don't paraphrase their wording line by line.
2. **Problem.** Why they want it: what is wrong or missing today, and who it affects.
3. **Done means.** The observable result that would tell you the work is finished.
4. **Assumptions.** Each thing the restatement depends on that the user didn't say. Mark the ones you could check yourself (then check them) and the ones only the user can answer.
5. **Out of scope.** What you will not do, if the request could be read more broadly.

Then stop. If an assumption only the user can settle changes the plan, ask it with `ask_user_question`. Otherwise say you'll proceed on the stated assumptions and start.

Keep it short. Five tight sections beat a page of restated requirements.
