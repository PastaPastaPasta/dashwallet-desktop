#!/usr/bin/env bash
# GitHub Actions (release.yml): fail when the Linux release binaries need a newer glibc than MAX.
# The AppImage and .deb are built on ubuntu-22.04 (glibc 2.35) so they start on Ubuntu 22.04 and
# Debian 12 (2.36) as well as newer systems (#2155). A runner-label change, or a bundled library
# taken from somewhere newer, would raise the floor without failing anything else.
#
#   ci/github/linux-glibc-floor.sh MAX FILE...
#
# Each FILE is an ELF file, or an AppImage, whose bundled ELF files are all checked. Prints how many
# ELF files each AppImage holds and the highest GLIBC_ symbol version needed overall. A FILE given
# here that needs no GLIBC_ version at all fails: objdump could not read it, so nothing was checked.
set -euo pipefail

max=${1:?usage: linux-glibc-floor.sh MAX FILE...}
shift
[[ $# -gt 0 ]] || { echo "usage: linux-glibc-floor.sh MAX FILE..." >&2; exit 2; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

is_elf() { [[ -f "$1" && ! -L "$1" && "$(head -c 4 "$1" | od -An -c | tr -d ' ')" == '177ELF' ]]; }

worst=0 status=0
check() {
  local file=$1 label=$2 need
  need=$(objdump -T "$file" 2>/dev/null | grep -o 'GLIBC_[0-9][0-9.]*' | sed 's/^GLIBC_//' | sort -uV | tail -n 1 || true)
  if [[ -z "$need" ]]; then
    [[ "$label" == "$file" ]] || return 0
    echo "::error::$file: no GLIBC_ symbol version read (objdump -T failed or found none)" >&2
    status=1
    return 0
  fi
  if [[ "$(printf '%s\n%s\n' "$need" "$worst" | sort -V | tail -n 1)" == "$need" ]]; then worst=$need; fi
  if [[ "$(printf '%s\n%s\n' "$need" "$max" | sort -V | tail -n 1)" != "$max" ]]; then
    echo "::error::$label needs GLIBC_$need, newer than $max" >&2
    status=1
  fi
}

for file in "$@"; do
  is_elf "$file" || { echo "::error::$file is not an ELF file" >&2; exit 1; }
  if [[ "$file" == *.AppImage ]]; then
    dir="$work/$(basename "$file")"
    mkdir -p "$dir"
    abs=$(cd "$(dirname "$file")" && pwd)/$(basename "$file")
    (cd "$dir" && "$abs" --appimage-extract > /dev/null)
    count=0
    while IFS= read -r -d '' elf; do
      is_elf "$elf" || continue
      check "$elf" "$(basename "$file"):${elf#"$dir"/squashfs-root/}"
      count=$((count + 1))
    done < <(find "$dir/squashfs-root" -type f -print0)
    [[ $count -gt 0 ]] || { echo "::error::$file holds no ELF files" >&2; exit 1; }
    echo "$(basename "$file"): $count ELF files checked"
  else
    check "$file" "$file"
  fi
done
[[ "$worst" != 0 ]] || { echo "::error::no GLIBC_ symbol version read from any file" >&2; exit 1; }
echo "highest glibc symbol version needed: GLIBC_$worst (limit $max)"
exit "$status"
