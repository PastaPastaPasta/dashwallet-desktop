// dw-fixture-module: never in a production build (vite.config.ts, noFixtureModules).
// The fixture's phone (`?device=ios|android`; docs/design/MOBILE-UNLOCK.md): its screen lock, the
// kind of wallet the vault is, and the system prompt the real shell shows before it reads the
// device secret. A phone's default wallet is an app PIN with Face ID (or a fingerprint) on top, as
// the real app makes it (briefs/pin-unlock.md); the PIN is `FIXTURE_PIN`.
//
//   phoneLock=biometric|passcode|none   the phone's own lock (default: Face ID on iOS, a
//                                       fingerprint on Android, over a passcode)
//   unlock=pin|pin-nobio|device|passphrase|biometric
//                                       the wallet: a PIN with biometric unlock (default), a PIN
//                                       alone, protected by the phone's lock (wallets made before
//                                       the PIN), a passphrase, or a passphrase with biometric
//                                       unlock on (`biometrics=1` is kept as the last one)
//   pinFailed=<n>                       wrong PINs so far: from 3 each attempt waits, at 10 the PIN and
//                                       biometric items are gone and only the recovery phrase opens
//                                       the wallet (the PIN's own counter, as the native lane keeps);
//                                       with `backup=pending` it stops at 9, the longest wait
//   pinInvalidated=1                    the phone invalidated the PIN's store key for good: the PIN
//                                       answers `app.pin_invalidated`; the biometric item still opens
//   prompt=ok|cancel|fail|lockedOut|timeout|hold   how the system prompts end (repeat the key
//                                       for a sequence; the last one stays); `hold` waits for
//                                       `answerPrompt`. `promptMs=<ms>` is how long a prompt shows.

import type { AppError, DevicePrompt, DeviceUnlockStatus } from "../api/generated/types";
import { pinCredential } from "../app/pin";
import type { World } from "./scenarios";
import { DEFAULT_UI_SETTINGS } from "./settings";
import { defaultAutoLockSecs } from "../settings/autoLock";

export type PhoneLock = "biometric" | "passcode" | "none";
export type PhoneWallet = "pin" | "pin-nobio" | "device" | "passphrase" | "biometric";
export type PromptAnswer = "ok" | "cancel" | "fail" | "lockedOut" | "timeout" | "hold";
export const PHONE_LOCKS: readonly PhoneLock[] = ["biometric", "passcode", "none"];
export const PHONE_WALLETS: readonly PhoneWallet[] = ["pin", "pin-nobio", "device", "passphrase", "biometric"];
export const PROMPT_ANSWERS: readonly PromptAnswer[] = ["ok", "cancel", "fail", "lockedOut", "timeout", "hold"];

export interface PhoneOptions {
  os: "ios" | "android";
  lock: PhoneLock;
  wallet: PhoneWallet;
  answers: PromptAnswer[];
  promptMs?: number;
  /** Wrong PINs so far (`pinFailed`). */
  pinFailed?: number;
  /** The phone invalidated the PIN's store key for good (`pinInvalidated=1`). */
  pinInvalidated?: boolean;
}

export interface PhoneWorld {
  os: "ios" | "android";
  lock: PhoneLock;
  /** The vault's passphrase is the phone's secret: every credential is the system prompt. */
  protected: boolean;
  /** The vault opens with the app PIN (its passphrase is the PIN's credential marker). */
  pin: boolean;
  /** Wrong PINs since the last right one; the PIN's own counter, apart from the vault's. */
  pinFailed: number;
  /** No PIN attempt is taken before this (ms since the epoch). */
  pinWaitUntil: number | null;
  /** The last attempt failed: the PIN and biometric items are gone (`app.pin_destroyed`). */
  pinDestroyed: boolean;
  /** The phone invalidated the PIN's store key (`app.pin_invalidated`); the biometric item is kept. */
  pinInvalidated?: boolean;
  /** The phone lost the secret (its screen lock was removed). */
  keyLost: boolean;
  /** How the next prompts end; the last one stays. */
  answers: PromptAnswer[];
  /** System prompts shown so far, for e2e. */
  prompts: number;
  promptMs: number;
}

/** The device secret a protected vault is encrypted with; no typed passphrase matches it. */
export const DEVICE_SECRET = "fixture: the phone's device secret";
/** The fixture PIN wallet's PIN. */
export const FIXTURE_PIN = "123456";
const PROMPT_MS = 450;

