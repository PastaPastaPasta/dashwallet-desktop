#!/usr/bin/env python3
"""Supply-chain rules for the workflows (#1929), checked on every pull request (ci.yml, `changes`).

  python3 -I ci/github/workflow-lint.py [--root DIR]

1. Every `uses:` in .github/ names a local action (`./…`), or a third-party action at a full 40-hex
   commit SHA. A `docker://` image needs an `@sha256:` digest.
2. The release workflows restore no Rust or pnpm cache: no Swatinem/rust-cache, and no `cache:` or
   `cache-dependency-path:` input (actions/setup-node). A Rust target or pnpm store saved by any run on
   main would otherwise be built into a release that is then signed. Caches of downloads that are
   checked on every use (pinned-sources, linux-host-deps, CycloneDX) stay.

Standard library only. Exits 1 and prints file:line for every break.
"""

import argparse
import pathlib
import re
import sys

USES = re.compile(r"^\s*(?:-\s+)?uses:\s*(['\"]?)(?P<ref>[^\s'\"#]+)\1\s*(?:#.*)?$")
PINNED = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/[^@\s]+)?@[0-9a-f]{40}$")
DOCKER = re.compile(r"^docker://[^@\s]+@sha256:[0-9a-f]{64}$")
RELEASE_WORKFLOWS = ("release.yml", "release-sign.yml", "release-publish-signed.yml")
NO_CACHE = (
    (re.compile(r"Swatinem/rust-cache"), "restores a Rust cache"),
    (re.compile(r"^\s*cache:\s*\S"), "restores a package-manager cache (setup-node `cache:`)"),
    (re.compile(r"^\s*cache-dependency-path:"), "restores a package-manager cache"),
)


def lint(root: pathlib.Path) -> list[str]:
    errors = []
    github = root / ".github"
    files = sorted(p for p in github.rglob("*") if p.suffix in (".yml", ".yaml") and p.is_file())
    if not files:
        errors.append(f"{github}: no workflow or action files found")
    for path in files:
        rel = path.relative_to(root)
        for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if line.lstrip().startswith("#"):
                continue
            m = USES.match(line)
            if m:
                ref = m["ref"]
                if ref.startswith("./"):
                    pass
                elif ref.startswith("docker://"):
                    if not DOCKER.match(ref):
                        errors.append(f"{rel}:{n}: {ref}: pin the image by @sha256 digest")
                elif not PINNED.match(ref):
                    errors.append(f"{rel}:{n}: {ref}: pin the action to a full commit SHA")
            elif re.match(r"^\s*(?:-\s+)?uses:", line):
                errors.append(f"{rel}:{n}: unreadable `uses:` line: {line.strip()}")
            if path.parent.name == "workflows" and path.name in RELEASE_WORKFLOWS:
                for pattern, why in NO_CACHE:
                    if pattern.search(line):
                        errors.append(f"{rel}:{n}: a release build {why}: {line.strip()}")
    return errors


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=pathlib.Path(__file__).resolve().parents[2], type=pathlib.Path)
    root = ap.parse_args().root
    errors = lint(root)
    for e in errors:
        print(f"::error::workflow-lint: {e}", file=sys.stderr)
    if errors:
        return 1
    print("workflow-lint: every action is pinned by SHA and the release workflows restore no Rust or pnpm cache")
    return 0


if __name__ == "__main__":
    sys.exit(main())
