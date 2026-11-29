import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildInstances,
  DEFAULT_THRESHOLD_MS,
  formatDuration,
  formatTable,
  type Heartbeat,
  heartbeatIdleMs,
  type Instance,
  ineligibleReason,
  isAutoSelected,
  isPiCommand,
  orphanHeartbeatPids,
  parseDuration,
  parseHeartbeat,
  parseLsofCwd,
  parsePsOutput,
  parseTmuxPanes,
  type PsRow,
} from "../logic.ts";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function heartbeat(patch: Partial<Heartbeat> = {}): Heartbeat {
  return {
    version: 1,
    pid: 100,
    cwd: "/work/app",
    startedAt: NOW - 20 * HOUR,
    busy: false,
    isSubagent: false,
    updatedAt: NOW,
    ...patch,
  };
}

function row(patch: Partial<PsRow> = {}): PsRow {
  return {
    pid: 100,
    tty: "ttys004",
    cpu: 0.1,
    rssKb: 102_400,
    command: "pi  ",
    ...patch,
  };
}

function build(
  ps: PsRow[],
  heartbeats: Heartbeat[] = [],
  atimes: [string, number][] = [],
): Instance[] {
  return buildInstances({
    ps,
    heartbeats: new Map(heartbeats.map((h) => [h.pid, h])),
    panes: parseTmuxPanes(
      "/dev/ttys004\twork:editor\t%1\n/dev/ttys075\t_pi-agents:sub-task\t%9\n",
    ),
    ttyAtimes: new Map(atimes),
    cwds: new Map([[200, "/work/old"]]),
    now: NOW,
  });
}

describe("parseDuration", () => {
  it("parses single and compound units", () => {
    assert.deepEqual(parseDuration("30m"), { ok: true, ms: 30 * 60_000 });
    assert.deepEqual(parseDuration("2h"), { ok: true, ms: 2 * HOUR });
    assert.deepEqual(parseDuration("1d"), { ok: true, ms: 24 * HOUR });
    assert.deepEqual(parseDuration("1h30m"), { ok: true, ms: 1.5 * HOUR });
    assert.deepEqual(parseDuration("1.5h"), { ok: true, ms: 1.5 * HOUR });
    assert.deepEqual(parseDuration(" 2H "), { ok: true, ms: 2 * HOUR });
  });

  it("rejects bare numbers, junk, and zero", () => {
    for (const bad of ["30", "", "h", "2x", "-2h", "2h foo", "0m"]) {
      assert.equal(parseDuration(bad).ok, false, bad);
    }
  });
});

describe("formatDuration", () => {
  it("picks a compact unit", () => {
    assert.equal(formatDuration(45_000), "45s");
    assert.equal(formatDuration(12 * 60_000), "12m");
    assert.equal(formatDuration(3 * HOUR + 5 * 60_000), "3h05m");
    assert.equal(formatDuration(52 * HOUR), "2d04h");
  });
});

