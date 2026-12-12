# Secure unlock on phones (N1b)

Status: built for Android and proven on an emulator. The iOS side is written
but not yet run; its to-verify list is at the end.

## What the user gets

On a phone, the wallet is protected by the phone's own lock by default. That
means a strong biometric (fingerprint or face) or the screen lock's PIN,
pattern or password. The system prompt appears wherever the desktop asks for
the passphrase: unlock, sends, the signing window, payment authentication,
revealing the recovery phrase, identity and masternode keys, Wipe, and
Forgot passphrase. Each prompt is a fresh authentication.

"Add a passphrase" is the stronger option and is always offered:

- in onboarding, as the second choice;
- later, in Settings ▸ Security.

A passphrase wallet on a phone behaves exactly like one on the desktop, and
can also turn on **biometric unlock** (Settings ▸ Security): Face ID or a
fingerprint opens it, and the phone's PIN does not. The passphrase itself is
never stored; see "Biometric unlock of a passphrase wallet" below.

If the phone has no secure screen lock, onboarding offers only a passphrase
and says why. There is no "no passphrase" choice on a phone: the desktop's
OS-keyring option (Slot O) has no backend there.

## The app PIN's screens (owner ruling 2026-12-11)

"For mobile; the default flow is pin / faceid / touchid. passwords are advanced." A new phone
wallet is protected by a six-digit app PIN (`PIN_LENGTH`), with the phone's biometric offered on
top; a passphrase is under Advanced; the phone's lock alone (below) is no longer offered to a new
wallet, and Security ▸ Advanced moves such a wallet to a PIN. The native side (how the PIN seals
the vault's secret, the attempt counter, the biometric item) is the native lane's contract; until
it lands, `apps/desktop/src/app/pin.ts` holds its names and the renderer passes the PIN's marker
wherever a passphrase is accepted.

- **The pad** (`components/PinPad.tsx`): six dots and the phone's own keys (iOS: round keys with
  letters; Android: flat Material keys), Delete, and the biometric in the bottom-left key. No text
  field, so no caret and no keyboard; a hardware keyboard types into it. The digits live in a ref,
  never in React state or the DOM, and leave the pad once, as the credential marker. A screen
  reader hears each key's digit as its name and "n of 6 entered", never the digits entered.
- **Lock screen.** The brand, Enter PIN and the dots on hero blue; Quick Receive and Scan to pay
  in one row above the keys; the keys on the page colour below. The biometric asks by itself once
  per appearance; cancelled or failed, the pad is there, and its biometric key asks again. A wrong
  PIN shakes and clears; the last three attempts are counted; a wait is a countdown; after the last
  attempt only "Restore with recovery phrase" is left.
