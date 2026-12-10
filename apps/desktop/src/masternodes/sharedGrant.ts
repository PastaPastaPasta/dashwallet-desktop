import { lockGeneration, walletGateClosed } from "../api/lockGate";

/** Runs a shared-masternode engine call under a freshly issued `masternodeOp` grant, revoking the
 * grant if the sheet closes, the vault locks, or the call fails before returning. */
export async function runWithSharedGrant<T>(opts: {
  mounted: { current: boolean };
  authorize: () => Promise<{ id: string } | null>;
  call: (grantId: string) => Promise<T>;
  revoke: (grantId: string) => Promise<unknown>;
}): Promise<{ kind: "skipped" } | { kind: "done"; value: T }> {
  const gen = lockGeneration();
  const departed = () => !opts.mounted.current || walletGateClosed() || lockGeneration() !== gen;
  let grantId: string | null = null;
  try {
    const grant = await opts.authorize();
    if (!grant) return { kind: "skipped" };
    grantId = grant.id;
    if (departed()) {
      void opts.revoke(grantId).catch(() => null);
      return { kind: "skipped" };
    }
    const value = await opts.call(grantId);
    grantId = null;
    return { kind: "done", value };
  } catch (e) {
    if (grantId) void opts.revoke(grantId).catch(() => null);
    throw e;
  }
}
