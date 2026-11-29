/**
 * Read-only `/idle list` outside pi: `node extensions/idle/list-cli.ts`.
 * Prints the same table the command shows. Never sends signals.
 */
import { formatTable } from "./logic.ts";
import { listInstances } from "./system.ts";

const { instances, cleaned } = listInstances();
process.stdout.write(`${formatTable(instances, process.pid)}\n`);
if (cleaned.length > 0)
  process.stdout.write(
    `\nRemoved stale heartbeats for dead pids: ${cleaned.join(", ")}\n`,
  );