- **Onboarding.** Set a PIN, Confirm PIN (a mismatch says "Doesn't match" and asks the
  confirmation again), "Use Face ID?" when the phone has a biometric, then the recovery phrase as
  before; restore asks for the PIN after the phrase. The wallet is made, and its biometric turned
  on (the phone's prompt shows then), when the wallet is added.
- **Credential sheets.** With the biometric on, the button raises it ("Send with Face ID"); a
  cancel or failure shows the pad in the sheet; without it the pad shows at once. The Send review
  sends on the last digit; the vote and masternode sheets hold the PIN, as a typed passphrase,
  until their button. The recovery phrase, wipe, key and backup export, the payment and spending
  settings, a new PIN and turning the biometric on take the PIN itself, never the biometric.
- **Security.** Change PIN (the current PIN, then the new one twice), the biometric's switch
  (turning it on takes the PIN, then the phone's prompt), auto-lock, Confirm every payment, Show
  recovery phrase; under Advanced, a passphrase instead (or a PIN instead, or Set a PIN for a
  wallet the phone's lock protects).
- **The fixture** is a PIN wallet with Face ID by default (PIN `123456`); `unlock=pin-nobio` has
  no biometric on it and `pinFailed=<n>` starts it with that many wrong PINs.

## The phone's screens (wave 4)

- **Lock screen.** A device-protected wallet, or a passphrase wallet with biometric unlock on, asks
  for the phone's prompt by itself once each time the lock screen appears, and only while the app
  is on screen; after a cancel or a failure it waits for the Unlock button and says the wallet is
  still locked. The button names the method (Face ID, Touch ID, fingerprint, passcode, screen
  lock). A passphrase wallet shows the field with Unlock right under it. Quick Receive (a receive
  address, read while locked) and Scan to pay (app/lockScan.ts: the scanned payment request waits,
  alone, for the unlock, which lands on Pay filled in) sit in the thumb zone. "For mixing only" is not on a
  phone's lock screen.
- **Confirmations.** On a device-protected wallet the Send review, the vote and masternode sheets
  and every `PassphrasePrompt` show no field: their confirm button raises the phone's prompt. A
  cancelled prompt leaves the sheet open, counts no attempt and charges nothing.
- **Onboarding.** Protect with the phone's lock is one tap; a passphrase is the second choice, and
  the only one without a secure screen lock.
- **The fixture** (`apps/desktop/src/fixture/phone.ts`) pretends to be such a phone with
  `?device=ios|android`: a device-protected wallet by default, the prompt drawn over the page, and
  `unlock=`, `phoneLock=` and `prompt=` for the other wallets and the error paths (README, Fixture
  backend).

## Design

1. A device-protected wallet is an ordinary encrypted vault (Argon2id,
   passphrase slot P). Its passphrase is the lowercase hex of a random 32-byte
   secret that the phone's secure store holds behind its own prompt.
2. All the vault's strictness therefore applies unchanged, and `dw-vault`
   does not change at all. That covers:
   - the Locked state, holding no key material;
   - the failed-attempt throttle;
   - grants and `requires_credential` purposes;
   - the signing window, payment authentication and auto-lock.
3. The secret lives in a separate trait in dw-app, `DeviceSecretStore`
   (`rust/crates/dw-app/src/device_unlock.rs`). It is not dw-vault's
   `OsSecretStore` (Slot O), and it can't be wired in as one by mistake: that
   would be a type error. See "Why not Slot O" below.
4. An owner-only, atomically written index in the network's data directory,
   `device-unlock.json`, maps the vault id to the store label
   (`dw-unlock-<32 hex>`). It keeps:
   - a *pending* entry while a wallet is being created, so that a crash between
     the store write and the vault write never leaves an orphan;
   - the *previous* label while a slot is being replaced.
5. The renderer passes one marker, `DEVICE_CREDENTIAL`
   (`apps/desktop/src/app/deviceUnlock.ts`), wherever it would pass a
   passphrase. `IpcBackend` turns it into `CredentialSpec::Device{prompt}`.
   dw-app shows the system prompt, reads the secret and hands the vault a
   `Credential::Passphrase`. Every flow that takes a passphrase therefore takes
   the device credential, with nothing added to the flow.
6. A device credential is bound to the vault id it was read for. If the vault
   changed in between, the result is `CredentialRequired`, and no failed
   attempt is counted.
7. On Android, each entry is an AES-256-GCM key in the Android Keystore. The
   key is:
   - StrongBox-backed, or TEE-backed when StrongBox is missing; a key outside
     secure hardware is refused;
   - usable once per authentication (timeout 0), by `BIOMETRIC_STRONG` or
     `DEVICE_CREDENTIAL`;
   - usable only while the device is unlocked.

   The ciphertext is stored in `noBackupFilesDir` (written, synced, renamed,
   then the directory synced), and the app already has
   `allowBackup=false` with backup rules that exclude everything. The prompt
   is `BiometricPrompt` holding a `CryptoObject`, so the key itself, not the
   app, checks the authentication.
8. On iOS, each entry is a Keychain generic password with:
   - `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`;
   - a `.userPresence` access control (biometry, or the passcode as fallback);
   - `kSecAttrSynchronizable = false`;
   - the data-protection keychain.

   The prompt is an `LAContext` evaluated first and then handed to the
   Keychain call.
9. The secret crosses between the native code and Rust exactly once, as a byte
   array through JNI or C FFI, never as JSON or a JS string. Both sides zero
   their copy after the handover. A delivery that arrives after Rust stopped
   waiting is refused.
10. The bridge is synchronous for its callers. dw-app calls it from a blocking
    thread and waits at most 120 s. On timeout it closes the prompt through the
    plugin's `cancel` command. One prompt at a time: a mutex serializes them,
    and flows that change the slot hold a second mutex taken before the prompt.

### Why not Slot O

The brief (and the orchestrator's ruling, point 1) names Slot O. This design
keeps what that asks for: a hardware-backed, non-exportable key, a prompt on
every use, no user passphrase stored, no silent fallback. It does not wire the
store into Slot O, for these reasons.

In dw-vault, Slot O (`OsSecretStore`) means "the OS keeps the key, without a
prompt". `full_dek()` loads it on demand for background signers such as
`prompt_free_signer`, `unattended_signer` and `Credential::None`, and
`LockState::Unencrypted` shows no lock screen. Wiring a prompting store into
that slot would cause two problems:

- prompts would appear out of the blue for background work, or that work
  would fail;
- the wallet would never truly lock, because an unencrypted vault has no
  Locked state.

Making Slot O prompt-aware would be a deep change to dw-vault's unlock model.
The passphrase-in-store design needs none.

The cost is the calibrated Argon2id KDF (at least 256 MiB and about 500 ms) on
every device unlock, on top of the prompt. That is accepted. A later vault slot
type keyed directly by the device secret could remove it, but that is a
`dw-vault` change and is out of scope here.

## Biometric unlock of a passphrase wallet

Per the orchestrator's ruling, a passphrase wallet's Face ID or fingerprint
unlock reuses the vault's existing quick-unlock mechanism. That mechanism is
slot B (IOS-011), the one the macOS Touch ID path enrols: a random 256-bit
wrap key that seals the data key. The passphrase is never stored anywhere.

- **Turning it on.** The renderer checks the passphrase and gets a
  `changeCredential` grant. `enroll_biometric_unlock(grant, prompt)` first
  checks that the phone has a strong biometric enrolled (else
  `app.device_unlock_unavailable`, with slot B untouched), then:
  - has the vault enrol slot B (`Vault::enroll_quick_unlock`);
  - stores the wrap key in the secure store under a `dw-biounlock-` label,
    behind one system prompt;
  - records the slot in `biometric-unlock.json`.

  The key goes from Rust to the native store and back. It never reaches the
  renderer, unlike the desktop's `enroll_quick_unlock` command, which returns
  it for a native host and stays macOS-only.
- **The key's policy is stricter than a device-protected wallet's.** The
  label prefix sets it:
  - Android: `AUTH_BIOMETRIC_STRONG` only, with
    `setInvalidatedByBiometricEnrollment(true)`;
  - iOS: `.biometryCurrentSet`.

  The phone's PIN never stands in for the passphrase, and a new finger or face
  ends biometric unlock. The prompt's button is "Use passphrase".
- **Unlocking.** `unlock_with_biometrics(mixing_only, prompt)` reads the key
  behind the prompt and calls `Vault::unlock_quick`. A full unlock opens the
  payment signing window, as a typed unlock does, so payments up to the
  sealed spending limit need no second prompt for 5 minutes, unless "Ask for
  my passphrase for every payment" is on. The window is bounded by the same
  limit and the 7-day passphrase age as slot B grants.
- **A refused key turns it off.** If the key was invalidated (a new
  enrollment), or no longer opens slot B, dw-app removes slot B and the stored
  key and answers `vault.quick_unlock_unavailable`. It does so under the change
  lock and only while the index still names the refused slot, so a
  re-enrollment that finished meanwhile stays on. The lock screen then asks
  for the passphrase, and the switch reads off.
- **Turning it off.** `remove_biometric_unlock` removes slot B and the key, with
  no prompt. Replacing or deleting the vault (create, recover, wipe) forgets
  the key too.

### Why `dw-vault` changed

Slot B was a payment credential only. It issued payment grants within the
spending limit while the passphrase was fresh, and it never unlocked the
vault. To unlock with it, `dw-vault` gains `Vault::unlock_quick`. It applies
slot B's existing rules, plus the throttle of a typed unlock:

- `PassphraseStale` once the passphrase is more than 7 days old
  (`PASSPHRASE_MAX_AGE_SECS`, as for slot B grants);
- `Throttled` while a typed attempt would be;
- `QuickUnlockUnavailable` for a key that opens no slot B, which is not
  counted as an attempt.

Unlocked this way, the vault holds the data key as after a typed unlock. Three
things still need the passphrase:

- revealing the recovery phrase, Wipe, and changing a credential, because
  `requires_credential` asks for it whenever slot P exists;
- backup files, because no backup key is derived without the passphrase;
- automatic backups, which wait until the next typed unlock and record no
  failure (`AutomaticRun::Locked`).

The slot-B open code that `authorize_quick_unlock` already had moved into a
shared `open_slot_b`, so there is one implementation.

### Index file

```json
{"version":1,"slot":"dw-unlock-…","vaultId":"…","previous":{"slot":"dw-unlock-…","vaultId":"…"},"replaces":"…","superseding":true}
```

- `vaultId: null` means *pending*: the store holds the secret, and creating
  the vault has not finished.
- When dw-app resolves the slot, it looks for the recorded vault id, then the
  previous id, then the pending entry. A pending entry never resolves for the
  vault it `replaces` (a recovery that has not written its new vault yet), so
  a recovery from a passphrase wallet that stops midway leaves that wallet a
  passphrase wallet.
- A pending slot is deleted only when the vault write certainly did not
  happen. A write that failed with a storage or I/O error may have renamed the
  new vault into place before failing (the directory sync), so its slot stays
  pending and the vault opens with it at the next launch. Until the network
  is opened again, which reads the vault from disk, another create or
  recovery with the device lock is refused (`app.device_unlock_restart`, "close
  and reopen the app"), as its new pending entry would replace the one the
  vault may now use. An
  orphan secret costs nothing; a deleted one would brick the vault.
- The store authenticates what it returns (AES-GCM), so a secret the vault
  refuses is the one stored, and either the vault's passphrase changed since
  or the vault file is damaged. "Add a passphrase" marks the slot
  `superseding` before it changes the passphrase, and unmarks it when the
  change is refused without a write. Only the index's own slot can be marked
  (a recovery's previous slot is refused), and a device unlock, which holds
  the change lock from its read to its unlock, clears a mark the vault has
  just disproved, but not in a session whose "Add a passphrase" failed in a
  way that may have written the file: that session still holds the old
  passphrase in memory, so the mark waits for the next one, and "Add a
  passphrase" and the device create and recovery are refused
  (`app.device_unlock_restart`) until then. A refused secret whose slot is marked
  is stale (an "Add a passphrase" that stopped before it removed the slot):
  dw-app removes the slot, under the change lock and only if the index still
  names it, and answers `app.device_unlock_not_protected`, so the wallet
  asks for its passphrase from then on. An unmarked one is kept, as the only
  key to any copy of the vault, and the answer is
  `app.device_unlock_key_lost`.
- A label the index no longer names (a corrupt index, a create killed during
  its prompt) stays in the store as an orphan that opens nothing.
- `device_unlock_status` reports `keyLost` only when the store says the key
  is missing, invalidated or lost. A state it can't read leaves the prompt
  offered, and the read reports what went wrong.
- A corrupt index, or one naming a label that is not ours, is reported as
  `key lost`. A recovery onto the device lock over such an index puts its
  bytes back if the recovery doesn't happen. Disclosed limit: if the app is
  killed during that recovery's prompt or vault write, the pending entry
  replaces the unreadable bytes and the old vault reads as a passphrase
  wallet whose passphrase nobody knows; its device key was already lost, and
  the recovery phrase still restores it. It is never ignored, so the wallet does not silently become a
  passphrase wallet.
- The file is written owner-only (`dw_fs::create_new_owner_only`), synced,
  and renamed into place; the directory is synced after the rename.

### Commands (`rust/crates/dw-app/src/api/vault.rs`)

| Command | What it does |
| --- | --- |
| `device_unlock_status` | Whether the phone offers device unlock (and why not), whether biometrics are enrolled, whether the open vault is device-protected, and whether its key is lost |
| `create_vault_with_device(prompt)` | Writes the pending index, stores a new secret (prompting), creates the encrypted vault with it, then commits the index. On a refused prompt it rolls back the index and deletes the stored secret; on a vault write that may have landed it keeps the slot pending (see Index file) |
| `unlock_with_device(mixing_only, prompt)` | Prompts, then unlocks |
| `add_passphrase(new, prompt)` | Prompts, changes the vault's passphrase from the device secret to `new`, then forgets the device slot |
| `recover_with_device(wallet, mnemonic, bip39, prompt)` | Forgot-passphrase recovery onto a new device-protected vault |
| `enroll_biometric_unlock(grant, prompt)` | Turns on biometric unlock of a passphrase vault: enrols slot B and stores its key (one prompt) |
| `unlock_with_biometrics(mixing_only, prompt)` | Prompts for a strong biometric, then `Vault::unlock_quick` |
| `remove_biometric_unlock()` | Removes slot B and its stored key, with no prompt |
| `authorize` / `authorize_set` / `authorize_platform_send` / `destroy_vault` | Accept `CredentialSpec::Device` |

A typed passphrase is refused on a device-protected vault before the vault
sees it (`unlock`, `unlock_mixing_only`, `unlock_for`, `change_passphrase`, a
passphrase credential to `authorize*` and `destroy_vault`, and the console's
`walletpassphrase`, checked on the parsed method name, so quoting or escaping
the name does not get past it; the console answers Core's
`RPC_WALLET_WRONG_ENC_STATE`):
`app.device_unlock_required`, with no failed attempt counted. Nobody knows that
vault's passphrase, so a typed guess could only run up the throttle that the
device unlock shares, locking the owner out for days. An index that can't be
read refuses it too, with its own error, as the lock screen treats that
vault as device-protected.

`create_vault`, `recover_with_mnemonic` and `destroy_vault` forget any device
slot after they succeed. `backup_wallet` refuses a device-protected wallet with
`app.device_protected_backup` (see Backups below).

## App PIN (contract)

The owner's ruling (2026-12-11): on a phone the default is an app PIN with Face ID / Touch ID /
fingerprint on top; a passphrase is the advanced choice; the device-protected mode above is no
longer offered to new wallets (existing ones keep working). Desktop is unchanged. The design of the
PIN item and its attempt counter is in "App PIN (design)" below.

### Renderer contract

- `DeviceUnlockStatus.pin`: the network's vault is PIN-protected. `protected` is true as well (no
  passphrase field anywhere); `biometricUnlock` means the PIN's biometric item exists;
  `pinWaitSecs` is the wait before the next PIN attempt after wrong ones (`null`: none). It is
  computed from the attempt record on the boot clock at every status read, so it is current after
  every refused attempt and after a relaunch or a reboot; sheets read it to show the countdown.
  `pinAttemptsLeft` is the attempts left once three or fewer remain and the last one destroys the
  PIN (`null` otherwise, and always while a wallet's phrase is not backed up): the lock screen and
  every PIN pad say it in their status line before any attempt ("2 attempts left, then only your
  recovery phrase opens this wallet"), as `pinWrong.attemptsLeft` says it after one.
- A destroyed PIN (the last attempt failed, or its seal is gone) reads `pin: true, keyLost: true,
  biometricUnlock: false`: only the recovery phrase restores the wallet. A PIN wallet whose index
  can't be read reads the same. A PIN whose store key the phone invalidated for good reads
  `keyLost: true` only while no biometric item opens the wallet; the PIN itself answers
  `app.pin_invalidated`.
- `pinSupported` (`IpcBackend`): the fixture's choice in the fixture build; in the app, a phone.
  On a computer every PIN flow answers `app.pin_unavailable`.
- A grant asked with no credential (`unencrypted`, as `GrantModel.obtainQuietly` asks) follows the
  vault's policy alone, exactly as on a passphrase wallet: nothing of a PIN outlives the call it
  was sent with.
- `apps/desktop/src/app/deviceUnlock.ts`: `PIN_LENGTH` (6), `pinCredential(pin)` (a marker passed
  wherever a passphrase is), `isPinCredential(c)`, `isWellFormedPin(pin)`. `BIOMETRIC_CREDENTIAL`
  asks a PIN wallet for its biometric item, as it asks a passphrase wallet for slot B.
- `api/tauri.ts` maps the marker to the PIN commands, as it maps `DEVICE_CREDENTIAL`;
  `engineCredential` turns it into `CredentialSpec::Pin` for grants. On `feat/mobile-pin-contract`
  every PIN flow answers `app.pin_unavailable`.

### Flows that take the PIN credential

| Flow | Renderer call | Notes |
| --- | --- | --- |
| Create with PIN | `createVault(pinCredential(pin))` | then `setPinBiometric(pinCredential(pin), true)` if the user accepts biometrics |
| Restore with PIN | `recoverWithMnemonic(id, phrase, bip39, pinCredential(pin))` | same biometric offer after |
| Unlock (full / mixing only) | `unlock(pinCredential(pin))`, `unlockMixingOnly(…)` | `BIOMETRIC_CREDENTIAL` for the biometric item |
| Every grant and `requires_credential` purpose (pay, signing window, reveal phrase, keys, Wipe) | `authorize*` / `destroyVault` with `{kind: "passphrase", passphrase: pinCredential(pin)}`, or `BIOMETRIC_CREDENTIAL` for the biometric item (`CredentialSpec::Biometric`) | showing the phrase, Wipe, key export and credential changes take the PIN itself: the biometric item is refused there with `app.pin_required` |
| Change PIN | `changePassphrase(pinCredential(old), pinCredential(new))` | the current PIN is required; biometrics are not enough |
| PIN → passphrase | `changePassphrase(pinCredential(pin), passphrase)` | removes the PIN and biometric items |
| Passphrase → PIN | `changePassphrase(passphrase, pinCredential(pin))` | |
| Device lock → PIN | `changePassphrase(DEVICE_CREDENTIAL, pinCredential(pin))` | one system prompt for the device secret |
| Biometric on / off | `setPinBiometric(pinCredential(pin), on)` | on shows the system biometric prompt |

### Error codes

| Code | Data | Meaning |
| --- | --- | --- |
| `app.pin_wrong` | `pinWrong.attemptsLeft` (only when ≤ 3, else `null`; `pinAttemptsLeft(e)`) | the attempt was counted |
| `app.pin_wait` | `retryAfter.secs` (`retryAfterSecs(e)`) | no attempt taken until the wait ends |
| `app.pin_destroyed` | | the last attempt failed: PIN and biometric items are gone; restore with the recovery phrase |
| `app.pin_invalidated` | | the phone invalidated the PIN's store key for good (a security change): no attempt counted, nothing deleted; the biometric item may still open the wallet, else restore with the recovery phrase. Never a wrong PIN |
| `app.pin_biometric_changed` | | a new fingerprint or face invalidated the biometric item; it is gone, use the PIN |
| `app.pin_biometric_unavailable` | | no biometric item or none enrolled; use the PIN |
| `app.device_unlock_cancelled` | | the biometric prompt was closed; no PIN attempt counted |
| `app.pin_required` | | a typed passphrase or the device lock on a PIN wallet; nothing counted |
| `app.pin_not_protected` | | a PIN for a wallet without one |
| `app.pin_rejected` | | a new PIN that is not `PIN_LENGTH` digits; nothing changed |
| `app.pin_unavailable` | | no app PIN in this build or on this device |

## App PIN (design)

A PIN wallet is a device-protected wallet whose secret S the PIN releases instead of the phone's
prompt: the vault's passphrase is the hex of S, so `dw-vault` does not change and every vault rule
(Locked state, grants, `requires_credential`, signing window, auto-lock) applies as is. The code is
`rust/crates/dw-app/src/pin_unlock.rs` (seal, attempt record, boot clock, attempt gate) and the PIN
parts of `device_unlock.rs` and `api/vault.rs`.

### Items

| Slot kind | Index | Store label | Holds | Released by |
| --- | --- | --- | --- | --- |
| `Pin` | `pin-unlock.json` | `dw-pin-<32 hex>` | version ‖ salt ‖ nonce ‖ AES-256-GCM(S), key Argon2id(PIN, salt; 64 MiB, 3 passes, 1 lane), AAD the label (77 bytes) | the device-bound store key, no prompt |
| (record) | | `dw-pinstate-<same hex>` | version (2) ‖ failures ‖ clock tag (zero: the boot clock; a version 1 record held a boot id here, read as the boot clock) ‖ ms on that clock at the last failure ‖ install mark | the device-bound store key, no prompt |
| `PinBiometric` | `pin-biometric.json` | `dw-biounlock-pin-<32 hex>` | S | a strong biometric only; a new enrollment invalidates it |

- **Device-bound key** (`dw-pin` prefix). Android: an AES-256-GCM Keystore key in StrongBox or the
  TEE (a software key is refused, as for the other kinds), `setUnlockedDeviceRequired(true)`, no
  user authentication, kept across rewrites; the ciphertext in `noBackupFilesDir`
  (`allowBackup=false`). iOS: a Keychain generic password, `WhenUnlockedThisDeviceOnly`, no access
  control, not synchronizable, rewritten with `SecItemUpdate` (no Secure Enclave wrap: see the iOS
  list). The blob alone (a backup, a copied file) opens nothing without this key; the key alone
  opens nothing without the PIN.
- **PIN.** Exactly six digits (`PIN_LENGTH`, `app.pin_rejected` otherwise). It crosses IPC once per
  call, is moved into `Zeroizing` at the command boundary and is never logged, stored or returned;
  S, the derived key and the hex passphrase are zeroing buffers too (`DeviceSecret`'s `Debug` is
  redacted).
- The slot index machinery (pending, previous, superseding) is the device slot's, by kind.

### Attempts

One mutex (the store's prompt lock) serialises every PIN attempt, so two never read the same count.
`pin_unlock::attempt`:

1. Read the record. Missing or undecodable while the seal exists counts as tampering: seven failures
   just now, written back at once (three attempts left, after the wait for the eighth). With the
   seal gone too, the PIN is destroyed. A PIN that is not six digits is refused before this
   (`app.pin_rejected`) and counts nothing: it can never be right.
2. At `PIN_MAX_ATTEMPTS` (10, the brief's cap; the vault throttle itself has none): destroy the seal,
   the record and the biometric item; `app.pin_destroyed`. Only while every wallet's phrase is
   backed up ("Phrase backed up" below, `Cap::Destroys`). Otherwise (`Cap::Waits`) the count stops
   at nine: every next attempt waits the longest wait (9 failures, 32.4 days) and nothing is
   destroyed, so a forgotten PIN on a wallet whose phrase was never written down is not lost funds.
3. During a wait: `app.pin_wait` (`retryAfter.secs`); nothing is counted, not even the right PIN is
   tried.
4. Write the record with one more failure, durably (`put_bound` returns after fsync + rename on
   Android, `SecItemUpdate` on iOS). Only then:
5. Read the seal and open it. Right: reset the record, return S. Wrong: `app.pin_wrong`
   (`attemptsLeft` once ≤ 3 under `Cap::Destroys`, `null` under `Cap::Waits`), or at the tenth
   under `Cap::Destroys`, destroy everything and `app.pin_destroyed`. A seal that is not a seal
   (truncated, another version) is destroyed too.

A process killed between 4 and 5 leaves the attempt counted. Waits follow the vault throttle's
schedule (`dw_vault::throttle_wait_secs`: free for three, then 60 s × 6^(n−3)) on the **boot clock**
(Android/Linux `CLOCK_BOOTTIME`, Darwin `CLOCK_MONOTONIC`: both count sleep and neither can be set).
There is no boot id: iOS 18 refuses `kern.bootsessionuuid` to apps (Apple DTS: it "was never
considered API"), and none is needed (`pin_unlock::elapsed_ms`). The time that counts is
`now − last`; a clock behind `last` was reset by a reboot, and then the time since boot counts. Both
are at most the real time since the failure: after a reboot with a short uptime the wait counts from
boot; after one with an uptime past `last`, only `now − last` counts, less than has passed. So a
reboot or a restart never shortens a wait (it may lengthen it), and a wall-clock change cannot move
it. The biometric item counts no PIN attempt: a cancel or a failed match is the OS's (its own lockout
applies).

**A boot clock that can't be read** never skips a wait and never makes the wallet unusable for good
(`pin_unlock::reading`). Readings then come from this process's monotonic clock under a random tag of
this process. A reading on one clock counts no time toward a failure recorded on another; the first
read that finds the record on another clock moves its last failure to now (`anchored`), so the wait
restarts once, in full, and then counts down on the clock that reads. The clock is read once per
attempt or status read, and one lock serialises every read-modify-write of a record. `clock_gettime`
on these clocks does not fail in practice; if it failed for good, a wait would run only while the app
stays open and the phone awake (the process clock stops in sleep).

**The store's errors are not a wrong PIN** (the contract the native lanes keep):

- `key_state(label)`: `Present` only when the entry and its key exist and are usable now or once the
  phone is unlocked; `Missing` when there is no entry or key; `Invalidated` only for a permanent
  invalidation by the OS.
- `get` / `get_bound`: `KeyLost` only for a permanent loss. Anything passing (the phone locked
  under `setUnlockedDeviceRequired`, a busy Keystore, I/O) is `Failed`.
- Rust believes a `KeyLost` only once `key_state` agrees: `Missing` is a destroyed PIN
  (`app.pin_destroyed`), `Invalidated` is `app.pin_invalidated` (the biometric item is kept), and
  `Present` is a store failure (`app.device_unlock_failed`), which counts and deletes nothing.
- A wrong PIN never comes from the store: the AES-GCM check is Rust's.

### Phrase backed up

`rust/crates/dw-app/src/phrase_backup.rs` keeps, per wallet, whether its recovery phrase was backed
up: `phrase-backup.json` in the network's data directory (owner-only, written whole and renamed),
`verified` or `pending`. Only two paths set `verified`:

- the reveal-and-check path: `reveal_mnemonic` (and `check_new_phrase` for a phrase this process
  generated) hands out a check ticket naming four positions; `confirm_phrase_backup(ticket, words)`
  answers it. Tickets are single use (gone right or wrong), live 30 minutes and are compared in
  constant time; the words are never stored;
- a restore from the phrase (`import_wallet` of a phrase this app did not generate,
  `recover_with_*`).

A generated phrase imported before its check is `pending` ("Later"); generated phrases are known for
the process's life (the latest 32), so one imported hours later is never mistaken for a restore.
Wallets made before dw-app kept the fact get theirs once per network: the renderer hands over its
earlier "Later" list (`adoptPhraseBackups`, `usePhraseBackupMigration`; the list itself stays for the
other network), each wallet with secrets and no record becomes `pending` if listed and `verified`
otherwise, and the file is marked migrated. A vault this build creates is marked migrated at once: it
has no earlier wallets. From then on a wallet with no record (a failed write, a wallet from a backup
file or `create_wallet`) reads as `pending`; nothing the renderer sends can make it `verified`. A
wallet with secrets but no phrase (a wallet.dat or key import) added since therefore keeps the waits,
never the cap: the safe side. The renderer
keeps no fact of its own, only Home's row state: the row for a `pending` wallet that holds funds can only
be put off for a day; an empty wallet's can be dismissed until it holds funds. Watch-only wallets
have none.

### Flows

| Command | What it does |
| --- | --- |
| `create_vault_with_pin(pin)` | new S, PIN slot (index pending → record → seal), vault created with hex(S), slot committed |
| `recover_with_pin(wallet, phrase, bip39, pin)` | as `recover_with_device`, onto a new PIN slot; the old device, biometric and PIN-biometric slots go |
| `unlock_with_pin(pin, mixingOnly)` | one attempt, then `Vault::unlock` with hex(S); a device slot or slot B a cut-short conversion left goes |
| `unlock_with_biometrics` on a PIN wallet | the biometric item (prompt), then `Vault::unlock`; invalidated → the item goes, `app.pin_biometric_changed` |
| `CredentialSpec::Pin` / `::Biometric` | grants, `destroy_vault`; the biometric one is refused before any prompt for `revealSecret`, `changeCredential` and `wipe` (`app.pin_required`) |
| `change_pin(old, new)` | one attempt with the old PIN, then S re-sealed under the new one in place; the vault does not change |
| `pin_to_passphrase(pin, new)` | attempt, mark the PIN slot superseding, change the vault passphrase hex(S) → new, forget every device, PIN and biometric item (and slot B) |
| `passphrase_to_pin(passphrase, pin)` | the typed passphrase checked first (one vault attempt; a wrong one writes nothing), then a new S in a PIN slot written already marked superseding, then the vault passphrase typed → hex(S), slot B off, commit. Cut short before its seal: a marked slot without a seal is no PIN slot, and the wallet takes its passphrase. Cut short after the seal, before the change: an unlock with the PIN finds the vault refusing S, removes the marked slot and answers `app.device_unlock_not_protected` (the wallet asks for its passphrase) |
| `device_to_pin(pin, prompt)` | the device secret (one prompt), checked to open the vault (a stale one is handled as on unlock and nothing is written), sealed under the PIN in a new PIN slot, then the device slot goes; the vault does not change. A PIN slot wins over a leftover device slot, and the next PIN unlock removes it |
| `set_pin_biometric(pin, on)` | attempt; on: the biometric item (one biometric prompt); off: it goes |
| `remove_biometric_unlock` | on a PIN wallet, also removes the biometric item (no credential: it only removes a way in) |
| typed passphrase / device lock on a PIN wallet | `app.pin_required`, nothing counted (`refuse_typed`, also the console's `walletpassphrase` and Back up, which refuses as for a device-protected wallet) |

## Lifecycle

| Event | What happens | Why |
| --- | --- | --- |
| New fingerprint or face enrolled | The wallet still opens with either the biometric or the screen lock | The key is created with `setInvalidatedByBiometricEnrollment(false)`. Invalidation protects nothing here, because the device credential opens the key anyway, and it would lock out every user who adds a finger. Someone who can enroll a finger already knows the PIN. On iOS, `.userPresence` likewise survives enrollment changes |
| All biometrics removed | The screen lock still opens the wallet | `DEVICE_CREDENTIAL` is an allowed authenticator |
| Screen lock removed | The key is gone for good, and the lock screen says so: "Restore from your recovery phrase" | Android invalidates or deletes keys that require user authentication when the secure lock screen is removed. iOS deletes `WhenPasscodeSet` items when the passcode is removed. dw-app reports `key lost`, and the vault stays locked. Nothing falls back |
| App reinstalled, or app data cleared | The vault and the store are both gone, so the wallet must be restored from the recovery phrase | Both live in app-private storage. Keystore keys are deleted with the app. On iOS, Keychain items can outlive an uninstall, but the vault file is gone and the index with it, so an orphan item opens nothing. A new create uses a new label |
| Device restored from a backup, or moved to a new phone | The wallet is not restored with a working device unlock, so the recovery phrase is the path | Android excludes all app data from backup (`allowBackup=false` plus exclusion rules), and Keystore keys never leave the device. On iOS, `ThisDeviceOnly` items are not migrated. Even if an encrypted iTunes backup carried the vault file, it would open only with the secret, which did not move |
| Biometric lockout (5 wrong tries) | The prompt offers the screen lock | That is `BiometricPrompt` with `DEVICE_CREDENTIAL`. Permanent lockout also falls back to the screen lock |
| Prompt cancelled | The wallet stays locked, and no attempt is counted | Cancelling is not a failed credential |
| No secure lock screen at onboarding | Onboarding offers only a passphrase and says why | The phone's prompt would protect nothing |
| Auto-lock | Settings ▸ Security ▸ Lock automatically after: a phone starts at **1 minute** (`settings/autoLock.ts` `defaultAutoLockSecs`, mirrored by dw-app's `UiSettings::default()` under `cfg(mobile)`) and also offers **Immediately**. Every choice is time away from the app, as the official Dash wallets count it: in front the app never locks on its own. A phone's shell sends the `presence` event (iOS from its plugin, telling a system prompt from leaving; Android from the window's Suspended/Resumed), keeps that clock and locks before it says `front`. It measures time away on the boot clock, never the wall clock (`shell/away.rs`; no boot id: a reboot ends the process that holds the reading): it locks when the boot-clock gap reached the choice, the boot clock ran back or can't be read, or the wall clock was set back more than 5 s; Android's timer checks the same before it lets a covered window go. In a phone app the renderer (`app/vaultLockGuard.ts`, `app/appPresence.ts`) keeps no clock at all, from the start: its timers freeze while the app is away (an in-app browser, the app switcher) and would decide on wake, so it only follows the vault's state and takes manual Lock (the menu, the shell's lock command, a reload's lock). Without a shell (a browser), the renderer starts the wall-clock deadline when the page is hidden (our own share sheet, scanner, pickers and permission prompts are not leaving) and locks at it, or on return when the page's timers could not run; a clock set back more than 5 s locks too (`settings/autoLock.ts` `CLOCK_BACK_MS`). Immediately is stored as 1 s: the shell locks one second into the background (without a shell, the renderer when the page is hidden) | The vault zeroizes its key on lock. dw-app keeps no copy of the device secret: each read is a `Zeroizing` buffer dropped after the vault call |

### Recovery phrase

- During create the phrase is shown, then four words dw-app chose are checked.
  A phone may put that off ("Later"): the wallet stays `pending` ("Phrase
  backed up") until the phrase is shown and checked from Home or Security.
- On a device-protected wallet the phrase is the *only* backup that outlives
  the phone, and onboarding says so.
- Revealing the phrase later prompts again, like any `requires_credential`
  purpose.

### Backups

A `.dwbackup` of an encrypted vault is sealed with the vault's passphrase slot.
For a device-protected wallet that is the device secret, so the file would open
only on this phone, while this phone's store holds the key. That is useless as
a backup. So:

- Back up refuses with `app.device_protected_backup`, and the copy explains
  that the recovery phrase is the backup, or that the user can add a
  passphrase first.
- Automatic backups the engine writes on the phone are sealed the same way. On
  the phone they are harmless: they are encrypted under a 256-bit random
  secret. They are also only useful while the store has the key. The engine is
  unchanged; this note is the decision.

## Threat model

The comparison is with the official Dash wallets' PIN model, as we understand
it:

- **Dash Wallet for Android** encrypts the wallet under a 4- to 6-digit app
  PIN through scrypt. Its fingerprint option keeps the PIN encrypted under a
  Keystore key.
- **dashwallet-ios** keeps the seed in the Keychain
  (`WhenUnlockedThisDeviceOnly`) and checks an app PIN in-app, with lockout
  delays.

| Attacker | Device-protected wallet | Passphrase wallet on a phone (biometric unlock on or off) | Official apps (PIN) |
| --- | --- | --- | --- |
| (a) Stolen phone, locked | Safe while the screen lock holds. Without the screen lock, the Keystore key can't be used (`setUnlockedDeviceRequired`), and the vault needs the 256-bit secret. Brute force is rate-limited by the secure lock screen's hardware throttle | Safe. The thief needs the passphrase, then Argon2id plus the vault's throttle | Android: an extracted data file faces scrypt over a PIN of about 10^4–10^6 values, which falls to offline brute force once the file is extracted (that needs root or an exploit). iOS: the data is protected by the Keychain while the phone is locked |
| (b) Stolen phone, unlocked, app locked | The thief needs a strong biometric or the screen-lock credential at a fresh prompt. A thief who watched the owner type the PIN can open the wallet. This is the main reason to "Add a passphrase" | The thief needs the passphrase, or, with biometric unlock on, the owner's enrolled finger or face. The phone's PIN does not help, and enrolling a new finger with it ends biometric unlock. Revealing the recovery phrase, Wipe, and changing a credential still need the passphrase | The thief needs the app PIN. Watching the phone's PIN does not help, but a 4-digit PIN is guessable within the app's lockout schedule |
| (c) App-data backup (adb backup, cloud, iTunes) | Nothing leaves Android: `allowBackup=false`, the ciphertext sits in `noBackupFilesDir`, and keys are hardware-bound. On iOS, a backup can carry the vault file, but the item is `ThisDeviceOnly` and does not move. Either way the vault opens only with the 256-bit secret | Android: nothing leaves. iOS: the vault file can, and it is as strong as the passphrase under Argon2id | Depends on each app's backup settings. A PIN-protected file falls to offline brute force |
| (d) Root on a running, unlocked phone | Root cannot export the Keystore key, but it can drive the app or read process memory while the wallet is unlocked. While the wallet is locked, root still needs a user authentication to use the key. A root attacker with the PIN can use it | Root can read the passphrase from memory while it is typed, or the key while unlocked. The slot B key is usable only after a biometric match, which root cannot fake on the secure sensor path | Root reads the PIN as it is typed, or brute-forces it offline |

### App PIN against the same attackers

| Attacker | PIN wallet |
| --- | --- |
| Thief with the phone, unlocked, app locked | Ten PIN tries in total on the vault throttle's waits (three free, then 1 min, 6 min, 36 min, 3.6 h, 21.6 h, 5.4 d, 32 d, about 38 days), then the items are destroyed: one in 100,000 for a random six-digit PIN, but common PINs (123456, 000000, dates) are not refused, so a human-chosen PIN falls far more often. A thief who watched the PIN being typed opens the wallet. The biometric item needs the owner's finger or face, and a new enrollment kills it; its tries are capped by the OS lockout only, which the phone's passcode resets. The phrase, Wipe, key export and Change PIN need the PIN itself. On a phone with no screen lock this thief also has the locked phone |
| Thief with the phone, locked | The device-bound key is usable only while the device is unlocked (`setUnlockedDeviceRequired`, `WhenUnlocked`); the thief must get past the screen lock first |
| Backup thief (adb, cloud, iTunes) | Nothing on another phone: Android backs up no app data; on iOS the seal and record are `ThisDeviceOnly` and the vault file opens only with S. An encrypted backup restored to the *same* iPhone brings `ThisDeviceOnly` items back, so without more a thief with the phone and its passcode could roll the attempt record back to zero with each restore. The record carries the data directory's install mark (`pin-install-mark`, 16 random bytes, owner-only, `NSURLIsExcludedFromBackupKey`): a restore brings the record back without its mark, and a record bound to another mark reads as tampering (seven failures, the wait for the eighth from the first read). Each restore then buys at most one guess per tampered wait (21.6 h), never a free try. The mark can't tell the owner's own restore from a thief's: an owner who erases and restores their own iPhone waits 21.6 h for the PIN and then has three tries; Face ID comes back only if the restore kept its enrollment, and the recovery phrase restores at once. **Product decision needed** on that cost (the alternative, three tries with no wait, gives a thief three per restore). A record written before the mark (30 bytes, internal builds only) is kept and bound at the next attempt. If the mark can't be kept out of backups, the app logs it and asks again at every read rather than refusing the PIN |
| Malware in the app's sandbox (or root) on the running phone | It runs as the app: it can use the device-bound key, read the seal and **roll the attempt record back or delete it** (a deleted one leaves three attempts; an old copy restores the count). It can also unwrap the seal once through the device key and guess the PIN offline on any machine at Argon2id's cost (64 MiB × 3 passes a guess: all 10^6 PINs are days on one phone core, hours on a rented server), or capture the PIN as it is typed. Neither platform offers an app a rollback-proof counter; this is disclosed, as is the matching limit of the official apps. A 1.x hardening: make each guess need a hardware operation (an HMAC with a Keystore key over Argon2(PIN); an ECDH with a Secure Enclave key), so malware must guess online |
| Compromised renderer | Ten counted tries, the PIN if the user types it into a page it controls, and one biometric touch under a prompt text it chooses (the disclosed prompt-text limit). It cannot reset the counter or reach the secure store, which no capability exposes |

Where an attempt can be made without being counted: nowhere through the app (the count is written
before the PIN is tried; a crash after the write keeps it). Outside the app: only by code that
already runs as the app (the malware row), which can call `open` on a copied seal itself.

Two limits are disclosed:

- **Hardware-throttle coverage.** The vault's own throttle counts wrong
  *passphrases*. With a device credential, wrong biometrics and wrong PINs are
  counted and throttled by the OS (BiometricPrompt lockout, Gatekeeper),
  not by the vault.
- **Compromised OS.** We trust the OS prompt and the secure hardware. A
  compromised OS that fakes the prompt UI still cannot use the key without
  Keystore authorization, but it can capture the PIN.
- **Prompt text.** The renderer writes the system prompt's title, as it
  already sees a typed passphrase. A compromised renderer could label a Wipe
  or a payment's prompt "Unlock". Choosing the text in Rust from the grant's
  purpose would close that; it is not done yet.

## Android notes

- Plugin class: `org.dash.wallet.device.SecureStorePlugin`
  (`rust/crates/tauri-plugin-dw-device/android/src/main/java/SecureStore.kt`).
  It uses `androidx.biometric:biometric:1.1.0`.
- Every Keystore call and file read runs on a single worker thread. The prompt
  is shown on the main thread. Tauri's plugin commands run on the main thread
  too, so the Rust side waits on a blocking thread and never on the UI thread.
- API 30 (Android 11) is the minimum for device unlock. Before it, a key that
  accepts both biometrics and the device credential with a timeout of 0 can't
  be expressed, and the store reports `osTooOld`, so onboarding offers a
  passphrase. The app's `minSdk` stays 24.
- The error codes are `cancelled`, `lockedOut`, `lockedOutPermanent`,
  `timeout`, `unavailable` (the message carries the reason), `keyLost` and
  `failed`. They map to `app.device_unlock_*`. An `unavailable` that a screen
  lock or a fingerprint would fix (`noSecureLockScreen`, `noBiometrics`) is
  `app.device_unlock_unavailable`; one it would not (`noHardware`, `osTooOld`,
  `notSupported`) is `app.device_unlock_unsupported`, which says to choose a
  passphrase.
- `availability` can't tell a key outside secure hardware before one is made,
  so such a phone offers its lock and then refuses at `put` with `noHardware`
  (logged with the level it saw). Nothing is stored and no vault is written.
- The emulator's KeyMint is software, so the rule above refuses every key
  there. For testing only, a debuggable build on the emulator accepts a
  software key when `debug.dw.secure_store.software` is `1`
  (`adb shell setprop debug.dw.secure_store.software 1`) and logs
  `TEST ONLY: emulator software key accepted`. Keystore2 still enforces the
  per-use authentication, so the prompts behave as on a phone. A release build
  is never debuggable, so it never takes a software key. Emulator runs prove
  the flows and prompts, not the hardware level.
- The logcat tag is `DwSecureStore`. It logs labels and outcomes, never
  secrets.

## iOS: to verify (the iOS lane)

The biometric-unlock items are listed first:

- A `dw-biounlock-` item is added with `.biometryCurrentSet`. The read
  evaluates `.deviceOwnerAuthenticationWithBiometrics` with
  `localizedFallbackTitle = ""`, so no passcode button appears.
- After a new face or finger is enrolled, the read fails. Swift maps
  `errSecItemNotFound` to `keyLost` (dw-app then turns biometric unlock off)
  and `errSecAuthFailed` to `lockedOut`, which removes nothing. Check which
  status iOS returns: if it is `errSecAuthFailed`, biometric unlock stays on
  and keeps failing until it is turned off, so map it to `keyLost` only if
  it never appears for a transient failure.
- Biometry lockout returns `lockedOut`, and the passcode is never offered for
  that item.
- The iOS lane saw the lock screen report a timeout after "Use passphrase"
  at the Face ID prompt. Swift maps `.userCancel` to `cancelled`, so the
  rejection did not reach Rust before its 120 s timeout. Find out why
  (the `evaluatePolicy` completion, or the `SecItemCopyMatching` that
  follows it). The lock screen now shows nothing for a cancel, or for an
  unanswered biometric prompt, so the user sees no false message meanwhile.
- `keyState` cannot see that a `.biometryCurrentSet` item was invalidated, so
  the Security switch reads "on" until the next read fails and turns it off.
- `availability` puts `reason as Any` with `nil` into the result. Check it
  serializes as `null`; if it fails, the store reports no hardware (closed).
- Zeroing `value` and `secret` likely zeroes a copy-on-write copy. The
  dictionary and the `CFData` that `SecItemCopyMatching` returns are never
  wiped.


`rust/crates/tauri-plugin-dw-device/ios/Sources/SecureStore.swift` is written
to the same API and the same fail-closed rules. Since December 2026 it is built
with Xcode 27.0 in the Tauri iOS project and run on iOS 27.0 Simulators
(iPhone 17 Pro and iPhone SE classes, Face ID and Touch ID): the FFI links and
the plugin registers (1, 2), the Face ID usage string is present (6), and a
reinstall over old items leaves "no vault" while a new create writes new
labels (8). The rest needs a real iPhone; see "What a simulator cannot prove"
below. The original checklist:

1. It compiles in the Tauri iOS project, and the `@_silgen_name` FFI imports
   (`dw_secure_store_take` / `dw_secure_store_deliver`) link against
   `libdw_app.a`.
2. `init_plugin_dw_secure_store` is found by Tauri's `register_ios_plugin`.
3. `SecItemAdd` with `.userPresence` plus `kSecUseAuthenticationContext`:
   - does it prompt at *put* time? We pass an already-evaluated context, so it
     should not prompt twice;
   - does it fail with `errSecAuthFailed` on cancel? This must be mapped to
     `cancelled`.
4. `SecItemCopyMatching` with an evaluated `LAContext`. `touchIDAuthenticationAllowableReuseDuration`
   must be 0, so each read needs its own evaluation.
5. Removing the passcode deletes the item, and the next read maps
   `errSecItemNotFound` to `keyLost`.
6. `NSFaceIDUsageDescription` is in `Info.plist`; without it, Face ID
   crashes the app.
7. Biometric lockout falls back to the passcode with
   `.deviceOwnerAuthentication`. Cancel, `LAError.userCancel`,
   `.appCancel` and `.systemCancel` map to `cancelled`.
8. Removal on uninstall: Keychain items survive an uninstall. Verify that a
   reinstall with an old item leaves the wallet as "no vault" and that a new
   create writes a new label. Consider deleting all `dw-unlock-*` items on
   first launch with no vault.
9. The zeroizing of `Data` is best effort (`resetBytes`). Copies made by
   Security.framework are out of our hands.
10. The simulator has no Secure Enclave, but the Keychain and `LAContext`
    work there. Run the scenarios on a real device too.

### What a simulator cannot prove

A Simulator app runs as a macOS process on the Mac's kernel, with a Keychain
in a file and simulated biometry. These still need a real iPhone before a
release, and the PR that ships them says so:

- **Secure Enclave.** The simulator has none; `kSecAttrAccessControl` items are
  enforced by the simulated LocalAuthentication only.
- **A new biometric enrollment invalidating `.biometryCurrentSet` items.** On
  the simulator, unenroll and enroll left the PIN wallet's biometric item
  readable (the read did not fail as `keyLost`).
- **`ThisDeviceOnly` items and real backups.** No encrypted iTunes or iCloud
  backup and restore runs on a simulator: whether a restore to the same phone
  brings the items back (7a), and that the data root stays out of backups
  (`NSURLIsExcludedFromBackupKey` reads back as set on the simulator).
- **Reads while the phone is locked** (`errSecInteractionNotAllowed`, item 3).
- **The boot clock.** `kern.bootsessionuuid` reads on the simulator because
  the process asks the Mac's kernel. Apple removed it from the iOS app sandbox
  in iOS 18 (Apple DTS on the Developer Forums, thread 774658: it "was never
  considered API"). The clock no longer reads it ("Attempts" above): waits and
  Auto-Lock take `CLOCK_MONOTONIC` alone; what a device must still show is that
  a wait counts across sleep and a reboot never shortens it. `CLOCK_MONOTONIC` counts time asleep on Darwin
  (`clock_gettime(3)`: it "will continue to increment while the system is
  asleep"; `CLOCK_UPTIME_RAW`, like `mach_absolute_time`, does not).
- **Third-party keyboards.** `application(_:shouldAllowExtensionPointIdentifier:)`
  refuses them app-wide; a simulator has none installed to prove it.

### App PIN items (iOS)

Built and run on iOS 27.0 Simulators (December 2026): create with a PIN and
Face ID or Touch ID, unlock by biometric match and by PIN after a non-match,
wrong PINs and their waits across a kill and relaunch, Change PIN, PIN to
passphrase and back, the install mark (7a) and reinstall over old items (9).
Verdicts: 1, 2, 5, 7, 9 and 10 shown on the simulator; 6 shown for the
simulator only (its process reads the Mac's kernel; see "What a simulator
cannot prove"); 7a fixed with the install mark; 8 decided (no Secure Enclave
wrap); 3 and 4 need a real iPhone. The original checklist:

1. A `dw-pin-` or `dw-pinstate-` put stores a generic password with
   `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, no `kSecAttrAccessControl`, not
   synchronizable, and never shows a prompt (no `LAContext`, no Face ID usage).
2. A rewrite of the same label (every counted attempt rewrites `dw-pinstate-`) goes through
   `SecItemUpdate` and returns only once the item is written; `errSecItemNotFound` falls back to
   `SecItemAdd`. Kill the app right after a wrong PIN and check the count held.
3. While the phone is locked, a read returns `errSecInteractionNotAllowed`; check it maps to
   `unavailable` (no item removed, no attempt counted), not `keyLost`.
4. `dw-biounlock-pin-` items take the biometric path (`.biometryCurrentSet`); a new enrollment must
   make the read fail as `keyLost`, which removes the item and answers
   `app.pin_biometric_changed`. Same open question as above on `errSecAuthFailed`.
5. `NSFaceIDUsageDescription` is present (the PIN wallet's Face ID unlock uses it).
6. The boot clock: `clock_gettime(CLOCK_MONOTONIC)` must keep counting while the phone sleeps
   (Darwin's does; `CLOCK_UPTIME_RAW` would not); no boot id is read. Check the wait after a
   lock/sleep of several minutes reads as elapsed, and that a reboot never shortens it.
7. `maxSecret` is 128: the seal is 77 bytes; the transfer channel's limit matches the Rust side.
7a. Same-device restore (the backup row of the threat model): the install mark is in
    (`device_unlock.rs` `install_mark`, `pin_unlock.rs` `bind_record`/`unbind_record`; tests
    `a_record_restored_without_its_install_mark_reads_as_tampering`,
    `a_record_from_before_the_install_mark_is_kept_and_bound`). On a device: make an encrypted
    backup, fail three PINs, restore the backup to the same iPhone, and check the lock screen shows
    the tampered wait (21.6 h), not three free tries; check `isExcludedFromBackup` reads true on
    `<data dir>/pin-install-mark` (the Simulator shows the
    `com.apple.metadata:com_apple_backup_excludeItem` attribute on it after the rename); check
    "Offload App" and reinstalling it keep `pin-install-mark` (an offload that dropped it would read
    as tampering).
8. No Secure Enclave wrap, decided: the seal stays a `ThisDeviceOnly` Keychain item. Its class
   key is already wrapped by the device's hardware UID key, so a Keychain copied off the phone
   reads as nothing; an attacker who can read it on the phone (a jailbreak, code in the app) could
   call an SE key with no access control just the same, unwrap once and guess offline. A wrap adds
   a dependency and changes nothing for either attacker. What would help is the 1.x hardening in
   the malware row: an SE key used once per guess (ECDH over Argon2(PIN)), so guesses stay online
   on this phone; it needs a real-device spike for its cost per guess.
9. Keychain items survive an uninstall: a reinstall with an old `dw-pin-` item and no vault must
   show "no wallet", and a create must write new labels (the index files are app data and go with
   the uninstall).
10. The simulator: Keychain and the PIN path work; Face ID enrollment toggles through
    Features → Face ID. Run the attempts/waits/cap and the enrollment change on a real device too.
