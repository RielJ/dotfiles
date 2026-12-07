# Test value bar

Shared reference for judging a test, whether it already exists (`test-audit`) or is about to be written (`tdd`, `flaky-tests`, `test-suite-speed`). A test exists to catch a specific break; everything below follows from that.

## The four questions

A test earns its place only with all four answers. Otherwise extend an existing test or drop it.

1. **Protects**: what observable behavior, invariant or independent contract does it guard?
2. **Name the break**: what credible production change makes it fail? Is that change a bug or a decision? A test that only an intentional decision can fail (a constant's value, exact copy, private structure) is a change detector: it fires on redesign and sleeps through bugs.
3. **Why new**: why does existing coverage miss that break? Adding a row to a table-driven test or a shared fixture beats a near-duplicate.
4. **Seam**: does it need an export, flag, wrapper or injection hook that no production caller uses? Then test at the real boundary instead.

A test that breaks under a behavior-preserving refactor asserts implementation. Rewrite it at the owning boundary, unless exact output is the declared contract (golden files, wire formats, prompt bytes).

Value card, one line per test judged:

```
Value: protects=<...>; fails_when=<...>; why_new=<...>; seam=none|<name>; no_claim=<what green does not prove, and which mocks stand in for what>
```

## Level: put each test at the cheapest level that can catch its break

| Size | Limits | Typical cost | Belongs here |
|---|---|---|---|
| Small (unit) | One process, no I/O, no network, no real clock | Milliseconds | Pure logic, transforms, edge cases, validation, every boundary value |
| Medium (integration) | Localhost only, fakes for external services | Seconds | API handlers with a test DB, components with real children, module seams |
| Large (E2E) | Real browser, full stack | Several seconds and a lot of CPU each | A few critical user journeys and cross-layer wiring |

Most tests should be small. An E2E test that walks one edge case (an input variant, an error string, a unit conversion) pays browser cost for a break a unit test catches in milliseconds: push the case down and keep one E2E journey that proves the wiring. E2E earns its cost for: a critical journey, a cross-layer contract no lower test reaches, real browser behavior (focus, layout, GPU, pointer), and accessibility of a flow.

## Exercise the real thing

- **The mock earns no assertions.** An assertion on a double passes when the double is present and says nothing about the code. Assert the real outcome; when the call itself is the contract (a sent request, an emitted event, call count is observable), assert it with exact arguments.
- **Prefer, in order:** real implementation, fake (in-memory version), stub (canned data), mock (interaction check). Mock only what is slow, external or non-deterministic, and only at that level: learn every side effect of the real method before replacing it.
- **Mirror real data completely.** A partial mock passes while downstream code reads a field the mock left out.
- **Production classes carry production methods only.** Cleanup or reset that only tests call lives in test utilities.
- When mock setup outgrows the test logic, switch to an integration test with real components.

## Derive expectations independently

Use literals and hand-checked fixtures. An expected value computed by the code under test, or by its helpers, passes whatever the code does:

```ts
// Mirror: both sides come from the same builder, so it is always true
expect(buildQuery({ tag: "urgent" })).toBe(buildQuery({ tag: "urgent" }));
// Independent: hand-derived literal
expect(buildQuery({ tag: "urgent" })).toBe('tag:"urgent"');
```

Write tests DAMP rather than DRY: each test reads as a complete story. Shared setup that hides what a test checks costs more than the duplication it saves.

## Strong assertions

- Assert the exact value when it is knowable: `toBe(3)` over `toBeTruthy()`, the body as well as the status, the contents as well as the length, the return value rather than "does not throw".
- Browser tests assert with retrying, web-first assertions (`await expect(locator).toHaveText(...)`). `expect(await locator.count())` reads once and flakes.
- Every test asserts an outcome the user or caller can observe. A click-through with no outcome check proves only that the selectors exist.

## Stable browser locators

Pick the first that works: `getByRole` with a name, then `getByLabel` / `getByPlaceholder` / `getByText`, then `getByTestId`, then CSS scoped to a stable container. Brittle classes:

| Class | Example | Breaks when |
|---|---|---|
| Positional | `.nth(2)`, `:nth-child(3)`, `.first()` on a list whose order can change | Items are added or reordered |
| Generated class | `.css-1a2b3c`, CSS-module hashes | Any rebuild |
| Layout nesting | `div > div > span.label`, DOM-walking XPath | Markup is restructured |
| Copy-coupled | Exact marketing text used to find a control | Copy or locale changes |

`.first()` or `.nth()` is fine when the order itself is the behavior under test (the top-ranked route is first). A locator that matches two elements is a bug: keep strict mode on and narrow it with `filter({ hasText })` or a parent locator.

## The mutation check

Before calling a test file done, mutate the production code in your head. For each realistic mutation, at least one test fails:

- wrong constant or argument
- wrong branch handler
- missing state change or side effect
- empty or default return
- missing validation for zero, empty, null, unauthorized or malformed input

A mutation nothing catches marks the behavior as unprotected, or the test as tautological.
