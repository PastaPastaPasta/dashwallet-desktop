#!/usr/bin/env bash
# Tests ci/github/linux-glibc-floor.sh against a binary of the runner itself (bash).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
script=$here/linux-glibc-floor.sh
bin=$(command -v bash)
fail() { echo "linux-glibc-floor-test: $*" >&2; exit 1; }

out=$("$script" 99.0 "$bin" 2>&1) || fail "a limit above every version failed: $out"
need=$(sed -n 's/^highest glibc symbol version needed: GLIBC_\([0-9.]*\) .*/\1/p' <<< "$out")
[[ -n "$need" ]] || fail "no highest version printed: $out"
"$script" "$need" "$bin" > /dev/null 2>&1 || fail "a limit equal to the highest version ($need) failed"
if out=$("$script" 2.0 "$bin" 2>&1); then fail "a limit below the highest version passed: $out"; fi
grep -q "needs GLIBC_$need, newer than 2.0" <<< "$out" || fail "no error names the version: $out"
if "$script" 99.0 "$script" > /dev/null 2>&1; then fail "a non-ELF file passed"; fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf '\177ELFjunk' > "$work/junk"
if "$script" 99.0 "$work/junk" > /dev/null 2>&1; then fail "an ELF file objdump cannot read passed"; fi
if "$script" 99.0 "$bin" "$work/junk" > /dev/null 2>&1; then fail "an unreadable ELF file beside a good one passed"; fi
if "$script" 99.0 > /dev/null 2>&1; then fail "no file passed"; fi
echo "linux-glibc-floor-test: ok (bash needs GLIBC_$need)"
