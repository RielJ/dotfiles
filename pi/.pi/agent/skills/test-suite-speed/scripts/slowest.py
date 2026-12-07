#!/usr/bin/env python3
"""Rank the slowest test files and tests from JUnit XML reports.

Works with the JUnit output of Vitest (--reporter=junit --outputFile=...),
Playwright (PLAYWRIGHT_JUNIT_OUTPUT_NAME=... --reporter=junit) and pytest
(--junitxml=...). Read-only; standard library only.

Usage: slowest.py REPORT.xml [REPORT.xml ...] [--top N]
Output: totals, then the top N files and tests by summed time, with their share
of the total. Exit 0 on success, 2 when no report could be read.
"""

from __future__ import annotations

import argparse
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict

SOURCE_EXTENSIONS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py")


def case_file(case: ET.Element, suite: ET.Element) -> str:
    """Best guess at the file a testcase lives in, across runners."""
    if case.get("file"):
        return case.get("file", "")
    classname = case.get("classname", "")
    # Playwright and Vitest: the classname or suite name is already a file name.
    for name in (classname, suite.get("name", "")):
        if name.endswith(SOURCE_EXTENSIONS):
            return name
    # pytest: dotted module path "pkg.tests.test_x" (or "pkg.tests.test_x.TestClass").
    if classname and "/" not in classname and " " not in classname and "." in classname:
        parts = classname.split(".")
        while parts and parts[-1][:1].isupper():
            parts.pop()
        return "/".join(parts) + ".py"
    # Vitest and Playwright put the file path in the suite name or the classname.
    return suite.get("name") or classname or "?"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("reports", nargs="+")
    parser.add_argument("--top", type=int, default=15)
    args = parser.parse_args()

    files: dict[str, float] = defaultdict(float)
    counts: dict[str, int] = defaultdict(int)
    tests: list[tuple[float, str, str]] = []
    status = {"failed": 0, "skipped": 0}
    read = 0

    for path in args.reports:
        try:
            root = ET.parse(path).getroot()
        except (OSError, ET.ParseError) as err:
            print(f"slowest: cannot read {path}: {err}", file=sys.stderr)
            continue
        read += 1
        suites = [root] if root.tag == "testsuite" else root.iter("testsuite")
        for suite in suites:
            for case in suite.findall("testcase"):
                seconds = float(case.get("time") or 0)
                where = case_file(case, suite)
                files[where] += seconds
                counts[where] += 1
                tests.append((seconds, where, case.get("name", "?")))
                if case.find("failure") is not None or case.find("error") is not None:
                    status["failed"] += 1
                if case.find("skipped") is not None:
                    status["skipped"] += 1

    if not read:
        return 2

    total = sum(files.values()) or 1e-9
    print(
        f"tests={len(tests)} files={len(files)} summed_test_time={total:.1f}s "
        f"failed={status['failed']} skipped={status['skipped']}"
    )
    print("(summed time is per-test work across all workers, not wall time)")

    print(f"\nSlowest files (top {args.top}):")
    for where, seconds in sorted(files.items(), key=lambda kv: -kv[1])[: args.top]:
        print(f"  {seconds:8.2f}s {100 * seconds / total:5.1f}%  {counts[where]:4d} tests  {where}")

    print(f"\nSlowest tests (top {args.top}):")
    for seconds, where, name in sorted(tests, reverse=True)[: args.top]:
        print(f"  {seconds:8.2f}s {100 * seconds / total:5.1f}%  {where} :: {name[:100]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
