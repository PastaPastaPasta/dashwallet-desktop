# DashPay Desktop 1.0: the signer's checklist

Only the release signer (Pasta) can do these steps, because each one needs his keys, his YubiKey or admin rights
on the repository. Everything else is ready. Each block is meant to be pasted as it stands into a terminal on the
Mac that holds the Dash Core signing identities.

- **Part A, once, before the 1.0 tag:** about 15 minutes. A new PGP release key with its signing subkey on the
  YubiKey, a new stable updater key, one pull request that pins both public keys, and GitHub settings cleanup.
- **Part B, release day:** about 15 minutes of typing PINs and passwords, plus waiting for the Release build, Apple's
  notary service and two workflow runs.

Use one terminal window for all of Part A, and one for all of Part B: later blocks reuse the variables that earlier
blocks set. Paste into zsh, the macOS default shell. The first lines of A0 and of B1 make zsh accept the `#`
comments and let gpg ask for PINs in the terminal. Where a block is one `&&` chain, it stops at the first failure;
read its last line before going on.

Rules: no secret goes into chat, a pull request, a commit or a GitHub secret. Private keys stay on the YubiKey,
on this Mac (passphrase-protected) or on the offline backup drive. Prompts for passphrases, PINs and passwords
come from pinentry, osslsigncode or tauri on this Mac; type them only there.

**Already done and pinned at `main`:**

- the Apple team `44RJ69WHFF` (The Dash Foundation, Inc.);
- the Windows leaf certificate (Dash Core Group, Inc., expires 2027-02-21);
- its intermediate CA in `docs/release/windows-chain.pem`, checked against Dash Core 24.0.3's signed installer;
- CI's candidate PGP key.

Detached signatures go to the branch `detached-sigs/<tag>` of this repository, so there is no extra repository to
create.

---

## Part A: once, before the 1.0 tag

### A0. Tools (2 min; skip what you already have)

```sh
setopt interactivecomments 2>/dev/null || true; export GPG_TTY=$(tty)
brew install osslsigncode libp11 yubico-piv-tool ykman opensc gnupg gh jq pnpm
export R=PastaPastaPasta/dashwallet-desktop
[ -d ~/src/dashwallet-desktop ] || git clone https://github.com/$R ~/src/dashwallet-desktop
cd ~/src/dashwallet-desktop && git fetch origin && git switch --detach origin/main
pnpm --dir apps/desktop install --frozen-lockfile        # the tauri CLI, for the updater key
security find-identity -v -p codesigning | grep 44RJ69WHFF   # expect: "Developer ID Application: … (44RJ69WHFF)"
xcrun notarytool history --keychain-profile dash-notary >/dev/null && echo "notary profile ok"
```

If the last line fails, store the notarization profile once. It prompts for the app-specific password:
`xcrun notarytool store-credentials dash-notary --apple-id "<Dash Core Apple ID>" --team-id 44RJ69WHFF`.

### A1. The PGP release key (6 min)

This key signs the git tag and `SHA256SUMS` of every stable release. The primary key (certify only) goes to an
offline drive. The signing subkey goes onto the YubiKey's OpenPGP applet. That applet is separate from the PIV slot
that holds the Windows certificate, so the Windows certificate is not touched.

First check that the applet's signature slot is free. **If `Signature key` shows a fingerprint, stop:** that slot
already holds a key, and `keytocard` would replace it. Use the fallback at the end of this section instead.

```sh
gpgconf --kill scdaemon                                        # gpg's card daemon would keep ykman off the card
ykman openpgp info | grep -i version                           # ed25519 on the card needs firmware 5.2.3+
gpg --card-status | grep -E 'Version|Signature key|PIN retry'   # want: Signature key ....: [none]
gpgconf --kill scdaemon
```

If the OpenPGP PINs were never changed (defaults: PIN `123456`, Admin PIN `12345678`), change them now with
`ykman openpgp access change-pin` and `ykman openpgp access change-admin-pin`.

