# Rendered-UI review

Judge the page as rendered, not the code behind it. Every finding rests on evidence the reader can re-check: a measured value, a selector, or a region of a named screenshot. Measurements decide facts (size, contrast, overflow, timing). Eyes decide taste (hierarchy, rhythm, specificity), and taste never blocks.

Drive the browser with `agent-browser`. Use your own `--session <name>` on every command and `close` it at the end. Local files need `--allow-file-access`.

## 0. Load the scripts

[`scripts/audit.js`](../scripts/audit.js) and [`scripts/motion.js`](../scripts/motion.js) are single expressions that return JSON. You run from the project's directory, not this skill's, so use the absolute path. Either pipe one per call:

```bash
S=~/.pi/agent/skills/design/scripts
agent-browser --session r eval --stdin < $S/audit.js
```

or wrap both in an init script once, so every page in the session has them:

```bash
{ printf 'window.__audit = () => '; cat $S/audit.js; printf ';\nwindow.__motion = () => '; cat $S/motion.js; printf ';\n'; } > /tmp/design-lib.js
agent-browser --session r --init-script /tmp/design-lib.js open <url>
agent-browser --session r eval "window.__audit()"
```

The header comment in each script says which thresholds are standards and which are heuristics. Read it before you triage.

## 1. Capture

Cover the matrix. A defect that shows in one cell only (dark at 375px) is still a defect.

| Axis | Values | Command |
| --- | --- | --- |
| Viewport | 375, 768, 1440 wide | `set viewport 375 812`, `set viewport 768 1024`, `set viewport 1440 900` |
| Theme | light, dark | `set media light`, `set media dark` |
| Motion | reduced | `set media light reduced-motion` (or `dark reduced-motion`) |
| State | hover, focus, empty, error, loading, where the page has them | `hover <sel>`, `press Tab`, fill or clear inputs, submit an empty form |

For each cell:

- `screenshot --full <path>` named `<page>-<width>-<theme>[-state].png`, so a finding can cite it.
- `screenshot --annotate <path>` once per layout, so findings can cite numbered regions.
- `console` and `errors`. A thrown error or a failed request is a finding even when the page looks fine.

Set the theme explicitly before the first measurement. An agent-browser session can start with `prefers-color-scheme: dark` already matching, so an unset run may be reporting the dark theme; the `media` field in the audit output says which. Re-run `audit.js` after every viewport or theme change. Media and viewport changes do not reload the page; the script reads live computed style.

## 2. Measure

Run each tool in every cell where it can differ (audit in every cell, motion once per interaction).

**Layout and type.** `eval "window.__audit()"`. Its `issues` carry the element name and the number. `CLIPPED`, `contrast` and `TAP<24+crowded(2.5.8 FAIL)` are standard failures. `truncated(intentional?)` has an ellipsis or line-clamp, so check the full text is reachable (title attribute, tooltip, detail view) before you report it. `contrast-NEEDS-PIXEL-SAMPLING` means text sits on an image or gradient: crop that region from the screenshot and measure the darkest and lightest background pixels behind the glyphs, or use axe's verdict below. `hScroll: true` means the page scrolls sideways; `overflowers` names the outermost elements past the right edge and how far they reach. `media` in the output confirms which theme and motion preference the numbers belong to.

**Accessibility.** `a11y --json` runs axe-core 4.12. Report `violations` with their selector. Read `incomplete` too: axe puts text over images and gradients there, and those need the pixel check above.

**Focus.** Tab through the page. After each `press Tab`, evaluate:

```js
(() => { const e = document.activeElement, s = getComputedStyle(e), r = e.getBoundingClientRect();
  const pts = [[r.left + r.width / 2, r.top + r.height / 2], [r.left + 1, r.top + 1], [r.right - 1, r.bottom - 1]];
  const seen = pts.filter(([x, y]) => { const h = document.elementFromPoint(x, y); return h && (h === e || e.contains(h)); }).length;
  return JSON.stringify({ el: e.tagName + (e.id ? '#' + e.id : ''), outline: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 ? s.outline : null,
    ring: s.boxShadow !== 'none' ? s.boxShadow : null, visiblePoints: `${seen}/3` }); })()
```

`outline` and `ring` both `null` means no standard indicator: take a screenshot of that element before reporting, because some designs mark focus with a background or underline. `visiblePoints: 0/3` means something covers the focused element (WCAG 2.4.11 Focus Not Obscured), usually a sticky header or a cookie banner. Scroll it into view first if it is off-screen.

**Motion.** Trigger the interaction and read animations in the same call, or short transitions finish before you look:

```bash
agent-browser --session r eval "document.querySelector('#menu-button').click(); window.__motion()"
for p in 0 0.25 0.5 0.75 1; do
  agent-browser --session r eval "window.__seek($p)"
  agent-browser --session r screenshot "menu-open-$p.png"
done
agent-browser --session r eval "window.__play()"
```

