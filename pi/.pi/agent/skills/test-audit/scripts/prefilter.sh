#!/usr/bin/env bash
# Mechanical shortlist for a test audit. Read-only: it greps tracked test files and
# prints leads, never verdicts. A lead still needs the evidence step in SKILL.md.
#
# Usage: prefilter.sh [path ...]      (default: the whole repository)
# Output: one "KIND<TAB>file:line<TAB>text" line per hit, then "SUMMARY" counts.
# Exit: 0 after printing (with or without leads), 2 outside a git repository.

set -euo pipefail

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
  echo "prefilter: run inside a git repository" >&2
  exit 2
}
cd "$(git rev-parse --show-toplevel)"

scope=("$@")
[ ${#scope[@]} -gt 0 ] || scope=(.)

# Test files: unit/integration names plus e2e and tests folders.
test_specs=(
  ':(glob)**/*.test.*' ':(glob)**/*.spec.*' ':(glob)**/*_test.*'
  ':(glob)**/test_*.py' ':(glob)**/__tests__/**' ':(glob)**/e2e/**/*.[jt]s'
  ':(glob)**/tests/**/*.py' ':(glob)**/*.cy.*'
)

# Empty files and package markers carry no tests.
files=$(git ls-files -- "${test_specs[@]}" | grep -F -x -f <(git ls-files -- "${scope[@]}") |
  while IFS= read -r f; do [ -s "$f" ] && [ "${f##*/}" != "__init__.py" ] && printf '%s\n' "$f"; done || true)
if [ -z "$files" ]; then
  echo "NO_TEST_FILES"
  exit 0
fi

# lead KIND REGEX: print every hit of an extended regex in the test files.
lead() {
  local kind=$1 regex=$2 hits
  hits=$(printf '%s\n' "$files" | xargs git grep -n -I -E -e "$regex" -- 2>/dev/null || true)
  [ -n "$hits" ] || return 0
  while IFS= read -r hit; do
    local loc=${hit%%:*} rest=${hit#*:}
    local line=${rest%%:*} text=${rest#*:}
    text=$(printf '%s' "$text" | sed -E 's/^[[:space:]]+//' | cut -c1-140)
    printf '%s\t%s:%s\t%s\n' "$kind" "$loc" "$line" "$text"
  done <<<"$hits"
}

scan() {
# Hidden tests: focused or skipped tests change what runs without failing anything.
lead FOCUSED '(\b(it|test|describe)\.only\(|\bf(it|describe)\()'
lead SKIPPED '(\b(it|test|describe)\.(skip|todo|fixme)\(|\bx(it|describe|test)\(|pytest\.mark\.skip|pytest\.skip\(|@unittest\.skip)'

# Timing guesses: fixed sleeps and busy-network waits flake under load and waste time.
lead SLEEP '(waitForTimeout\(|setTimeout\([^,]+,[[:space:]]*[0-9]{2,}\)|time\.sleep\(|asyncio\.sleep\([0-9.]*[1-9])'
lead NETWORKIDLE "networkidle"
lead FORCED '(force:[[:space:]]*true|dispatchEvent\(.click)'

# One-shot browser assertions: read once, never retried, flaky under load.
lead ONE_SHOT 'expect\(await [^)]*\.(isVisible|isHidden|isChecked|isEnabled|textContent|innerText|count|getAttribute|inputValue)\('

# Brittle locators: position, layout nesting or build-generated class names.
lead BRITTLE_SELECTOR '(nth-child|nth-of-type|\.nth\([0-9]|\.(first|last)\(\)|locator\(["'"'"']//|\.css-[a-z0-9]{5,}|\.sc-[A-Za-z]{5,}|[a-z]+__[a-z]+___[A-Za-z0-9]{5})'

# Weak assertions: an exact value is usually knowable.
lead WEAK_ASSERT '(toBeTruthy\(\)|toBeDefined\(\)|not\.toBeNull\(\)|not\.toThrow\(\)|toBeGreaterThan\(0\)|assert [a-z_]+$|assert [a-z_]+ is not None$)'

# Mock-only proof: asserting the double, not the behavior.
lead MOCK_ASSERT '(toHaveBeenCalled|assert_called|assert_called_once|assert_not_called|called_once_with)'

# Snapshots and source greps: often change detectors, sometimes a declared contract.
lead SNAPSHOT '(toMatchSnapshot\(|toMatchInlineSnapshot\(|toHaveScreenshot\(|snapshot\.assert_match)'
lead SOURCE_GREP '(readFileSync\([^)]*\.(ts|tsx|js|py|css)|read_text\(\).*\.(py|ts)|toContain\(["'"'"'](import|export|function) )'

# Files with no assertion at all.
while IFS= read -r f; do
  [ -f "$f" ] || continue
  case $f in */support/* | */fixtures/* | */helpers/* | *conftest.py | */ports.* | *.config.*) continue ;; esac
  if ! grep -q -E '(expect|assert|should|toPass|t\.(Error|Fatal|Fail)|pytest\.raises|refute)' "$f"; then
    printf 'NO_ASSERTION\t%s:1\t(no assertion keyword in file)\n' "$f"
  fi
done <<<"$files"

# Byte-identical files once whitespace is stripped.
dupes=$(while IFS= read -r f; do
  [ -f "$f" ] || continue
  printf '%s %s\n' "$(tr -d '[:space:]' <"$f" | cksum | cut -d' ' -f1)" "$f"
done <<<"$files" | sort | awk '$1==p {print pf " " $2} {p=$1; pf=$2}')
if [ -n "$dupes" ]; then
  while IFS= read -r pair; do
    printf 'NEAR_DUPLICATE\t%s:1\t(same content as %s)\n' "${pair%% *}" "${pair#* }"
  done <<<"$dupes"
fi

}

total=$(printf '%s\n' "$files" | wc -l | tr -d ' ')
scan | awk -F'\t' -v total="$total" '
  { print; n[$1]++ }
  END {
    line = "SUMMARY\ttest_files=" total
    for (k in n) line = line " " k "=" n[k]
    print line
  }'