describe("parsing", () => {
  it("parses ps rows including the padded pi title and no-tty rows", () => {
    const rows = parsePsOutput(
      "28173 ttys004    0.1 112992 pi  \n40050 ??         0.0   2000 /bin/bash -c echo pi\n garbage\n",
    );
    assert.deepEqual(rows, [
      { pid: 28173, tty: "ttys004", cpu: 0.1, rssKb: 112_992, command: "pi  " },
      {
        pid: 40050,
        tty: undefined,
        cpu: 0,
        rssKb: 2000,
        command: "/bin/bash -c echo pi",
      },
    ]);
  });

  it("recognizes pi commands and rejects mentions", () => {
    assert.ok(isPiCommand("pi  "));
    assert.ok(isPiCommand("pi -c"));
    assert.ok(isPiCommand("/opt/bin/pi --session x"));
    assert.ok(
      isPiCommand(
        "node /lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      ),
    );
    assert.ok(!isPiCommand("rg -i pi-coding-agent"));
    assert.ok(!isPiCommand("/bin/bash -c pi"));
    assert.ok(!isPiCommand("node server.js pi"));
    assert.ok(!isPiCommand("pip install x"));
    assert.ok(!isPiCommand(""));
  });

  it("maps tmux pane ttys to targets", () => {
    const panes = parseTmuxPanes("/dev/ttys004\twork:my window\t%1\n\n");
    assert.deepEqual(panes.get("ttys004"), {
      tty: "ttys004",
      target: "work:my window",
      paneId: "%1",
    });
    assert.equal(panes.size, 1);
  });

  it("parses lsof cwd output", () => {
    assert.deepEqual(
      [...parseLsofCwd("p12\nfcwd\nn/a/b\np34\nfcwd\nn/c d\n")],
      [
        [12, "/a/b"],
        [34, "/c d"],
      ],
    );
  });

  it("validates heartbeat files", () => {
    assert.deepEqual(parseHeartbeat(JSON.stringify(heartbeat())), heartbeat());
    assert.equal(parseHeartbeat("{not json"), undefined);
    assert.equal(
      parseHeartbeat(JSON.stringify({ ...heartbeat(), version: 2 })),
      undefined,
    );
    assert.equal(
      parseHeartbeat(JSON.stringify({ ...heartbeat(), busy: "no" })),
      undefined,
    );
  });
});

describe("idle time", () => {
  it("uses the latest of start, input, and turn end", () => {
    assert.equal(heartbeatIdleMs(heartbeat(), NOW), 20 * HOUR);
    assert.equal(
      heartbeatIdleMs(heartbeat({ lastInputAt: NOW - 3 * HOUR }), NOW),
      3 * HOUR,
    );
    assert.equal(
      heartbeatIdleMs(
        heartbeat({ lastInputAt: NOW - 3 * HOUR, lastTurnEndAt: NOW - HOUR }),
        NOW,
      ),
      HOUR,
    );
  });
});

describe("buildInstances", () => {
  it("joins heartbeats and estimates from tty atime", () => {
    const instances = build(
      [
        row({ pid: 100 }),
        row({ pid: 200, tty: "ttys009", command: "pi" }),
        row({ pid: 300, command: "zsh" }),
      ],
      [heartbeat({ pid: 100, lastInputAt: NOW - 2 * HOUR })],
      [["ttys009", NOW - 10 * HOUR]],
    );
    assert.equal(instances.length, 2);
    const [estimate, live] = instances;
    assert.equal(estimate?.source, "estimate");
    assert.equal(estimate?.idleMs, 10 * HOUR);
    assert.equal(estimate?.cwd, "/work/old");
    assert.equal(live?.source, "heartbeat");
    assert.equal(live?.idleMs, 2 * HOUR);
    assert.equal(live?.tmuxTarget, "work:editor");
  });

  it("marks estimates in the subagent tmux session", () => {
    const [instance] = build([row({ pid: 200, tty: "ttys075" })]);
    assert.ok(instance?.source === "estimate" && instance.isSubagentGuess);
  });

  it("leaves idle unknown without a tty", () => {
    const [instance] = build([row({ pid: 200, tty: undefined })]);
    assert.equal(instance?.idleMs, undefined);
    assert.equal(isAutoSelected(instance as Instance, 1, 0), false);
  });

  it("reports heartbeats whose pid is not a live pi", () => {
    const heartbeats = new Map(
      [heartbeat({ pid: 100 }), heartbeat({ pid: 555 })].map((h) => [h.pid, h]),
    );
    assert.deepEqual(
      orphanHeartbeatPids(heartbeats, [
        row({ pid: 100 }),
        row({ pid: 555, command: "vim" }),
      ]),
      [555],
    );
  });
});

describe("eligibility", () => {
  const old = NOW - 9 * HOUR;
  const cases: [string, PsRow, Heartbeat | undefined, string | undefined][] = [
    ["idle heartbeat", row(), heartbeat({ lastInputAt: old }), undefined],
    [
      "self",
      row({ pid: 42 }),
      heartbeat({ pid: 42, lastInputAt: old }),
      "self",
    ],
    ["busy", row(), heartbeat({ busy: true, lastInputAt: old }), "busy"],
    [
      "subagent",
      row(),
      heartbeat({ isSubagent: true, lastInputAt: old }),
      "subagent",
    ],
    ["quiet estimate", row({ cpu: 4.9 }), undefined, undefined],
    ["hot estimate", row({ cpu: 5.1 }), undefined, "cpu"],
    ["subagent estimate", row({ tty: "ttys075" }), undefined, "subagent"],
  ];
  for (const [name, psRow, hb, expected] of cases) {
    it(name, () => {
      const [instance] = build([psRow], hb ? [hb] : [], [
        [psRow.tty ?? "", old],
      ]);
      assert.ok(instance);
      assert.equal(ineligibleReason(instance, 42), expected);
      assert.equal(
        isAutoSelected(instance, 42, DEFAULT_THRESHOLD_MS),
        expected === undefined,
      );
    });
  }

  it("respects the threshold", () => {
    const [instance] = build(
      [row()],
      [heartbeat({ lastInputAt: NOW - 7 * HOUR })],
    );
    assert.ok(instance);
    assert.equal(isAutoSelected(instance, 42, DEFAULT_THRESHOLD_MS), false);
    assert.equal(isAutoSelected(instance, 42, 6 * HOUR), true);
  });
});

describe("formatTable", () => {
  it("shows reasons and drafts", () => {
    const table = formatTable(
      build(
        [row()],
        [heartbeat({ busy: true, hasDraft: true, sessionName: "refactor" })],
      ),
      42,
    );
    assert.match(table, /PID/);
    assert.match(table, /work:editor/);
    assert.match(table, /busy/);
    assert.match(table, /refactor/);
    assert.match(table, /\[draft\]/);
    assert.match(table, / 100M /);
  });

  it("handles no instances", () => {
    assert.equal(formatTable([], 1), "No running pi instances found.");
  });
});
