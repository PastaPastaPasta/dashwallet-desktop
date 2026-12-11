// The device-unlock facts for screens (app/deviceUnlock.ts, docs/design/MOBILE-UNLOCK.md).

import { useQuery } from "@tanstack/react-query";
import type { DeviceUnlockStatus } from "../api/generated/types";
import { useBackend, useLockStatus } from "../api/queries";
import { device } from "./device";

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

/** Whether the open wallet is device-protected, and whether a phone has yet to hear it: until then
 * a passphrase field could be the wrong thing to show. */
export function useDeviceProtection(enabled = true): { isProtected: boolean; pending: boolean } {
  const query = useDeviceUnlockQuery(enabled);
  return { isProtected: query.data?.protected === true, pending: enabled && device.info.mobile && query.isPending };
}

/** The open wallet is device-protected: passphrase prompts become the device prompt. */
export function useDeviceProtected(enabled = true): boolean {
  return useDeviceUnlock(enabled)?.protected === true;
}
