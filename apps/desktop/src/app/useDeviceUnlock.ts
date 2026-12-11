// The device-unlock facts for screens (app/deviceUnlock.ts, docs/design/MOBILE-UNLOCK.md).

import { useQuery } from "@tanstack/react-query";
import type { DeviceUnlockStatus } from "../api/generated/types";
import { useBackend, useLockStatus } from "../api/queries";

/** The device-unlock status query. Read again whenever the vault's state changes. */
export function useDeviceUnlockQuery() {
  const backend = useBackend();
  const lock = useLockStatus().data;
  return useQuery({
    queryKey: ["deviceUnlock", lock?.state ?? null, lock?.encrypted ?? null, lock?.walletsWithSecrets.length ?? 0],
    queryFn: async (): Promise<DeviceUnlockStatus | null> => (backend.deviceUnlockStatus ? await backend.deviceUnlockStatus() : null),
    staleTime: 0,
  });
}

/** What the phone offers and whether the open wallet is device-protected; `null` on the desktop
 * and before the engine answers. */
export function useDeviceUnlock(): DeviceUnlockStatus | null {
  return useDeviceUnlockQuery().data ?? null;
}

/** The open wallet is device-protected: passphrase prompts become the device prompt. */
export function useDeviceProtected(): boolean {
  return useDeviceUnlock()?.protected === true;
}
