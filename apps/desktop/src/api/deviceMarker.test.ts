import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { BIOMETRIC_CREDENTIAL, DEVICE_CREDENTIAL } from "../app/deviceUnlock";
import { IpcBackend } from "./tauri";

// The device and biometric markers stand for the phone's prompt (docs/design/MOBILE-UNLOCK.md):
// each maps to its own command, and no command ever receives one as a typed passphrase.
describe("device credential markers", () => {
  let calls: { cmd: string; args: unknown }[];
  beforeEach(() => {
    vi.stubGlobal("window", globalThis);
    calls = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      return cmd.startsWith("authorize") ? { id: "g", purpose: { kind: "revealSecret" }, walletId: null, expiresAt: 0, singleUse: true } : null;
    });
  });
  afterEach(() => {
    clearMocks();
    vi.unstubAllGlobals();
  });

  const markerSent = () => JSON.stringify(calls).includes("dw:device-lock") || JSON.stringify(calls).includes("dw:biometric");

  it("routes each marker to the prompt's command", async () => {
    const b = new IpcBackend("tauri");
    await b.unlock(DEVICE_CREDENTIAL);
    await b.unlockMixingOnly(DEVICE_CREDENTIAL);
    await b.unlock(BIOMETRIC_CREDENTIAL);
    await b.createVault(DEVICE_CREDENTIAL);
    await b.changePassphrase(DEVICE_CREDENTIAL, "typed");
    await b.recoverWithMnemonic("aa", "phrase", "", DEVICE_CREDENTIAL);
    expect(calls.map((c) => c.cmd)).toEqual([
      "unlock_with_device",
      "unlock_with_device",
      "unlock_with_biometrics",
      "create_vault_with_device",
      "add_passphrase",
      "recover_with_device",
    ]);
    expect(markerSent()).toBe(false);
  });

  it("sends a device credential, not the marker, to every grant", async () => {
    const b = new IpcBackend("tauri");
    const credential = { kind: "passphrase" as const, passphrase: DEVICE_CREDENTIAL };
    await b.authorize({ kind: "revealSecret" }, "aa", credential);
    await b.authorizeSet([{ kind: "revealSecret" }], "aa", credential).catch(() => undefined);
    await b.destroyVault(credential);
    expect(calls.map((c) => (c.args as { credential?: { kind: string } }).credential?.kind)).toEqual(["device", "device", "device"]);
    expect(markerSent()).toBe(false);
  });

  it("passes a typed passphrase through unchanged", async () => {
    const b = new IpcBackend("tauri");
    await b.unlock("typed");
    expect(calls).toEqual([{ cmd: "unlock", args: { passphrase: "typed" } }]);
  });
});