Generate the key in a throwaway keyring. Set the e-mail address you want on the key first:

```sh
export KEY_EMAIL="<release e-mail address>"
export BACKUP="/Volumes/<offline backup drive>"     # an encrypted USB drive, kept offline after A2
[ -d "$BACKUP" ] && [ -w "$BACKUP" ] && gpgconf --kill scdaemon &&
  export GNUPGHOME="$(mktemp -d)" && chmod 700 "$GNUPGHOME" &&
  gpg --quick-generate-key "DashPay Desktop Release Signing Key <$KEY_EMAIL>" ed25519 cert never &&
  PGP_FPR=$(gpg --list-keys --with-colons | awk -F: '/^fpr/ { print $10; exit }') && export PGP_FPR &&
  gpg --quick-add-key "$PGP_FPR" ed25519 sign 3y &&
  gpg --armor --export-secret-keys "$PGP_FPR" > "$BACKUP/dashpay-desktop-release-$PGP_FPR.secret.asc" &&
  gpg --armor --export "$PGP_FPR" > "$BACKUP/dashpay-desktop-release-$PGP_FPR.pub.asc" &&
  cp "$GNUPGHOME/openpgp-revocs.d/$PGP_FPR.rev" "$BACKUP/dashpay-desktop-release-$PGP_FPR.rev" &&
  gpg --show-keys "$BACKUP/dashpay-desktop-release-$PGP_FPR.secret.asc" | grep -q "$PGP_FPR" &&
  echo "backup ok: PGP_FPR=$PGP_FPR"
#   pinentry asks for a passphrase twice: make it long and put it in your password manager
```

Go on only after `backup ok`. If `BACKUP` was not a mounted, writable drive, the block printed nothing: mount it,
fix `BACKUP` and paste the block again. (The last check may ask for the key passphrase once.)

