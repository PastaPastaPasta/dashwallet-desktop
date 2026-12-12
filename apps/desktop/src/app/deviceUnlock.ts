// Device-protected wallets on phones (docs/design/MOBILE-UNLOCK.md). Such a wallet is an encrypted
// vault whose passphrase is a secret only the device's biometrics or screen lock release, so every
// flow that asks for the vault passphrase asks for the device lock instead, and is exactly as
// strict. Flows keep passing a passphrase string: on a device-protected wallet it is
// `DEVICE_CREDENTIAL`, which the API layer (`api/tauri.ts`) turns into the engine's device
// commands. The marker is never sent to the engine as a passphrase, and it carries no secret: the
// engine shows the system prompt and reads the secret itself.
//
// A passphrase wallet can turn on biometric unlock instead (Settings ▸ Security): the vault's slot B
// key, kept behind a strong biometric only. The lock screen passes `BIOMETRIC_CREDENTIAL` for it, and
// the engine unlocks with the key it reads; the passphrase is never stored.
//
// A PIN wallet (the phone default, docs/design/MOBILE-UNLOCK.md "App PIN") takes `pinCredential(pin)`
// wherever a passphrase is passed, and `BIOMETRIC_CREDENTIAL` for its biometric item. The PIN crosses
// to the engine once per attempt and is not kept by the renderer after the call.

import type { CredentialSpec, DevicePrompt } from "../api/generated/types";
import { t } from "../i18n";

/** Stands for "the device lock" where a flow passes the vault passphrase. */
export const DEVICE_CREDENTIAL = "\u0000dw:device-lock";

export const isDeviceCredential = (passphrase: string | null | undefined): boolean => passphrase === DEVICE_CREDENTIAL;

/** Stands for "the biometric unlock" where the lock screen passes the vault passphrase. */
export const BIOMETRIC_CREDENTIAL = "\u0000dw:biometric";

export const isBiometricCredential = (passphrase: string | null | undefined): boolean => passphrase === BIOMETRIC_CREDENTIAL;

/** The app PIN's length: digits only. */
export const PIN_LENGTH = 6;

const PIN_MARKER = "\u0000dw:pin:";

/** Stands for "this app PIN" where a flow passes the vault passphrase. */
export const pinCredential = (pin: string): string => `${PIN_MARKER}${pin}`;

export const isPinCredential = (passphrase: string | null | undefined): passphrase is string => !!passphrase && passphrase.startsWith(PIN_MARKER);

/** The PIN a `pinCredential` carries. */
export const pinOf = (credential: string): string => credential.slice(PIN_MARKER.length);

/** A PIN as the engine takes it: exactly `PIN_LENGTH` digits. */
export const isWellFormedPin = (pin: string): boolean => pin.length === PIN_LENGTH && /^[0-9]+$/.test(pin);

export type DevicePromptKind = "unlock" | "confirm" | "create" | "addPassphrase" | "biometricUnlock" | "biometricEnroll" | "pinUnlock" | "pinConfirm" | "pinEnroll";

/** The system prompt's text for `kind`, in the language in use. */
export function devicePrompt(kind: DevicePromptKind): DevicePrompt {
  const text = {
    unlock: [t("lock.device.system.unlockTitle"), t("lock.device.system.unlockText")],
    confirm: [t("lock.device.system.confirmTitle"), t("lock.device.system.confirmText")],
    create: [t("lock.device.system.createTitle"), t("lock.device.system.createText")],
    addPassphrase: [t("lock.device.system.confirmTitle"), t("lock.device.system.addPassphraseText")],
    biometricUnlock: [t("lock.device.system.unlockTitle"), t("lock.device.system.biometricText")],
    biometricEnroll: [t("lock.device.system.enrollTitle"), t("lock.device.system.enrollText")],
    // A PIN wallet's biometric: its button is the way back to the pad.
    pinUnlock: [t("lock.device.system.unlockTitle"), t("lock.device.system.biometricText")],
    pinConfirm: [t("lock.device.system.confirmTitle"), t("lock.device.system.biometricConfirmText")],
    pinEnroll: [t("lock.device.system.enrollTitle"), t("lock.device.system.pinEnrollText")],
  }[kind];
  // A biometric-only prompt's button is the way back to the passphrase, or to a PIN wallet's pad.
  const cancel = kind === "biometricUnlock" ? t("lock.device.system.usePassphrase") : kind === "pinUnlock" || kind === "pinConfirm" ? t("lock.device.system.usePin") : t("common.cancel");
  return { title: text[0], subtitle: text[1], cancel };
}

/** A credential as the engine takes it: the device marker becomes the device credential, a PIN
 * marker the PIN credential, and the biometric marker a PIN wallet's biometric item. */
export function engineCredential(credential: CredentialSpec): CredentialSpec {
  if (credential.kind !== "passphrase") return credential;
  if (isDeviceCredential(credential.passphrase)) return { kind: "device", prompt: devicePrompt("confirm") };
  if (isPinCredential(credential.passphrase)) return { kind: "pin", pin: pinOf(credential.passphrase) };
  // Only a PIN wallet's grants take the biometric marker (passphrase wallets unlock with it only).
  if (isBiometricCredential(credential.passphrase)) return { kind: "biometric", prompt: devicePrompt("pinConfirm") };
  return credential;
}
