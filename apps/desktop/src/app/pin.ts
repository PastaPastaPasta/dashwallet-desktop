// SEAM (until the native lane's `feat/mobile-pin-contract` lands): the app PIN's names, exactly as
// the contract gives them (briefs/pin-unlock.md). On merge, `PIN_LENGTH`, `pinCredential` and
// `isPinCredential` come from app/deviceUnlock.ts and `isPinWallet` reads `DeviceUnlockStatus.pin`;
// this file then only re-exports them.
//
// Until then a PIN wallet is, to the API layer, a vault whose passphrase is `pinCredential(pin)`:
// api/tauri.ts passes the marker on as a passphrase (the fixture's PIN wallet is exactly that).

import type { DeviceUnlockStatus } from "../api/generated/types";

/** Digits in an app PIN. */
export const PIN_LENGTH = 6;

const PREFIX = "\u0000dw:pin:";

/** Stands for "this PIN" where a flow passes the vault passphrase. */
export function pinCredential(pin: string): string {
  if (pin.length !== PIN_LENGTH || !/^\d+$/.test(pin)) throw new Error("not a PIN");
  return PREFIX + pin;
}

export const isPinCredential = (credential: string | null | undefined): boolean =>
  typeof credential === "string" && credential.startsWith(PREFIX) && credential.length === PREFIX.length + PIN_LENGTH;

/** The open (or locked) wallet is protected by an app PIN. */
export const isPinWallet = (status: DeviceUnlockStatus | null | undefined): boolean => (status as { pin?: boolean } | null | undefined)?.pin === true;