Move the signing subkey onto the YubiKey. Run `gpg --edit-key "$PGP_FPR"`, then type these at its `gpg>` prompt
(don't paste them as a block):

1. `key 1`
2. `keytocard`, then choose `(1) Signature key`. Give the key passphrase, then the card's Admin PIN.
3. `save`

Put the public key into your normal keyring, link the card, and delete the throwaway keyring:

```sh
[ -s "$BACKUP/dashpay-desktop-release-$PGP_FPR.secret.asc" ] && [ -s "$BACKUP/dashpay-desktop-release-$PGP_FPR.rev" ] &&
  gpgconf --kill all && rm -rf "$GNUPGHOME" && unset GNUPGHOME &&
  gpg --import "$BACKUP/dashpay-desktop-release-$PGP_FPR.pub.asc" &&
  gpg --card-status >/dev/null &&
  gpg --list-secret-keys "$PGP_FPR" &&       # expect "sec#" (primary offline) and "ssb>" ed25519 [S] (on the card)
  echo ok | gpg --clearsign -u "$PGP_FPR" >/dev/null && echo "the YubiKey signs"   # card PIN; touch if asked
```

Optional: require a touch for every signature with `gpgconf --kill scdaemon && ykman openpgp keys set-touch sig on`
(asks for the Admin PIN).

Write `PGP_FPR` down: Part B needs it, and it is public. Keep the backup drive mounted for A2.

**Fallback, if the card's signature slot is taken:** skip `gpg --edit-key`. Before the block that deletes the
throwaway keyring, run
`gpg --armor --export-secret-subkeys "$PGP_FPR" > "$BACKUP/dashpay-desktop-release-$PGP_FPR.subkeys.asc"`. After the
`--import` line, also run `gpg --import "$BACKUP/dashpay-desktop-release-$PGP_FPR.subkeys.asc"`. The Mac then holds
only the passphrase-protected signing subkey, and `gpg --list-secret-keys` shows `sec#` and `ssb`.

### A2. The stable updater key: rotate off `ED322B963B527B21` (3 min)

`ED322B963B527B21` was once stored as a GitHub secret, so it never signs a stable feed. `release.yml` refuses to
build a stable tag with it, and `verify-minisign.py` refuses it. The new key lives only on this Mac and on the
backup drive. **No GitHub secret is set for it.**

```sh
mkdir -p -m 700 ~/.config/dashpay-desktop-release
pnpm --dir apps/desktop tauri signer generate -w ~/.config/dashpay-desktop-release/stable-updater.key
#   asks for a password twice: long, into your password manager (Part B asks for it once)
chmod 600 ~/.config/dashpay-desktop-release/stable-updater.key
cp ~/.config/dashpay-desktop-release/stable-updater.key ~/.config/dashpay-desktop-release/stable-updater.key.pub "$BACKUP/" &&
  ls -l "$BACKUP"/stable-updater.key*
```

Now eject the backup drive and keep it offline.

Delete the old key from GitHub. These are the only two secrets in the `release` environment, and nothing reads them:

```sh
gh secret delete TAURI_SIGNING_PRIVATE_KEY --env release --repo "$R"
gh secret delete TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env release --repo "$R"
gh secret list --env release --repo "$R"   # expect: no secrets
```

If a local copy of the old private key exists anywhere (an old `~/.tauri/*.key`, a password-manager entry), delete
it too.

The `release-signing` environment keeps its five candidate secrets (`APPLE_CERTIFICATE`,
`APPLE_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_P8`, `RELEASE_PGP_PRIVATE_KEY`, `RELEASE_PGP_PASSPHRASE`). They are
CI's own certificate and CI's own PGP key, for candidates only. Leave them.

### A3. Pin both public keys: one pull request (2 min)

```sh
cd ~/src/dashwallet-desktop && git fetch origin && git switch -c release/pin-1.0-keys origin/main
ci/release/pin-release-keys.sh --pgp-fpr "$PGP_FPR" \
  --updater-pub ~/.config/dashpay-desktop-release/stable-updater.key.pub
# expect: "pinned release PGP key <PGP_FPR>" and "pinned stable updater key <16 hex>"
git status --short     # exactly these 4 files, nothing else (above all, no .key file):
git add docs/release/release-key.asc docs/release/signing-identities.json \
  rust/crates/dw-app/tauri.conf.json rust/crates/dw-app/src/updates_tests.rs
git commit -m "release: pin the DashPay Desktop 1.0 release PGP key and stable updater key"
git push -u origin HEAD && gh pr create --repo "$R" --base main --fill
```

The script reads public keys only. It refuses CI's key, a key without a signing subkey, the retired updater key and
a private-key file. Post the PR link in the PM thread; review and merge are handled there.

### A4. GitHub settings (2 min)

Your account is the required reviewer of the `release` environment. `release-signing` has none, so every
candidate's macOS dmg signs with no click (RC-SIGNING.md, first section), and deploys from **tags** `v*` only (set
11-30; the block below is idempotent).

```sh
me=$(gh api user --jq .id)
gh api -X PUT "repos/$R/environments/release" --input - <<EOF
{"reviewers":[{"type":"User","id":$me}],"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
gh api -X PUT "repos/$R/environments/release-signing" --input - <<EOF
{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
gh api -X POST "repos/$R/environments/release-signing/deployment-branch-policies" -f name='v*' -f type=tag
for id in $(gh api "repos/$R/environments/release-signing/deployment-branch-policies" --jq '.branch_policies[] | select(.type == "branch") | .id'); do
  gh api -X DELETE "repos/$R/environments/release-signing/deployment-branch-policies/$id"
done
gh api "repos/$R/environments/release-signing/deployment-branch-policies" --jq '.branch_policies[] | "\(.type) \(.name)"'   # expect: tag v*
```

Then let only your account create, move or delete the signature branches `detached-sigs/*`. Anyone with write
access could otherwise push there; a forged signature would still fail the checks against the pinned keys, but it
could stall a release:

