#!/usr/bin/env bash
# Tests ci/github/workflow-lint.py on this repository and on small broken trees.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
lint=$here/workflow-lint.py
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail=0

python3 -I "$lint" > /dev/null || { echo "FAIL: this repository's workflows"; fail=1; }

sha=3d3c42e5aac5ba805825da76410c181273ba90b1
# A tree with ci.yml and release.yml calling the composite action .github/actions/a.
tree() {
  rm -rf "$work/t"
  mkdir -p "$work/t/.github/workflows" "$work/t/.github/actions/a"
  printf '%s\n' "on: push" "jobs:" "  a:" "    steps:" "      - uses: actions/checkout@$sha # v7.0.1" \
    "      - uses: ./.github/actions/a" > "$work/t/.github/workflows/ci.yml"
  printf '%s\n' "on: push" "jobs:" "  b:" "    steps:" "      - uses: actions/checkout@$sha" \
    "      - uses: ./.github/actions/a" "        with:" "          cache: 'false'" > "$work/t/.github/workflows/release.yml"
  for wf in release-sign.yml release-publish-signed.yml; do
    printf '%s\n' "on: push" "jobs:" "  s:" "    steps:" "      - uses: actions/checkout@$sha" \
      > "$work/t/.github/workflows/$wf"
  done
  printf '%s\n' "inputs:" "  cache:" "    default: 'true'" "runs:" "  using: composite" "  steps:" \
    "    - if: inputs.cache == 'true'" "      uses: actions/cache/restore@$sha" \
    "      with:" "        path: \${{ runner.temp }}/pinned-sources" > "$work/t/.github/actions/a/action.yml"
}
expect() { # expect <pass|fail> <name> <file> <line...>: appends the lines to the file
  local want=$1 name=$2 file=$3
  shift 3
  tree
  printf '%s\n' "$@" >> "$work/t/$file"
  if python3 -I "$lint" --root "$work/t" > /dev/null 2> "$work/err"; then got=pass; else got=fail; fi
  if [[ $got != "$want" ]]; then
    echo "FAIL: $name: expected $want, got $got"; cat "$work/err"; fail=1
  else
    echo "ok: $name"
  fi
}
ci=.github/workflows/ci.yml
rel=.github/workflows/release.yml
act=.github/actions/a/action.yml

expect pass "the base tree" "$ci"
expect pass "a pinned action with a path" "$ci" "      - uses: owner/repo/sub@$sha"
expect pass "a commented-out tag reference" "$ci" "      # - uses: owner/repo@v1"
expect fail "a tag" "$ci" "      - uses: owner/repo@v1"
expect fail "a branch" "$ci" "      - uses: owner/repo@main"
expect fail "a short SHA" "$ci" "      - uses: owner/repo@3d3c42e"
expect fail "a quoted tag" "$ci" "      - uses: 'owner/repo@v2'"
expect fail "a flow-style step at a tag" "$ci" "      - {name: x, uses: owner/repo@v2}"
expect fail "a block scalar at a tag" "$ci" "      - uses: >-" "          owner/repo@v2"
expect fail "an anchored tag" "$ci" "      - uses: &a owner/repo@v2" "      - uses: *a"
expect fail "no ref" "$ci" "      - uses: owner/repo"
expect fail "a tag in a composite action" "$act" "    - uses: owner/repo@v3"
expect fail "a reusable workflow at a tag" "$ci" "  c:" "    uses: owner/repo/.github/workflows/x.yml@v1"
expect fail "a docker image by tag" "$ci" "      - uses: docker://alpine:3.20"
expect pass "a docker image by digest" "$ci" "      - uses: docker://alpine@sha256:$(printf '%064d' 0)"
expect pass "a cache outside the release workflows" "$ci" "      - uses: actions/setup-node@$sha" \
  "        with: {cache: pnpm}" "      - uses: Swatinem/rust-cache@$sha"
expect fail "not YAML" "$ci" "  - : ["

for wf in release.yml release-sign.yml release-publish-signed.yml; do
  expect fail "$wf: rust-cache" ".github/workflows/$wf" "      - uses: Swatinem/rust-cache@$sha # v2.9.2"
  expect fail "$wf: setup-node cache" ".github/workflows/$wf" "      - uses: actions/setup-node@$sha" \
    "        with:" "          cache: pnpm"
done
expect fail "signing installs unpinned tools" .github/workflows/release-sign.yml \
  "      - run: brew install osslsigncode gnupg"
expect fail "publishing installs unpinned tools across lines" .github/workflows/release-publish-signed.yml \
  "      - run: |" "          brew install \\" "            osslsigncode"
expect fail "signing installs unpinned tools after an environment assignment" .github/workflows/release-sign.yml \
  "      - run: HOMEBREW_NO_AUTO_UPDATE=1 brew install gnupg"
expect fail "publishing installs unpinned tools after another command" .github/workflows/release-publish-signed.yml \
  "      - run: echo setup && brew install osslsigncode"
expect pass "signing can read the Homebrew version" .github/workflows/release-sign.yml \
  "      - run: brew --version"
expect pass "signing uses the shared installer" .github/workflows/release-sign.yml \
  "      - run: bash ci/github/install-signing-tools.sh"
expect fail "setup-node cache in flow style" "$rel" "      - {uses: 'actions/setup-node@$sha', with: {cache: npm}}"
expect pass "setup-node without a cache" "$rel" "      - uses: actions/setup-node@$sha" "        with:" \
  "          node-version: 24"
expect fail "actions/cache of the Rust target" "$rel" "      - uses: actions/cache@$sha" "        with:" \
  "          path: rust/target" "          key: x"
