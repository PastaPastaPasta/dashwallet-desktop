// The app PIN's names for the screens, from the native lane's contract (app/deviceUnlock.ts,
// docs/design/MOBILE-UNLOCK.md "App PIN (contract)").

import type { DeviceUnlockStatus } from "../api/generated/types";

export { isPinCredential, isWellFormedPin, PIN_LENGTH, pinCredential } from "./deviceUnlock";

/** The open (or locked) wallet is protected by an app PIN. */
export const isPinWallet = (status: DeviceUnlockStatus | null | undefined): boolean => status?.pin === true;
