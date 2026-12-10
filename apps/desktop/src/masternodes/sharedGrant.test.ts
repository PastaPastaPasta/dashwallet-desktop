import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lockStateChanged, resetWalletGate } from "../api/lockGate";
import { runWithSharedGrant } from "./sharedGrant";

beforeEach(() => resetWalletGate(false));
afterEach(() => resetWalletGate(false));

describe("runWithSharedGrant", () => {
  it("revokes the grant when the engine call throws", async () => {
    const revoked: string[] = [];
    const mounted = { current: true };
    await expect(
      runWithSharedGrant({
        mounted,
        authorize: async () => ({ id: "grant-1" }),
        call: async () => {
          throw new Error("send failed");
        },
        revoke: async (id) => void revoked.push(id),
      }),
    ).rejects.toThrow("send failed");
    expect(revoked).toEqual(["grant-1"]);
  });

  it("revokes the grant and skips the call if the sheet unmounts while authorizing", async () => {
    const revoked: string[] = [];
    const call = vi.fn();
    const mounted = { current: true };
    const result = await runWithSharedGrant({
      mounted,
      authorize: async () => {
        mounted.current = false;
        return { id: "grant-2" };
      },
      call,
      revoke: async (id) => void revoked.push(id),
    });
    expect(result).toEqual({ kind: "skipped" });
    expect(call).not.toHaveBeenCalled();
    expect(revoked).toEqual(["grant-2"]);
  });

  it("revokes the grant and skips the call if the lock state changes while authorizing", async () => {
    const revoked: string[] = [];
    const call = vi.fn();
    const mounted = { current: true };
    const result = await runWithSharedGrant({
      mounted,
      authorize: async () => {
        lockStateChanged();
        return { id: "grant-3" };
      },
      call,
      revoke: async (id) => void revoked.push(id),
    });
    expect(result).toEqual({ kind: "skipped" });
    expect(call).not.toHaveBeenCalled();
    expect(revoked).toEqual(["grant-3"]);
  });

  it("does not revoke the grant when the call succeeds", async () => {
    const revoked: string[] = [];
    const mounted = { current: true };
    const result = await runWithSharedGrant({
      mounted,
      authorize: async () => ({ id: "grant-4" }),
      call: async (id) => `ok:${id}`,
      revoke: async (id) => void revoked.push(id),
    });
    expect(result).toEqual({ kind: "done", value: "ok:grant-4" });
    expect(revoked).toEqual([]);
  });
});