/** Turns a fresh world into the phone's: its lock, and the scenario's vault as `options.wallet`. */
export function applyPhone(world: World, options: PhoneOptions) {
  const secure = options.lock !== "none";
  const wallet = options.wallet === "device" && !secure ? "passphrase" : options.wallet;
  const encrypted = world.lock.encrypted && world.lock.state !== "noVault";
  const pin = encrypted && (wallet === "pin" || wallet === "pin-nobio");
  world.phone = {
    os: options.os,
    lock: options.lock,
    protected: encrypted && wallet === "device",
    pin,
    pinFailed: 0,
    pinWaitUntil: null,
    pinDestroyed: false,
    pinInvalidated: pin && options.pinInvalidated === true,
    keyLost: false,
    answers: options.answers.length > 0 ? options.answers : ["ok"],
    prompts: 0,
    promptMs: options.promptMs ?? PROMPT_MS,
  };
  if (world.phone.protected) world.passphrase = DEVICE_SECRET;
  if (pin) world.passphrase = pinCredential(FIXTURE_PIN);
  if (pin && options.pinFailed) countPinFailures(world, options.pinFailed);
  // A phone's settings file starts with its own Auto-Lock default (settings/autoLock.ts).
  if (world.settings.ui.autoLockSecs === DEFAULT_UI_SETTINGS.autoLockSecs) world.settings.ui = { ...world.settings.ui, autoLockSecs: defaultAutoLockSecs(true) };
  // Slot B is the phone's biometric unlock: on only for the wallet that asks for it.
  world.lock = { ...world.lock, quickUnlockEnrolled: encrypted && (wallet === "biometric" || wallet === "pin") && options.lock === "biometric" && !world.phone.pinDestroyed };
}

/** `device_unlock_status`: on the desktop, no device-protected wallets. */
export function deviceUnlockStatus(world: World): DeviceUnlockStatus {
  const phone = world.phone;
  const biometricUnlock = world.lock.encrypted && world.lock.quickUnlockEnrolled;
  if (!phone) return { available: false, reason: "notSupported", biometrics: false, protected: false, keyLost: false, biometricUnlock, pin: false, pinWaitSecs: null, pinAttemptsLeft: null };
  const secure = phone.lock !== "none";
  const pin = phone.pin && world.lock.encrypted;
  // `protected` stays true for a PIN wallet (docs/design/MOBILE-UNLOCK.md "App PIN (contract)"); the
  // fixture reads a destroyed PIN as `keyLost`, as nothing else in the status says so.
  return {
    available: secure,
    reason: secure ? null : "noSecureLockScreen",
    biometrics: phone.lock === "biometric",
    protected: (phone.protected || pin) && world.lock.encrypted,
    keyLost: (phone.protected && phone.keyLost) || (pin && (phone.pinDestroyed || (phone.pinInvalidated === true && !biometricUnlock))),
    biometricUnlock,
    pin,
    pinWaitSecs: pin ? pinWait(world) : null,
    pinAttemptsLeft: pin && !phone.pinDestroyed && pinLastDestroys(world) && PIN_ATTEMPTS - phone.pinFailed <= PIN_WARN_LEFT ? PIN_ATTEMPTS - phone.pinFailed : null,
  };
}


const fail = (code: AppError["code"], message: string): AppError => ({ code, message, data: null });

/** dw-app `pin_unlock`: the tenth counted failure destroys the PIN. */
const PIN_ATTEMPTS = 10;
/** dw-app `device_unlock::PIN_WARN_LEFT`: from this many attempts left, the count is told. */
const PIN_WARN_LEFT = 3;

/** dw-app's facts in force (`phrase_backups`): a wallet with no record is pending once the earlier
 * list was taken (`adopt_phrase_backups`). */
export function phraseBackupFacts(world: World): Record<string, "verified" | "pending"> {
  const facts = { ...world.phraseBackups };
  if (world.phraseBackupsMigrated) for (const id of world.lock.walletsWithSecrets) facts[id] ??= "pending";
  return facts;
}

/** dw-app's cap (src/phrase_backup.rs): the last attempt destroys the PIN only while every wallet's
 * phrase is backed up. Before the one-time migration a wallet with no record reads as backed up
 * here, as the migration records it at start; dw-app itself waits until it is recorded. */
export function pinLastDestroys(world: World): boolean {
  const ids = world.lock.walletsWithSecrets;
  const facts = phraseBackupFacts(world);
  return ids.length > 0 && ids.every((id) => (facts[id] ?? "verified") === "verified");
}

/** Seconds before the next PIN attempt; `null` for none. */
export function pinWait(world: World): number | null {
  const until = world.phone?.pinWaitUntil ?? null;
  const left = until === null ? 0 : Math.ceil((until - Date.now()) / 1000);
  return left > 0 ? left : null;
}

