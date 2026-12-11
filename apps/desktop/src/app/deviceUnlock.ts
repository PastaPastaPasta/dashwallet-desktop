// Device-protected wallets on phones (docs/design/MOBILE-UNLOCK.md). Such a wallet is an encrypted
// vault whose passphrase is a secret only the device's biometrics or screen lock release, so every
// flow that asks for the vault passphrase asks for the device lock instead, and is exactly as
// strict. Flows keep passing a passphrase string: on a device-protected wallet it is
// `DEVICE_CREDENTIAL`, which the API layer (`api/tauri.ts`) turns into the engine's device
// commands. The marker is never sent to the engine as a passphrase, and it carries no secret: the
// engine shows the system prompt and reads the secret itself.

import type { CredentialSpec, DevicePrompt } from "../api/generated/types";
import { t } from "../i18n";

/** Stands for "the device lock" where a flow passes the vault passphrase. */
export const DEVICE_CREDENTIAL = "\u0000dw:device-lock";

export const isDeviceCredential = (passphrase: string | null | undefined): boolean => passphrase === DEVICE_CREDENTIAL;

export type DevicePromptKind = "unlock" | "confirm" | "create" | "addPassphrase";

/** The system prompt's text for `kind`, in the language in use. */
export function devicePrompt(kind: DevicePromptKind): DevicePrompt {
  const text = {
    unlock: [t("lock.device.system.unlockTitle"), t("lock.device.system.unlockText")],
    confirm: [t("lock.device.system.confirmTitle"), t("lock.device.system.confirmText")],
    create: [t("lock.device.system.createTitle"), t("lock.device.system.createText")],
    addPassphrase: [t("lock.device.system.confirmTitle"), t("lock.device.system.addPassphraseText")],
  }[kind];
  return { title: text[0], subtitle: text[1], cancel: t("common.cancel") };
}

/** A credential as the engine takes it: the device marker becomes the device credential. */
export function engineCredential(credential: CredentialSpec): CredentialSpec {
  return credential.kind === "passphrase" && isDeviceCredential(credential.passphrase) ? { kind: "device", prompt: devicePrompt("confirm") } : credential;
}
