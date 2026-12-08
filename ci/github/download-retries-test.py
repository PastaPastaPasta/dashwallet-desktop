#!/usr/bin/env python3
"""Check retry and time bounds on CI download commands."""

import re
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
files = [
    *ROOT.glob(".github/workflows/*.yml"),
    *ROOT.glob(".github/actions/*/action.yml"),
    *ROOT.glob("ci/github/*.sh"),
    *ROOT.glob("ci/linux/Dockerfile*"),
    *ROOT.glob("regtest/scripts/*.sh"),
    ROOT / "regtest/Dockerfile",
]
failures = []
count = 0
for path in sorted(files):
    for line_no, line in enumerate(path.read_text().splitlines(), 1):
        if not re.match(r"^\s*(?:(?:RUN|if !|&&)\s+)?curl\s", line):
            continue
        count += 1
        for option in ("--retry ", "--retry-all-errors", "--connect-timeout ", "--max-time ", "--retry-max-time "):
            if option not in line:
                failures.append(f"{path.relative_to(ROOT)}:{line_no} missing {option.strip()}")

assert count, "No CI download commands found"
assert not failures, "\n" + "\n".join(failures)
print(f"Download retry policies verified for {count} commands")
