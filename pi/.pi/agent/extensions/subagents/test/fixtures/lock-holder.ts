// Separate process for the cross-session lock test: take a lock (polling),
// hold it for HOLD_MS, release, and print the window as JSON.
import { release, tryAcquire } from "../../test-coordinator/locks.ts";

const [requestId, group, holdMs] = process.argv.slice(2);
const deadline = Date.now() + 20_000;
for (;;) {
  const r = tryAcquire({
    requestId,
    sessionId: `proc-${process.pid}`,
    repo: null,
    cwd: "/tmp",
    command: "fake playwright",
    mode: "shared",
    groups: [group],
  });
  if (r.ok) break;
  if (Date.now() > deadline) {
    process.stdout.write(
      `${JSON.stringify({ requestId, error: "timeout" })}\n`,
    );
    process.exit(1);
  }
  await new Promise((res) => setTimeout(res, 25));
}
const start = Date.now();
await new Promise((res) => setTimeout(res, Number(holdMs)));
const end = Date.now();
release(requestId);
process.stdout.write(`${JSON.stringify({ requestId, start, end })}\n`);
