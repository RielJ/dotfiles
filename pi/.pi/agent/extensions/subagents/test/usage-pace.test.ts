import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  computePace,
  formatPaceNote,
  parseWeeklyUsage,
} from "../usage-pace.ts";

const HOUR = 3_600_000;
const resetsAt = new Date("2026-12-01T10:00:00Z");
const at = (hoursIntoWeek: number) =>
  new Date(resetsAt.getTime() - (168 - hoursIntoWeek) * HOUR);

describe("usage pace", () => {
  it("warns when the week is on pace to run out (26% after 18h)", () => {
    const pace = computePace({ utilization: 26, resetsAt }, at(18));
    assert.ok(pace);
    assert.equal(Math.round(pace.projected), 243);
    const note = formatPaceNote(pace);
    assert.match(note ?? "", /at 26% after 18h of 7d/);
    assert.match(note ?? "", /~243% by the reset at 2026-12-01 10:00 UTC/);
  });

  it("stays quiet on pace, and in the noisy first hours", () => {
    assert.equal(
      formatPaceNote(computePace({ utilization: 50, resetsAt }, at(100))),
      null,
    );
    assert.equal(
      formatPaceNote(computePace({ utilization: 6, resetsAt }, at(2))),
      null,
    );
  });

  it("rejects windows it cannot place in the week", () => {
    assert.equal(computePace({ utilization: 30, resetsAt }, resetsAt), null);
    assert.equal(computePace({ utilization: 30, resetsAt }, at(-5)), null);
  });

  it("parses the oauth usage payload and ignores other shapes", () => {
    assert.deepEqual(
      parseWeeklyUsage({
        seven_day: {
          utilization: 26,
          resets_at: "2026-12-01T10:00:00.401127+00:00",
        },
        five_hour: { utilization: 3 },
      }),
      { utilization: 26, resetsAt: new Date("2026-12-01T10:00:00.401Z") },
    );
    assert.equal(parseWeeklyUsage({ seven_day: null }), null);
    assert.equal(parseWeeklyUsage({ seven_day: { utilization: "26" } }), null);
    assert.equal(parseWeeklyUsage("nope"), null);
  });
});