/** `failures` wrong PINs: from the third, each next attempt waits as the vault's throttle does;
 * at the last, the PIN and biometric items are gone. */
function countPinFailures(world: World, failures: number) {
  const phone = world.phone!;
  phone.pinFailed = Math.min(failures, pinLastDestroys(world) ? PIN_ATTEMPTS : PIN_ATTEMPTS - 1);
  phone.pinDestroyed = phone.pinFailed >= PIN_ATTEMPTS;
  phone.pinWaitUntil = !phone.pinDestroyed && phone.pinFailed >= 3 ? Date.now() + 60 * 6 ** (phone.pinFailed - 3) * 1000 : null;
}

/** One PIN attempt against a PIN wallet, counted before it is judged (the native lane's rule):
 * the contract's `app.pin_wait`, `app.pin_wrong` and `app.pin_destroyed`. */
export function checkPin(world: World, pin: string) {
  const phone = world.phone;
  if (!phone?.pin) throw fail("app.pin_not_protected", "fixture: this wallet has no PIN");
  if (phone.pinDestroyed) throw fail("app.pin_destroyed", "fixture: the PIN is gone");
  if (phone.pinInvalidated) throw fail("app.pin_invalidated", "fixture: the PIN's store key was invalidated");
  const wait = pinWait(world);
  if (wait !== null) throw { code: "app.pin_wait", message: "fixture: wait", data: { kind: "retryAfter", secs: wait } } satisfies AppError;
  if (pinCredential(pin) === world.passphrase) {
    phone.pinFailed = 0;
    phone.pinWaitUntil = null;
    return;
  }
  countPinFailures(world, phone.pinFailed + 1);
  if (phone.pinDestroyed) {
    world.lock = { ...world.lock, quickUnlockEnrolled: false };
    throw fail("app.pin_destroyed", "fixture: the PIN is gone");
  }
  const left = PIN_ATTEMPTS - phone.pinFailed;
  const told = pinLastDestroys(world) && left <= PIN_WARN_LEFT;
  throw { code: "app.pin_wrong", message: "fixture: wrong PIN", data: { kind: "pinWrong", attemptsLeft: told ? left : null } } satisfies AppError;
}

const ANSWER_ERRORS: Record<Exclude<PromptAnswer, "ok" | "hold">, AppError> = {
  cancel: fail("app.device_unlock_cancelled", "fixture: the prompt was cancelled"),
  fail: fail("app.device_unlock_failed", "fixture: the secure store failed"),
  lockedOut: fail("app.device_unlock_locked_out", "fixture: too many attempts"),
  timeout: fail("app.device_unlock_timeout", "fixture: the prompt timed out"),
};

/** The commands that show the system prompt, with its text; `null` for none (the handler then
 * answers, refusing a device credential the vault does not take). Biometric-only prompts are a
 * passphrase wallet's biometric unlock. */
export function promptFor(world: World, cmd: string, payload: Record<string, unknown>): { prompt: DevicePrompt; biometricOnly: boolean } | null {
  const phone = world.phone;
  if (!phone || phone.lock === "none") return null;
  const prompt = payload.prompt as DevicePrompt | undefined;
  const credential = payload.credential as { kind?: string; prompt?: DevicePrompt } | undefined;
  const isProtected = phone.protected && !phone.keyLost;
  switch (cmd) {
    case "create_vault_with_device":
    case "recover_with_device":
      return prompt ? { prompt, biometricOnly: false } : null;
    case "unlock_with_device":
    case "add_passphrase":
      return prompt && isProtected ? { prompt, biometricOnly: false } : null;
    case "unlock_with_biometrics":
      return prompt && world.lock.quickUnlockEnrolled && phone.lock === "biometric" ? { prompt, biometricOnly: true } : null;
    case "enroll_biometric_unlock":
      return prompt && phone.lock === "biometric" ? { prompt, biometricOnly: true } : null;
  }
  // A PIN wallet's biometric item (`CredentialSpec::Biometric`).
  if (credential?.kind === "biometric" && credential.prompt && phone.pin && world.lock.quickUnlockEnrolled && phone.lock === "biometric") return { prompt: credential.prompt, biometricOnly: true };
  return credential?.kind === "device" && credential.prompt && isProtected ? { prompt: credential.prompt, biometricOnly: false } : null;
}

/** Held prompts (`prompt=hold`), oldest first. */
const held: ((answer: PromptAnswer) => void)[] = [];

