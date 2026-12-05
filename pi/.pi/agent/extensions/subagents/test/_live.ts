// Opt-in tier for tests that need Docker, the network, or this machine's real repos. The default run skips them with a
// reason; `PI_TEST_LIVE=1` (or `npm run test:live`) runs them. Docker is probed only when opted in.
import { spawnSync } from "node:child_process";

const live = process.env.PI_TEST_LIVE === "1";
const dockerUp =
  live &&
  spawnSync("docker", ["info"], { stdio: "ignore", timeout: 20_000 }).status ===
    0;

// Bun omits skipped describe blocks from its counts, so say once that a tier was left out.
if (!live) {
  process.stderr.write(
    "note: live-tier tests (Docker, network, real repos) skipped; run `npm run test:live`\n",
  );
}

/** `skip` value for a measurement or a suite that reads repos outside the test's temp dirs. */
export const skipUnlessLive: string | false =
  !live && "live tier: set PI_TEST_LIVE=1 to run";

/** `skip` value for a suite that needs a running Docker daemon. */
export const skipUnlessDocker: string | false = !live
  ? "live tier: set PI_TEST_LIVE=1 to run Docker tests"
  : !dockerUp && "docker not running";

/** `skip` value for a suite that needs Docker and the public network. */
export const skipUnlessOnline: string | false =
  skipUnlessDocker ||
  (process.env.PI_SANDBOX_TEST_ONLINE === "0" && "PI_SANDBOX_TEST_ONLINE=0");
