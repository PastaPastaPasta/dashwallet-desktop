#!/usr/bin/env bash
# Tests ci/github/workflow-lint.py on this repository and on small broken trees.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
lint=$here/workflow-lint.py
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail=0

python3 -I "$lint" || { echo "FAIL: this repository's workflows"; fail=1; }

sha=3d3c42e5aac5ba805825da76410c181273ba90b1
tree() {
  rm -rf "$work/t"
  mkdir -p "$work/t/.github/workflows" "$work/t/.github/actions/a"
  printf '%s\n' "jobs:" "  a:" "    steps:" "      - uses: actions/checkout@$sha # v7.0.1" \
    "      - uses: ./.github/actions/a" > "$work/t/.github/workflows/ci.yml"
  printf '%s\n' "runs:" "  steps:" "    - uses: actions/cache/restore@$sha" > "$work/t/.github/actions/a/action.yml"
}
expect() { # expect <pass|fail> <name> <file> <line...>
  local want=$1 name=$2 file=$3
  shift 3
  tree
  printf '%s\n' "$@" >> "$work/t/$file"
  if python3 -I "$lint" --root "$work/t" 2>"$work/err"; then got=pass; else got=fail; fi
  if [[ $got != "$want" ]]; then
    echo "FAIL: $name: expected $want, got $got"; cat "$work/err"; fail=1
  else
    echo "ok: $name"
  fi
}

expect pass "pinned and local actions" .github/workflows/ci.yml "      - uses: owner/repo/sub@$sha"
expect pass "a commented-out tag reference" .github/workflows/ci.yml "      # - uses: owner/repo@v1"
expect fail "a tag" .github/workflows/ci.yml "      - uses: owner/repo@v1"
expect fail "a branch" .github/workflows/ci.yml "      - uses: owner/repo@main"
expect fail "a short SHA" .github/workflows/ci.yml "      - uses: owner/repo@3d3c42e"
expect fail "a quoted tag" .github/workflows/ci.yml "      - uses: 'owner/repo@v2'"
expect fail "no ref" .github/workflows/ci.yml "      - uses: owner/repo"
expect fail "a tag in a composite action" .github/actions/a/action.yml "    - uses: owner/repo@v3"
expect fail "a reusable workflow at a tag" .github/workflows/ci.yml "    uses: owner/repo/.github/workflows/x.yml@v1"
expect fail "a docker image by tag" .github/workflows/ci.yml "      - uses: docker://alpine:3.20"
expect pass "a docker image by digest" .github/workflows/ci.yml \
  "      - uses: docker://alpine@sha256:$(printf '%064d' 0)"
expect pass "a cache input outside the release workflows" .github/workflows/ci.yml "          cache: pnpm"

tree
printf '%s\n' "jobs:" "  b:" "    steps:" "      - uses: actions/checkout@$sha" > "$work/t/.github/workflows/release.yml"
python3 -I "$lint" --root "$work/t" >/dev/null || { echo "FAIL: a clean release.yml"; fail=1; }
for bad in "      - uses: Swatinem/rust-cache@$sha # v2.9.2" "          cache: pnpm" \
  "          cache-dependency-path: apps/desktop/pnpm-lock.yaml"; do
  for wf in release.yml release-sign.yml release-publish-signed.yml; do
    expect fail "$wf: $bad" ".github/workflows/$wf" "$bad"
  done
done

exit "$fail"
