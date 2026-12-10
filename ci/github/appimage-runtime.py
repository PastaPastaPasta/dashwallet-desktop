#!/usr/bin/env python3
"""The pinned AppImage type-2 runtime (appimage-runtime.pin).

  appimage-runtime.py file PATH       PATH is the pinned runtime: its SHA-256 matches the pin.
  appimage-runtime.py appimage FILE   FILE starts with the pinned runtime at $LDAI_RUNTIME_FILE, byte for
                                      byte apart from the sections appimagetool fills in (MD5 digest,
                                      update information, signature and signing key).
"""

import hashlib
import os
import struct
import sys
from pathlib import Path

PIN = Path(__file__).with_name("appimage-runtime.pin")
FILLED = {b".digest_md5", b".upd_info", b".sha256_sig", b".sig_key"}


def fail(message):
    sys.exit(f"::error::appimage-runtime: {message}")


def pin():
    values = {}
    for line in PIN.read_text().splitlines():
        if line and not line.startswith("#"):
            key, _, value = line.partition("=")
            values[key] = value
    return values


def verified(path):
    if not path:
        fail("LDAI_RUNTIME_FILE is not set; run ci/github/tauri-appimage-tools.sh")
    if not Path(path).is_file():
        fail(f"the pinned runtime {path} is missing; run ci/github/tauri-appimage-tools.sh")
    data = Path(path).read_bytes()
    want = pin()
    got = hashlib.sha256(data).hexdigest()
    if got != want["APPIMAGE_RUNTIME_SHA256"]:
        fail(f"SHA-256 mismatch for {path}: {got}, pinned {want['APPIMAGE_RUNTIME_SHA256']} "
             f"(type2-runtime {want['APPIMAGE_RUNTIME_VERSION']})")
    return data


def filled_ranges(elf):
    if elf[:6] != b"\x7fELF\x02\x01":
        fail("the pinned runtime is not a little-endian ELF64 file")
    (shoff,) = struct.unpack_from("<Q", elf, 0x28)
    shentsize, shnum, shstrndx = struct.unpack_from("<HHH", elf, 0x3A)

    def section(i):
        name, _, _, _, offset, size = struct.unpack_from("<IIQQQQ", elf, shoff + i * shentsize)
        return name, offset, size

    names = section(shstrndx)[1]
    ranges = {}
    for i in range(shnum):
        name, offset, size = section(i)
        start = names + name
        label = elf[start:elf.index(b"\0", start)]
        if label in FILLED:
            ranges[label] = (offset, offset + size)
    if set(ranges) != FILLED:
        fail(f"the pinned runtime lacks sections {sorted(s.decode() for s in FILLED - set(ranges))}")
    return list(ranges.values())


def check_appimage(path):
    runtime = verified(os.environ.get("LDAI_RUNTIME_FILE", ""))
    image = Path(path).read_bytes()
    if len(image) <= len(runtime):
        fail(f"{path} is not larger than the pinned runtime")
    want, head = bytearray(runtime), bytearray(image[:len(runtime)])
    for lo, hi in filled_ranges(runtime):
        want[lo:hi] = head[lo:hi] = bytes(hi - lo)
    if want != head:
        fail(f"{path} does not start with type2-runtime {pin()['APPIMAGE_RUNTIME_VERSION']} ($LDAI_RUNTIME_FILE)")
    print(f"appimage-runtime: {path} embeds type2-runtime {pin()['APPIMAGE_RUNTIME_VERSION']}")


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ("file", "appimage"):
        sys.exit(__doc__)
    if sys.argv[1] == "file":
        verified(sys.argv[2])
    else:
        check_appimage(sys.argv[2])


if __name__ == "__main__":
    main()
