# Driver template

Use this when a web app has no existing harness (Playwright specs, a debug CLI). Prefer the repo's own harness when it has one. A generated `verify-<app>` skill then keeps one small driver script, so sessions stop writing their own launch-and-poke scripts. Copy this skeleton to `.pi/skills/verify-<app>/driver.sh`, replace every `TODO`, and `chmod +x` it.

Rules for the driver:

- One subcommand per action. Exit 0 on success and non-zero with a one-line reason on failure.
- `--json` prints one JSON object per subcommand, so an agent can parse the result.
- Every wait has a timeout. No bare `sleep` to wait for readiness.
- `cleanup` is idempotent: running it twice, or after a failed `launch`, is safe.
- It never prints secret values. `doctor` checks that env vars are set, not what they contain.

```bash
#!/usr/bin/env bash
# verify-<app> driver. Usage: driver.sh [--json] <launch|doctor|goto <feature>|shot <name>|cleanup>
set -euo pipefail

APP_NAME="TODO-app"
START_CMD="TODO: npm run dev"
PORT="TODO: 3000"
READY_URL="http://localhost:${PORT}/"
READY_TIMEOUT=60
SESSION="verify-${APP_NAME}"
RUN_DIR="${VERIFY_RUN_DIR:-.pi/verify-runs/$(date +%Y%m%d-%H%M%S)}"
PID_FILE=".pi/verify-runs/${APP_NAME}.pid"
JSON=0

out() { # out <ok|fail> <message> [path]
  if [ "$JSON" = 1 ]; then
    printf '{"status":"%s","message":"%s","path":"%s"}\n' "$1" "$2" "${3:-}"
  else
    printf '%s: %s %s\n' "$1" "$2" "${3:-}"
  fi
  [ "$1" = ok ]
}

launch() {
  mkdir -p "$RUN_DIR"
  if curl -fsS -o /dev/null "$READY_URL"; then out ok "already running" "$READY_URL"; return; fi
  nohup bash -c "$START_CMD" >"$RUN_DIR/server.log" 2>&1 &
  echo $! >"$PID_FILE"
  for _ in $(seq 1 "$READY_TIMEOUT"); do
    curl -fsS -o /dev/null "$READY_URL" && { out ok "ready" "$RUN_DIR/server.log"; return; }
    sleep 1
  done
  out fail "not ready after ${READY_TIMEOUT}s; see log" "$RUN_DIR/server.log"
}

doctor() {
  command -v agent-browser >/dev/null || { out fail "agent-browser missing: npm i -g agent-browser"; return 1; }
  [ -d node_modules ] || { out fail "deps missing: run TODO install command"; return 1; }
  # TODO: required env vars (names only), seeded data, fresh build
  # [ -n "${DATABASE_URL:-}" ] || { out fail "DATABASE_URL not set"; return 1; }
  out ok "all checks passed"
}

goto() { # goto <feature>: route for each feature lives in features/<feature>.md
  local route
  case "$1" in
    TODO-feature) route="/TODO" ;;
    *) out fail "unknown feature: $1 (see features/)"; return 1 ;;
  esac
  agent-browser --session "$SESSION" open "http://localhost:${PORT}${route}" >/dev/null
  out ok "opened $1" "$route"
}

shot() { # shot <name>: screenshot plus console and page errors
  mkdir -p "$RUN_DIR"
  agent-browser --session "$SESSION" screenshot "$RUN_DIR/$1.png" >/dev/null
  agent-browser --session "$SESSION" console >"$RUN_DIR/$1.console.txt" || true
  agent-browser --session "$SESSION" errors >"$RUN_DIR/$1.errors.txt" || true
  out ok "captured $1" "$RUN_DIR/$1.png"
}

cleanup() {
  agent-browser --session "$SESSION" close >/dev/null 2>&1 || true
  if [ -f "$PID_FILE" ]; then
    kill "$(cat "$PID_FILE")" 2>/dev/null || true
    rm -f "$PID_FILE"
  fi
  out ok "stopped"
}

[ "${1:-}" = --json ] && { JSON=1; shift; }
cmd="${1:-}"; shift || true
case "$cmd" in
  launch|doctor|cleanup) "$cmd" ;;
  goto|shot) [ $# -ge 1 ] || out fail "$cmd needs an argument" || exit 2; "$cmd" "$1" ;;
  *) echo "usage: driver.sh [--json] <launch|doctor|goto <feature>|shot <name>|cleanup>" >&2; exit 2 ;;
esac
```

Killing by PID only stops the process the driver started, which is the point: never kill by process name. If the start command forks (some dev servers do), record the server's own PID. If you must find it by port (`lsof -ti tcp:$PORT`), check that the PID belongs to the process this run started before killing it. `cleanup` never deletes `$RUN_DIR`: evidence survives teardown.