expect fail "actions/cache with a verified and an unverified path" "$rel" "      - uses: actions/cache/restore@$sha" \
  "        with:" "          path: |" "            \${{ runner.temp }}/apt-cache" "            ~/.cargo" "          key: x"
expect fail "actions/cache of a checked download" "$rel" "      - uses: actions/cache/restore@$sha" \
  "        with:" "          path: \${{ runner.temp }}/cargo-cyclonedx" "          key: x"
expect fail "a lowercase rust-cache" "$rel" "      - uses: swatinem/rust-cache@$sha"
expect fail "a quoted uses key" "$rel" "      - \"uses\": Swatinem/rust-cache@$sha"
expect fail "a composite with caches called without cache: 'false'" "$rel" "      - uses: ./.github/actions/a"
expect fail "an unguarded cache step in a composite a release workflow calls" "$act" \
  "    - uses: actions/cache/save@$sha" "      with: {path: x, key: y}"
expect fail "an unpinned container image" "$rel" "    container: node:24"
expect fail "an unpinned service image" "$rel" "    services:" "      db: {image: 'postgres:17'}"
expect pass "a container image by digest" "$rel" "    container:" "      image: node@sha256:$(printf '%064d' 0)"
expect fail "rust-cache inside a local action a release workflow calls" "$act" \
  "    - uses: Swatinem/rust-cache@$sha"
expect fail "sccache's Actions cache" "$rel" "    env:" "      SCCACHE_GHA_ENABLED: 'true'"
expect fail "a compiler wrapper" "$rel" "    env: {RUSTC_WRAPPER: sccache}"
expect fail "a compiler wrapper set in a run script" "$rel" "      - run: echo RUSTC_WRAPPER=sccache >> \"\$GITHUB_ENV\""
expect fail "a caching action" "$rel" "      - uses: mozilla-actions/sccache-action@$sha"
expect fail "a cache input on another action" "$rel" "      - uses: pnpm/action-setup@$sha" "        with: {cache: true}"
expect fail "setup-python's cache" "$rel" "      - uses: actions/setup-python@$sha" "        with: {cache: pip}"
expect pass "a cache input set to false" "$rel" "      - uses: pnpm/action-setup@$sha" "        with: {cache: false}"
expect fail "a widened guard in a composite a release workflow calls" "$act" \
  "    - if: inputs.cache == 'true' || github.ref_type == 'tag'" "      uses: actions/cache/save@$sha" \
  "      with: {path: x, key: y}"
expect pass "the guard and more conditions" "$act" "    - if: inputs.cache == 'true' && steps.restore.outputs.cache-hit != 'true'" \
  "      uses: actions/cache/save@$sha" "      with: {path: x, key: y}"
expect fail "a negated guard" "$act" "    - if: \"!(inputs.cache == 'true')\"" \
  "      uses: actions/cache/save@$sha" "      with: {path: x, key: y}"
expect fail "the guard mixed with an embedded expression" "$act" \
  "    - if: inputs.cache == 'true' && \${{ true }}" "      uses: actions/cache/save@$sha" "      with: {path: x, key: y}"
expect pass "the guard in expression syntax" "$act" "    - if: \${{ inputs.cache == 'true' }}" \
  "      uses: actions/cache/save@$sha" "      with: {path: x, key: y}"
expect fail "a missing local workflow a release workflow calls" "$rel" "  c:" "    uses: ./.github/workflows/sub.yml"
tree
printf '%s\n' "  c:" "    uses: ./.github/workflows/sub.yml" >> "$work/t/$rel"
printf '%s\n' "on: workflow_call" "jobs:" "  d:" "    steps:" "      - uses: Swatinem/rust-cache@$sha" \
  > "$work/t/.github/workflows/sub.yml"
python3 -I "$lint" --root "$work/t" > "$work/err" 2>&1 || true
if grep -q 'sub.yml: jobs.d.steps\[0\]: restores a Rust cache' "$work/err"; then
  echo "ok: rust-cache in a reusable workflow a release workflow calls"
else
  echo "FAIL: rust-cache in a reusable workflow a release workflow calls"; fail=1
fi

expect fail "setup-go default cache" "$rel" "      - uses: actions/setup-go@$sha" "        with: {go-version: '1.24'}"
expect pass "setup-go with cache false" "$rel" "      - uses: actions/setup-go@$sha" "        with: {go-version: '1.24', cache: false}"
expect fail "setup-uv default enable-cache" "$rel" "      - uses: astral-sh/setup-uv@$sha" "        with: {version: '0.6'}"
expect pass "setup-uv with enable-cache false" "$rel" "      - uses: astral-sh/setup-uv@$sha" "        with: {version: '0.6', enable-cache: false}"
expect fail "setup-node package-manager-cache" "$rel" "      - uses: actions/setup-node@$sha" "        with: {node-version: 24, package-manager-cache: true}"
expect fail "RUSTC_WORKSPACE_WRAPPER in env" "$rel" "    env: {RUSTC_WORKSPACE_WRAPPER: sccache}"
expect fail "ccache through CC in env" "$rel" "    env: {CC: 'ccache gcc'}"
expect fail "ccache through CXX in run" "$rel" "      - run: export CXX=\"ccache g++\""
expect fail "env given as an expression" "$rel" "    env: \${{ fromJSON(vars.X) }}"
expect fail "actions/cache/restore with trailing slash" "$rel" "      - uses: actions/cache/restore/@$sha" "        with: {path: x, key: y}"

exit "$fail"
