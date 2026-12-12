# Hardware wallets

The initial integration targets **Trezor Model T** (T2T1) with universal firmware, on Dash mainnet or testnet. It has been tested against the 2.13.1 firmware emulator, not physical USB hardware. The adapter accepts the 2.9–2.13 firmware series with strict safety checks. A different model, Bitcoin-only firmware, an unfinished backup, or missing Dash support will not work. There is no automatic fallback to a software key.

## Add the account

1. Back up the device first. Close Trezor Suite and other wallet apps, then connect one Model T by USB. On Linux install the vendor's Trezor udev rules and reconnect the device. Do not run the wallet as root. Sandboxed packages also need access to the USB device.
2. Choose **Use a hardware wallet** on the welcome screen or under **Settings → Wallets → Add a wallet**. Enter the device PIN and any hidden-wallet passphrase **only on the device**. Never type the device recovery words into DashPay.
3. Choose **Show first address on Trezor**. Compare the full first address before adding the account. If in doubt, go back and start over. The local DashPay passphrase is separate from the Trezor's credentials.
4. In **Receive**, use **Verify on Trezor** for each new address before sharing it. Payment requests use a separate address: verify it in the request window, including when reopening a saved request. Compare it with the address on the device, not just the clipboard. The app cannot attest that a physical device is genuine.

If DashPay needs a new data folder after a damaged store, follow the restart prompt and choose **Use a hardware wallet** again. Never enter your hardware wallet’s recovery words. Confirm the displayed account within ten minutes of connecting. DashPay assigns a separate wallet number to each new account. Spending remains paused while DashPay loads the history and checks for pending payments. Use a separate software wallet to join DashPay.

DashPay stores the public account key, not a seed. It can follow balances and history while disconnected. Protect this key for privacy: it reveals all addresses in the account. An existing matching watch-only wallet works without adding a duplicate. The first account is `m/44'/5'/0'` on mainnet or `m/44'/1'/0'` on testnet, with normal receive and change branches. Using a different hidden wallet changes the account key.

## Sign and send

In **Send**, select coins if needed, review the payment and create the unsigned transaction. This opens **Tools → PSBT** and can copy the unsigned PSBT to the clipboard. You can also open an unsigned PSBT there. Select **Sign on Trezor**. The local authorization permits the request; it does not replace checking every recipient, amount and fee on the device. Reject unexpected details. Signing alone never sends money. Use **Broadcast Tx** separately, or save the signed transaction for later. Anyone with the signed PSBT can broadcast it.

The transaction must spend only available P2PKH coins from this account, include full previous transactions, and pay standard Dash addresses. The adapter accepts at most 128 inputs and 128 outputs, `SIGHASH_ALL` only, with no existing signatures. It refuses mixed ownership, special spending transactions and arbitrary data outputs. For **Tools → Sign/Verify**, use a wallet address and up to 1,024 bytes of printable ASCII text or line breaks. Only sign messages whose meaning you understand.

**Platform and Shielded:** an ordinary Core address verified on the device can receive a withdrawal. This includes spending a previous asset unlock, not signing a Platform transition. To fund a separate software wallet, send a normal Core payment to it first. That transfer moves custody to the software wallet. Direct asset locks, identity and DashPay keys, shielded proofs, CoinJoin and special transaction signing are not offered: the device cannot display and authorize those intents through this protocol. Other vendors can still use the existing PSBT file workflow where compatible.

## Implementation and validation

`dw-hw` uses the Trezor protobuf wire protocol (the subset in `dw-hw/src/proto.rs` follows `trezor-firmware/common/protob/messages-{management,common,bitcoin}.proto`). Production talks only to the native USB interface; UDP and DebugLink exist only in unit tests. One request runs at a time, with a three-minute idle timeout and a fifteen-minute overall limit. Cancel on the device or lock DashPay to interrupt signing. The host resumes and checks the same session, rereads the entire account key, derives input and change scripts itself, and never sends a digest for blind signing. It streams the packed version/type and length-prefixed DIP2 payload for previous transactions, using the stable txid preimage for v2 asset unlocks. It verifies every signature, constructs the transaction locally and compares its complete serialization with the device response. The engine checks coins before and after approval and reuses the existing fenced PSBT broadcast path.

From `rust/`, run `cargo test --locked -p dw-hw`. For the opt-in device test, run the T2T1 2.13.1 emulator with an isolated profile, `TREZOR_UDP_PORT=24524`, and its debug port on 24525. Initialize it with the public test mnemonic consisting of `all` repeated twelve times, no PIN or passphrase. Never use that fixture for funds or expose the ports to the network. Run `cargo test --locked -p dw-hw -- --include-ignored`.

Before release, check physical USB on Linux, Windows and macOS with testnet funds:

- Pair a PIN-protected device, use a hidden wallet, restart DashPay and verify a fresh address. Try a different passphrase and a second device. Neither may sign for the original account.
- Test missing permissions, a busy interface, two devices, refusal, unplug, lock and timeout. Check that there is no signed result or broadcast and that a fresh request succeeds afterwards.
- Spend multiple inputs with change, compare the device details, broadcast explicitly and confirm the transaction in Dash Core. Verify a device signature with Dash Core `verifymessage`.
