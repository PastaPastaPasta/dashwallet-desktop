#!/usr/bin/env python3
"""Compare Cargo and nextest discovery for the non-doctest targets of a CI job."""

import json
from pathlib import Path
import re
import subprocess
import sys


def cargo_tests(args, *filters):
    listing = subprocess.run(
        ["cargo", "test", "--locked", "--color", "never", *args,
         "--", "--list", "--format", "terse", *filters],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    if listing.returncode:
        sys.exit(listing.stdout)

    tests = set()
    binary = None
    for line in listing.stdout.splitlines():
        running = re.fullmatch(r"\s+Running .+ \((.+)\)", line)
        if running:
            binary = Path(running[1]).name
        elif line.lstrip().startswith("Doc-tests "):
            binary = None
        elif binary and line.endswith(": test"):
            tests.add((binary, line.removesuffix(": test")))
    return tests


def main(args):
    listing = subprocess.check_output(
        ["cargo", "nextest", "list", "--locked", "--message-format", "json", *args],
        text=True,
    )
    nextest = {
        (Path(suite["binary-path"]).name, name): case
        for suite in json.loads(listing)["rust-suites"].values()
        for name, case in suite["testcases"].items()
    }
    cargo = cargo_tests(args)
    ignored = cargo_tests(args, "--ignored")
    runnable = {
        test for test, case in nextest.items() if case["filter-match"]["status"] == "matches"
    }
    print(f"Test inventory: cargo test {len(cargo)} ({len(ignored)} ignored), "
          f"cargo nextest list {len(nextest)} ({len(nextest) - len(runnable)} skipped)")
    differences = {
        "Missing from nextest": cargo - nextest.keys(),
        "Missing from Cargo": nextest.keys() - cargo,
        "Skipped by nextest": (cargo - ignored) - runnable,
        "Selected by nextest only": runnable - (cargo - ignored),
    }
    for label, tests in differences.items():
        for binary, test in sorted(tests):
            print(f"{label}: {binary} {test}", file=sys.stderr)
    return int(any(differences.values()))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