```sh
gh api -X POST "repos/$R/rulesets" --input - <<EOF
{"name":"detached-sigs","target":"branch","enforcement":"active",
 "bypass_actors":[{"actor_id":$me,"actor_type":"User","bypass_mode":"always"}],
 "conditions":{"ref_name":{"include":["refs/heads/detached-sigs/*"],"exclude":[]}},
 "rules":[{"type":"creation"},{"type":"update"},{"type":"deletion"},{"type":"non_fast_forward"}]}
EOF
gh api "repos/$R/rulesets" --jq '.[] | .name'   # expect detached-sigs among them (release-tags uses the same User bypass)
```

---

## Part B: release day (stable `v1.0.0`)

Before you start, the PM confirms these:

- the A3 pull request and the DashPay Desktop rebrand (#1507) are on `main`;
- the release notes are in their signed wording;
- the commit to tag.

Keep the YubiKey plugged in. It holds both the PIV certificate (Windows) and the OpenPGP subkey (tag and
`SHA256SUMS`).

### B1. Tag and wait for the unsigned build (2 min, then a wait of about 30 to 60 minutes)

```sh
setopt interactivecomments 2>/dev/null || true; export GPG_TTY=$(tty)
cd ~/src/dashwallet-desktop && git fetch origin --tags
export R=PastaPastaPasta/dashwallet-desktop VERSION=1.0.0 TAG=v1.0.0
export PGP_FPR=<the 40-hex fingerprint from A1>
export REL_SHA=<the full commit the PM named>
git merge-base --is-ancestor "$REL_SHA" origin/main &&
  git tag -s -u "$PGP_FPR" "$TAG" "$REL_SHA" -m "DashPay Desktop $VERSION" &&   # card PIN
  git tag -v "$TAG" &&                                                         # Good signature
  git push origin "$TAG" &&
  git switch --detach "$TAG" && TAG_SHA=$(git rev-parse "$TAG^{commit}") && export TAG_SHA &&
  echo "pushed $TAG at $TAG_SHA"
```

Go on only after `pushed v1.0.0 at <commit>`. A pushed tag is public and never moves. If the chain stopped before
the push (not on main, or a local tag of that name already exists), tell the PM.

```sh
pnpm --dir apps/desktop install --frozen-lockfile
RUN_ID=; until [ -n "$RUN_ID" ]; do sleep 10; RUN_ID=$(gh run list --repo "$R" --workflow release.yml --branch "$TAG" --event push --json databaseId,headSha --jq ".[] | select(.headSha == \"$TAG_SHA\") | .databaseId" | head -n 1); done
export RUN_ID && gh run watch "$RUN_ID" --repo "$R" --exit-status
```

A green run ends with the notice that the tag holds unsigned binaries until signatures are attached. No release
exists yet.

### B2. Sign everything on this Mac (8 min of PINs and passwords; notarization waits a few minutes)

Paste the whole block. Prompts appear in this order:

1. macOS may ask to let `codesign` use the Developer ID key: choose Always Allow.
2. osslsigncode asks for `Password`: that is the **PIV PIN**.
3. tauri asks for the **updater key password**.
4. pinentry asks for the **OpenPGP card PIN**. Touch the key if asked.

```sh
export WORK="$HOME/dashpay-desktop-release-work/$TAG"
export UNSIGNED="$WORK/unsigned" SIGS="$WORK/sigs" OUT="$WORK/out"
export APPLE_IDENTITY=$(security find-identity -v -p codesigning | grep -o '"Developer ID Application: [^"]*(44RJ69WHFF)"' | head -n 1 | tr -d '"')
echo "$APPLE_IDENTITY"
rm -rf "$WORK" && mkdir -p "$OUT" &&
ci/release/fetch-unsigned.sh --tag "$TAG" --tag-sha "$TAG_SHA" --run-id "$RUN_ID" --repo "$R" \
  --unsigned-dir "$UNSIGNED" --sigs-dir "$SIGS" &&
ci/release/sign-macos.sh --version "$VERSION" --unsigned-dir "$UNSIGNED" --sigs-dir "$SIGS" --out-dir "$OUT" \
  --identity "$APPLE_IDENTITY" --notary-profile dash-notary &&
gpgconf --kill scdaemon &&
ci/release/sign-windows.sh --version "$VERSION" --unsigned-dir "$UNSIGNED" --sigs-dir "$SIGS" --out-dir "$OUT" \
  --pkcs11-module "$(brew --prefix yubico-piv-tool)/lib/libykcs11.dylib" \
  --pkcs11-cert "pkcs11:id=%02;type=cert" --pkcs11-key "pkcs11:id=%02;type=private" \
  --chain docs/release/windows-chain.pem --tsa http://timestamp.digicert.com &&
for s in linux-x86_64.AppImage linux-amd64.deb linux-x86_64.flatpak sbom-rust.cdx.json sbom-npm.cdx.json; do
  cp "$UNSIGNED/dashpay-desktop-$VERSION-$s" "$OUT/dist/"
done &&
ci/release/sign-updater.sh --version "$VERSION" --dist-dir "$OUT/dist" --feed-dir "$OUT/feed" --sigs-dir "$SIGS" \
  --key-file ~/.config/dashpay-desktop-release/stable-updater.key --repo "$R" &&
ci/release/sign-checksums.sh --version "$VERSION" --dist-dir "$OUT/dist" --feed-dir "$OUT/feed" --sigs-dir "$SIGS" \
  --gpg-key "$PGP_FPR" &&
SIGS_COMMIT=$(ci/release/push-detached-sigs.sh --tag "$TAG" --sigs-dir "$SIGS" --gpg-key "$PGP_FPR") &&
export SIGS_COMMIT && echo "SIGS_COMMIT=$SIGS_COMMIT"
```

What to expect, in order:

- `fetch-unsigned: verified …`;
- `"status": "Accepted"` twice from notarytool, then `source=Notarized Developer ID` and `sign-macos: done`;
- `Signature verification: ok`, `Succeeded` and `sign-windows: done`. If the PIV certificate is in slot 9a, not 9c,
  use `id=%01` in both URIs;
- `verify-minisign: verified all 4 platform signatures`;
- `gpg: Good signature` with `Primary key fingerprint` = `PGP_FPR`, and 9 lines of `SHA256SUMS`;
- `push-detached-sigs: pushed … files to detached-sigs/v1.0.0`, and `SIGS_COMMIT=<40 hex>`.

The `&&` chain stops at the first failure. The failing script prints why. Fix that, then paste the block again: it
starts from a clean `$WORK`.

### B3. Rehearse, then publish (2 min, plus two runs of about 10 to 20 minutes)

```sh
gh release create "staging-dmg-$TAG" "$OUT/dist/dashpay-desktop-$VERSION-macos-universal.dmg" \
  --repo "$R" --draft --title "Staging signed dmg for $TAG"
gh workflow run release-publish-signed.yml --repo "$R" --ref "$TAG" \
  -f tag="$TAG" -f release_run_id="$RUN_ID" -f sigs_ref="$SIGS_COMMIT" -f dry_run=true
```

Open the run (`gh run list --repo "$R" --workflow release-publish-signed.yml --limit 1`), choose **Review
deployments ▸ release ▸ Approve and deploy**, and wait for green. It ends with the notice `dry_run=true on v1.0.0 …
succeeded`. Then publish with the same command without `dry_run`, and approve again:

```sh
gh workflow run release-publish-signed.yml --repo "$R" --ref "$TAG" \
  -f tag="$TAG" -f release_run_id="$RUN_ID" -f sigs_ref="$SIGS_COMMIT"
```

The workflow holds no secret. It re-attaches every signature to CI's own bytes and checks each one against the keys
pinned at the tag. It then attests the 11 files and publishes `v1.0.0` as Latest. Post "1.0 published" in the PM
thread; agents run the verification in [`verifying.md`](verifying.md) and [`CHECKLIST.md`](CHECKLIST.md) §7.

If any run fails, nothing is published. The staging draft and `detached-sigs/v1.0.0` stay. Post the failing run's
link in the PM thread.

---

## If the final candidate (`v1.0.0-rc.N`) is signed too

A candidate has no updater feed and is signed with CI's keys plus your YubiKey. That takes about 5 minutes of your
time. It needs A4 (the `release-signing` tag rule) and the repository variable set **before** the candidate's tag:
`gh variable set DW_SIGN_RC --body 1 --repo "$R"`. After the candidate's Release run is green, sign the Windows
installer and dispatch `release-sign.yml`:

```sh
setopt interactivecomments 2>/dev/null || true; export GPG_TTY=$(tty)
export R=PastaPastaPasta/dashwallet-desktop TAG=v1.0.0-rc.N VERSION=1.0.0-rc.N PGP_FPR=<from A1>
cd ~/src/dashwallet-desktop && git fetch origin --tags && git switch --detach "$TAG"
export TAG_SHA=$(git rev-parse "$TAG^{commit}")
export RUN_ID=$(gh run list --repo "$R" --workflow release.yml --branch "$TAG" --event push --limit 1 --json databaseId --jq '.[0].databaseId')
export WORK="$HOME/dashpay-desktop-release-work/$TAG" && rm -rf "$WORK" && mkdir -p "$WORK" &&
ci/release/fetch-unsigned.sh --tag "$TAG" --tag-sha "$TAG_SHA" --run-id "$RUN_ID" --repo "$R" \
  --unsigned-dir "$WORK/unsigned" --sigs-dir "$WORK/sigs" &&
gpgconf --kill scdaemon &&
ci/release/sign-windows.sh --version "$VERSION" --unsigned-dir "$WORK/unsigned" --sigs-dir "$WORK/sigs" --out-dir "$WORK/out" \
  --pkcs11-module "$(brew --prefix yubico-piv-tool)/lib/libykcs11.dylib" \
  --pkcs11-cert "pkcs11:id=%02;type=cert" --pkcs11-key "pkcs11:id=%02;type=private" \
  --chain docs/release/windows-chain.pem --tsa http://timestamp.digicert.com &&
SIGS_COMMIT=$(ci/release/push-detached-sigs.sh --tag "$TAG" --sigs-dir "$WORK/sigs" --gpg-key "$PGP_FPR") &&
export SIGS_COMMIT && gh workflow run release-sign.yml --repo "$R" --ref "$TAG" -f tag="$TAG" -f release_run_id="$RUN_ID" \
  -f windows_sig_ref="$SIGS_COMMIT" -f dry_run=true
```

Approve **release-signing** (and **release** for the publish job) on the run. Once it is green, run the same
`gh workflow run release-sign.yml …` line without `-f dry_run=true`. [`CI-SIGNING.md`](CI-SIGNING.md) has the
details.

---

## Where each output goes

| Your output | Where it goes | Secret? |
|---|---|---|
| PGP primary fingerprint (`PGP_FPR`) | `signing-identities.json` → `pgp_fingerprint`, through `pin-release-keys.sh` (A3) | public |
| PGP public key | `docs/release/release-key.asc`, through `pin-release-keys.sh` (A3) | public |
| PGP primary secret key, revocation certificate | offline backup drive only | **secret** |
| PGP signing subkey | YubiKey OpenPGP applet (or this Mac, passphrase-protected) | **secret** |
| `stable-updater.key.pub` | `tauri.conf.json` → `plugins.updater.pubkey`, and `updates_tests.rs`, through `pin-release-keys.sh` (A3) | public |
| `stable-updater.key` and its password | `~/.config/dashpay-desktop-release/`, the backup drive, your password manager. Never GitHub | **secret** |
| Detached signatures | branch `detached-sigs/<tag>` of this repository, through `push-detached-sigs.sh` | public |
| Signed `.dmg` | draft release `staging-dmg-<tag>`, deleted after publishing | public |
