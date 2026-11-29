#!/usr/bin/env bash
set -euo pipefail

mode=${1:?usage: $0 deb VERSION PACKAGE.deb | rpm-config VERSION}
version=${2?}

[[ "$version" =~ ^([0-9]+\.[0-9]+\.[0-9]+)-rc\.([0-9]+)$ ]] || exit 0
base=${BASH_REMATCH[1]}
candidate=${BASH_REMATCH[2]}

case "$mode" in
  rpm-config)
    # Tauri defaults the stable RPM Release to 1.
    printf '{"bundle":{"linux":{"rpm":{"release":"0.rc.%s"}}}}\n' "$candidate"
    ;;
  deb)
    package=${3:?set the path to the staged .deb}
    deb_version="$base~rc.$candidate"
    original=$(dpkg-deb -f "$package" Version)
    if [[ "$original" != "$base" ]]; then
      echo "::error::$package has Version $original, expected $base before stamping $deb_version" >&2
      exit 1
    fi

    # Tauri has no Debian Version override. Replace its control archive and keep data.tar.gz intact.
    work=$(mktemp -d "${package}.XXXXXX")
    trap 'rm -rf "$work"' EXIT
    mkdir "$work/control"
    ar p "$package" control.tar.gz | tar -xpzf - -C "$work/control"
    sed -i "s/^Version: .*/Version: $deb_version/" "$work/control/control"
    tar --owner=0 --group=0 -czf "$work/control.tar.gz" -C "$work/control" .

    cp "$package" "$work/package.deb"
    ar r "$work/package.deb" "$work/control.tar.gz"
    [[ $(dpkg-deb -f "$work/package.deb" Version) == "$deb_version" ]] || exit 1
    mv "$work/package.deb" "$package"
    echo "linux-package-version: Debian Version $original -> $deb_version" >&2
    ;;
  *)
    echo "::error::unknown Linux package version mode: $mode" >&2
    exit 1
    ;;
esac
