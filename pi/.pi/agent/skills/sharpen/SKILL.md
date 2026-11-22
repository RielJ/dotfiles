---
name: sharpen
description: Make a task deeper, not bigger, then rewrite the prompt to ask for exactly that. Use for /skill:sharpen, or when a request is vague, shallow, or likely to get a generic answer.
disable-model-invocation: true
metadata:
  source: "cursor/plugins pstack/skills/sharpen (Lauren Tan), commit 7a58391"
  license: "MIT, Copyright (c) 2026 Lauren Tan. See LICENSE. Modified: examples per question, observable done condition, no commits or pushes."
---

# Sharpen

Take the user's request and make it deeper, not bigger. Don't add scope. Raise the bar on the scope that's already there.

Answer four questions about the request, briefly and concretely:

1. **What would a top professional do here that wasn't asked for?** The step an expert takes without being told: the edge case they check, the measurement they take first, the person they'd ask.
2. **What is the rawest material to start from?** The primary source over a summary: the code over the docs, the log over the error message, the user's data over a made-up example.
3. **Which specific methods and tools fit?** Name them: the test, the profiler, the skill, the command. "Investigate" is not a method.
4. **What, other than you or me, would show the result is right?** A test, a benchmark, a screenshot, a second model's review, a run against real input. Not the agent's own report.

Then rewrite the prompt so it asks for exactly that. The rewritten prompt must:

- State the done condition as something observable (question 4).
- Ask the agent to prototype any choice that an experiment can settle, and recommend based on what it observed rather than on opinion.
- Leave product and preference choices to the user, and say which ones they are.
- Never ask for commits, pushes, or force pushes. The user decides those.

**Reply:** the four answers (one or two lines each), then the rewritten prompt in a fenced block, ready to paste or run.