`motion.js` pauses every animation it reads, so the filmstrip is deterministic. Check each entry against the house values in SKILL.md: duration, easing (`ease-in` on UI is a finding), `layout: true` (animates width, height, top, margin and similar), `transition-all` from the audit. Look at the filmstrip for double exposure in crossfades, a wrong transform origin, and content that jumps at 100%.

Then `set media light reduced-motion`, reload, repeat the trigger, and read `reducedMotionSurvivors`. Anything listed still moves when the user asked it not to.

**Vitals.** `vitals` reports CLS and INP. Count a layout shift above 0.1 or an interaction above 200ms as a finding, and name the element that shifted or the interaction you ran.

## 3. Judge

Run the visual judgment in a separate subagent that receives only the screenshot paths, the viewport and theme of each, and the product's one-line purpose. Withhold the measurements: numbers anchor a judge, and it starts grading the audit instead of the page.

Give the judge these instructions:

1. First, a **specificity verdict**: was this designed for this product, or is it an interchangeable template? Name the elements that decide it (a hero any SaaS could use, stock icon-card grids, a palette with no relation to the brand), or the ones that make it specific.
2. Then **hierarchy** (what the eye hits first, second, third, and whether that matches the page's job), **rhythm** (spacing that repeats or drifts), **density** (crowded or sparse for the content), **color** (roles, accents, how dark mode holds up), and **motion feel** from the filmstrips.
3. Cite a screenshot and region or element for every claim: `home-375-dark.png, annotation 4` or `the pricing table header`. A claim with no location is dropped.
4. Make no claim about pixel sizes, contrast ratios or alignment offsets. Those come from measurement.
5. Praise is optional. "Nothing to flag" is a valid answer for any heading.

**Before/after comparisons.** Label the shots A and B, never "old" and "new" or "before" and "after". Ask for a pairwise preference per heading, then run the judge again with the order swapped. When the two runs disagree, record a tie. Pairwise verdicts agree with humans far more than absolute scores do, and judges favor whichever image comes first.

If you cannot spawn a subagent, judge the screenshots yourself before you open any measurement output, and put this banner at the top of the report: `Degraded: visual judgment was not isolated from measurements.`

## 4. Triage

Merge measurements and judgment. One row per root cause, listing every place it shows.

| Severity | Meaning | Eligible evidence |
| --- | --- | --- |
| Blocker | A user cannot read, reach or operate something | Measured only: WCAG 1.4.3 contrast fail, WCAG 2.5.8 target fail, `CLIPPED` text, horizontal overflow, focus invisible or obscured, a layout-property animation in `reducedMotionSurvivors` |
| High | Works, but hurts most users of this page | Measured, or a judgment finding seen in 2+ viewports or themes |
| Medium | Visible inconsistency or drift | Any evidence |
| Nit | Polish | Any evidence; at most 5 |

- Pure taste ("the hero feels generic") is advisory. It can reach Medium, never Blocker.
- Never accept a judge's claim about a size, ratio or offset. Measure it, or drop it.
- No quota. Report the findings the evidence supports: zero is a valid count.
- Describe the problem and its impact. Give a fix only when it is concrete (a token, a value, a selector).

## 5. Report

Open with one line: the URL, the cells covered, and the verdict (**Block** if any Blocker, otherwise **Approve**). Then the specificity verdict in one or two sentences. Then the table:

| Severity | Where | Evidence | User impact | Fix |
| --- | --- | --- | --- | --- |
| Blocker | `p.muted`, 375 and 1440, dark | contrast 1.52:1, needs 4.5 (`audit.js`) | Secondary copy unreadable in dark mode | `--text-muted` dark value to `oklch(70% 0 0)` |

`Where` is a selector or a screenshot region, plus viewport and theme. `Evidence` is the number and the tool, or the screenshot file and region.

End with `Not verified`: every cell, state or interaction you skipped, and any JS-driven animation you could only record.

## Limits

- **Headless timing is relative.** Frame timing and `vitals` in a headless browser on a dev machine compare runs; they are not what a user's phone sees. Report deltas, not absolute frame rates.
- **Vision models misread pixels.** They guess sizes, contrast and alignment badly. Measure every pixel fact.
- **Some motion cannot be seeked.** JS or `requestAnimationFrame` animation (GSAP, scroll-linked scripts) never appears in `getAnimations()`. Record video with `record start <path>`, run the interaction, `record stop`, and judge feel from the recording.
- **Gate on WCAG 2.x.** APCA Lc values may go in the evidence column as advisory context, never as the pass/fail line.
- **The audit samples, it does not prove.** It reads the DOM at one moment in one state. A clean audit on a page you did not exercise says nothing about the states you skipped.

## Background

- UICrit (UIST 2024): few-shot examples plus a coordinate grid on the screenshot raised LLM design-critique quality by 55%. Annotated screenshots serve the same purpose.
- MLLM-as-a-Judge (Chen et al., 2024): pairwise comparison agrees with human raters; absolute scoring diverges.
- Shi et al. (2024): LLM judges show position bias, hence the swapped A/B run.
