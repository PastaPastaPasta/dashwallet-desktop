#!/usr/bin/env python3
"""Sign files with a Tauri updater (minisign) secret key, as `tauri signer sign --app-version` does.

release.yml's dashpay-desktop-rc-feed job (docs/release/updater.md): signs a release candidate's updater
artifacts with the candidate key from the `release-signing` environment. Python 3 standard library only, so
the job installs nothing and no dependency's code runs beside the key.

    DASHPAY_DESKTOP_RC_UPDATER_KEY=<tauri secret key> DASHPAY_DESKTOP_RC_UPDATER_KEY_PASSWORD=<password> \\
      ci/release/minisign-sign.py --pubkey-file <pinned .pub> --version <X.Y.Z-rc.N> <file>...

Each <file> gets <file>.sig: base64 of a minisign signature (prehashed Ed25519, BLAKE2b-512) whose trusted
comment is `timestamp:<t>\\tfile:<name>\\tversion:<version>`, which the updater requires
(`requireSignedVersion`). The secret key (base64 of a minisign secret key box, scrypt-encrypted) is read from
the environment and never written anywhere; a key whose public half is not the pinned public key is refused
before anything is signed.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import os
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True
here = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("verify_minisign", here.parent / "github" / "verify-minisign.py")
assert _spec is not None and _spec.loader is not None
vm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(vm)

KEY_ENV = "DASHPAY_DESKTOP_RC_UPDATER_KEY"
PASSWORD_ENV = "DASHPAY_DESKTOP_RC_UPDATER_KEY_PASSWORD"


def die(msg: str) -> None:
    raise SystemExit(f"minisign-sign: {msg}")


def scrypt_params(opslimit: int, memlimit: int) -> tuple[int, int, int]:
    """libsodium's crypto_pwhash_scryptsalsa208sha256 pickparams: (N, r, p)."""
    opslimit = max(opslimit, 32768)
    r = 8
    if opslimit < memlimit // 32:
        p = 1
        max_n = opslimit // (r * 4)
    else:
        max_n = memlimit // (r * 128)
    n_log2 = 1
    while n_log2 < 63 and (1 << n_log2) <= max_n // 2:
        n_log2 += 1
    if opslimit >= memlimit // 32:
        max_rp = min((opslimit // 4) // (1 << n_log2), 0x3FFFFFFF)
        p = max_rp // r
    return 1 << n_log2, r, p


def decode_secret_key(tauri_key: str, password: str) -> tuple[bytes, bytes]:
    """(key ID, 64-byte Ed25519 secret key) of a Tauri secret key (base64 of a minisign secret key box)."""
    try:
        text = base64.b64decode(tauri_key.strip(), validate=True).decode("utf-8")
    except ValueError:
        die("the secret key is not base64 of a minisign secret key")
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) != 2 or not lines[0].startswith("untrusted comment:"):
        die("the secret key is not a minisign secret key box")
    raw = base64.b64decode(lines[1])
    if len(raw) != 158 or raw[:2] != b"Ed" or raw[4:6] != b"B2":
        die("unsupported minisign secret key (want Ed25519 with a BLAKE2b checksum)")
    kdf, salt = raw[2:4], raw[6:38]
    opslimit = int.from_bytes(raw[38:46], "little")
    memlimit = int.from_bytes(raw[46:54], "little")
    keynum = raw[54:158]
    if kdf == b"Sc":
        n, r, p = scrypt_params(opslimit, memlimit)
        stream = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=n, r=r, p=p, maxmem=256 * 1024 * 1024, dklen=104)
        keynum = bytes(a ^ b for a, b in zip(keynum, stream))
    elif kdf != b"\0\0":
        die(f"unsupported minisign key derivation {kdf!r}")
    key_id, sk, checksum = keynum[:8], keynum[8:72], keynum[72:104]
    if hashlib.blake2b(b"Ed" + key_id + sk, digest_size=32).digest() != checksum:
        die("the secret key does not decrypt (wrong password?)")
    return key_id, sk


def encode_point(pt: tuple[int, int, int, int]) -> bytes:
    x, y, z, _ = pt
    zi = pow(z, vm._P - 2, vm._P)
    x, y = (x * zi) % vm._P, (y * zi) % vm._P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def ed25519_sign(sk: bytes, message: bytes) -> bytes:
    """RFC 8032 Ed25519 signature with a 64-byte secret key (seed || public key)."""
    seed, pub = sk[:32], sk[32:]
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    if encode_point(vm._ed_scalar_mul(vm._B, a)) != pub:
        die("the secret key's public half does not match its seed")
    r = int.from_bytes(hashlib.sha512(h[32:] + message).digest(), "little") % vm._L
    r_enc = encode_point(vm._ed_scalar_mul(vm._B, r))
    k = int.from_bytes(hashlib.sha512(r_enc + pub + message).digest(), "little") % vm._L
    s = (r + k * a) % vm._L
    return r_enc + s.to_bytes(32, "little")


def sign_file(key_id: bytes, sk: bytes, path: Path, version: str, timestamp: int) -> str:
    """The .sig Tauri writes for `path`: base64 of the minisign signature box."""
    h = hashlib.blake2b(digest_size=64)
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    sig = ed25519_sign(sk, h.digest())
    comment = f"timestamp:{timestamp}\tfile:{path.name}\tversion:{version}"
    global_sig = ed25519_sign(sk, sig + comment.encode("utf-8"))
    box = (
        "untrusted comment: signature from tauri secret key\n"
        f"{base64.b64encode(b'ED' + key_id + sig).decode()}\n"
        f"trusted comment: {comment}\n"
        f"{base64.b64encode(global_sig).decode()}\n"
    )
    return base64.b64encode(box.encode("utf-8")).decode()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--pubkey-file", required=True, help="the pinned public key the secret key must match")
    parser.add_argument("--version", required=True, help="the version each signature names")
    parser.add_argument("files", nargs="+", type=Path)
    args = parser.parse_args()

    tauri_key = os.environ.get(KEY_ENV, "")
    if not tauri_key.strip():
        die(f"{KEY_ENV} is not set")
    password = os.environ.get(PASSWORD_ENV, "")
    pub_key_id, pub_ed25519 = vm.validate_updater_pubkey(Path(args.pubkey_file).read_text(), args.pubkey_file)
    key_id, sk = decode_secret_key(tauri_key, password)
    if key_id != pub_key_id or sk[32:] != pub_ed25519:
        die(f"the secret key is not the pinned key {pub_key_id[::-1].hex().upper()} of {args.pubkey_file}")
    timestamp = int(time.time())
    for path in args.files:
        if not path.is_file() or path.is_symlink():
            die(f"not a regular file: {path}")
        sig = sign_file(key_id, sk, path, args.version, timestamp)
        vm.verify_file_signature(pub_key_id, pub_ed25519, path, sig, args.version)
        Path(f"{path}.sig").write_text(sig)
        print(f"minisign-sign: signed {path.name} for {args.version} (key ID {key_id[::-1].hex().upper()})")


if __name__ == "__main__":
    main()
