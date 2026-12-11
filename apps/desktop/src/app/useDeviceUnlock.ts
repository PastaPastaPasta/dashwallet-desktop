// The device-unlock facts for screens (app/deviceUnlock.ts, docs/design/MOBILE-UNLOCK.md).

import { useQuery } from "@tanstack/react-query";
import type { DeviceUnlockStatus } from "../api/generated/types";
import { useBackend, useLockStatus } from "../api/queries";

/** The device-unlock status query. Read again whenever the vault's state changes; nothing is read
 * while `enabled` is false (a held sheet). */
export function useDeviceUnlockQuery(enabled = true) {
  const backend = useBackend();
  const lock = useLockStatus(enabled).data;
  return useQuery({
    enabled,
    queryKey: ["deviceUnlock", lock?.state ?? null, lock?.encrypted ?? null, lock?.walletsWithSecrets?.length ?? 0],
    queryFn: async (): Promise<DeviceUnlockStatus | null> => (backend.deviceUnlockStatus ? await backend.deviceUnlockStatus() : null),
    staleTime: 0,
  });
}

/** What the phone offers and whether the open wallet is device-protected; `null` on the desktop
 * and before the engine answers. */
export function useDeviceUnlock(enabled = true): DeviceUnlockStatus | null {
  return useDeviceUnlockQuery(enabled).data ?? null;
}

/** The open wallet is device-protected: passphrase prompts become the device prompt. */
export function useDeviceProtected(enabled = true): boolean {
  return useDeviceUnlock(enabled)?.protected === true;
}