/** Answers the oldest held prompt. */
export function answerPrompt(answer: Exclude<PromptAnswer, "hold">) {
  held.shift()?.(answer);
}

/** Shows the system prompt for a moment and ends it as the next answer says: resolves on success,
 * throws the engine's device error otherwise. */
export async function systemPrompt(phone: PhoneWorld, prompt: DevicePrompt, biometricOnly: boolean): Promise<void> {
  phone.prompts++;
  const planned = phone.answers.length > 1 ? phone.answers.shift()! : phone.answers[0] ?? "ok";
  const sheet = showPrompt(phone, prompt, biometricOnly);
  let answer: PromptAnswer = planned;
  try {
    if (planned === "hold") answer = await new Promise<PromptAnswer>((r) => held.push(r));
    else await new Promise((r) => setTimeout(r, phone.promptMs));
  } finally {
    sheet?.remove();
  }
  if (answer !== "ok" && answer !== "hold") throw ANSWER_ERRORS[answer];
}

const FACE_ID =
  '<svg viewBox="0 0 48 48" width="64" height="64" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 16V10a4 4 0 0 1 4-4h6M32 6h6a4 4 0 0 1 4 4v6M42 32v6a4 4 0 0 1-4 4h-6M16 42h-6a4 4 0 0 1-4-4v-6"/><path d="M17 18v3M31 18v3M24 18v8h-2M18 32c3 2.5 9 2.5 12 0"/></svg>';
const FINGERPRINT =
  '<svg viewBox="0 0 48 48" width="56" height="56" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 14a16 16 0 0 1 24 0M9 24a15 15 0 0 1 30 0v3M15 38a24 24 0 0 0 2-9v-5a7 7 0 0 1 14 0v4M24 24v5a20 20 0 0 1-4 12M31 33a30 30 0 0 1-2 8M39 32a26 26 0 0 1-1 5"/></svg>';

/** The OS's own prompt, drawn over the page as the phone draws it: iOS's Face ID badge, Android's
 * BiometricPrompt sheet. Test id `fixture-system-prompt`. */
function showPrompt(phone: PhoneWorld, prompt: DevicePrompt, biometricOnly: boolean): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const el = document.createElement("div");
  el.dataset.testid = "fixture-system-prompt";
  el.setAttribute("role", "alertdialog");
  el.setAttribute("aria-label", prompt.title);
  const font = "-apple-system, system-ui, Roboto, sans-serif";
  const passcode = phone.lock === "passcode" && !biometricOnly;
  if (phone.os === "ios") {
    el.style.cssText = `position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;font-family:${font}`;
    el.innerHTML = passcode
      ? `<div style="width:270px;border-radius:14px;background:color-mix(in srgb, whitesmoke 96%, transparent);color:black;text-align:center;padding:20px 16px;box-shadow:0 10px 40px color-mix(in srgb, black 30%, transparent)"><div style="font-weight:600;font-size:17px">Enter iPhone Passcode</div><div style="font-size:13px;margin-top:4px">for “DashPay”</div><div style="font-size:24px;letter-spacing:10px;margin-top:16px">○○○○○○</div></div>`
      : `<div style="width:156px;height:156px;border-radius:24px;background:color-mix(in srgb, black 80%, transparent);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);color:white;display:grid;place-items:center;align-content:center;gap:14px">${FACE_ID}<div style="font-size:15px;font-weight:500">${["Face", "ID"].join(" ")}</div></div>`;
  } else {
    el.style.cssText = `position:fixed;inset:0;z-index:2147483647;background:color-mix(in srgb, black 42%, transparent);display:flex;align-items:flex-end;font-family:${font}`;
    const body = passcode
      ? `<div style="margin:20px auto 8px;width:200px;border-bottom:2px solid royalblue;height:32px"></div><div style="font-size:13px;color:dimgray">Enter your PIN</div>`
      : `<div style="color:royalblue;margin:20px 0 8px">${FINGERPRINT}</div><div style="font-size:13px;color:dimgray">Touch the fingerprint sensor</div>`;
    el.innerHTML = `<div style="width:100%;background:white;color:black;border-radius:28px 28px 0 0;padding:24px 24px 20px;text-align:center"><div style="font-size:22px">${escape(prompt.title)}</div>${prompt.subtitle ? `<div style="font-size:14px;color:dimgray;margin-top:8px">${escape(prompt.subtitle)}</div>` : ""}${body}<div style="text-align:right;color:royalblue;font-weight:500;font-size:14px;margin-top:18px">${escape(prompt.cancel)}</div></div>`;
  }
  document.body.appendChild(el);
  return el;
}

function escape(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
