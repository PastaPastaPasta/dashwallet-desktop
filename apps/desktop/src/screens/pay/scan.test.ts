// Pay ▸ Scan with Camera: the camera's codes take the image path (link router, address check) and
// only fill the form; nothing is sent.

import { describe, expect, it, vi } from "vitest";
import type { LinkRoute } from "../../api/generated/types";
import { PayScanModel, type PayScanApi } from "./scan";

const ADDRESS = "yQ5k111111111111111111111111111111";

function setup() {
  const api: PayScanApi = {
    scanQrFile: vi.fn(async () => null),
    scanQrImage: vi.fn(async () => []),
    scanQrScreen: vi.fn(async () => null),
    cancelScreenScan: vi.fn(async () => null),
    routeLink: vi.fn(async (_n: string, text: string): Promise<LinkRoute> =>
      text.startsWith("dash:")
        ? { kind: "pay", uri: { address: ADDRESS, amount: 150000000, label: "Coffee", message: null }, username: null }
        : { kind: "rejected", reason: { kind: "notALink" } },
    ),
    classifyAddress: vi.fn(async (_n: string, text: string) => (text === ADDRESS ? { kind: "core" as const, scriptHash: false } : { kind: "invalid" as const, problem: { kind: "notBech32mOrBase58" as const } })),
  };
  const onScanned = vi.fn();
  return { api, onScanned, model: new PayScanModel(api, "testnet", onScanned) };
}

describe("Pay ▸ Scan with Camera", () => {
  it("fills the form from a payment link through the link router, as a pasted link", async () => {
    const { api, model, onScanned } = setup();
    await model.codes([`dash:${ADDRESS}?amount=1.5&label=Coffee`]);
    expect(api.routeLink).toHaveBeenCalledWith("testnet", `dash:${ADDRESS}?amount=1.5&label=Coffee`);
    expect(onScanned).toHaveBeenCalledWith({ address: ADDRESS, amount: 150000000, label: "Coffee", message: null });
    expect(model.state).toEqual({ kind: "idle" });
    expect(api.scanQrImage).not.toHaveBeenCalled();
  });

  it("checks a bare code as a typed address, and refuses a code that pays nothing", async () => {
    const { api, model, onScanned } = setup();
    await model.codes([ADDRESS]);
    expect(api.classifyAddress).toHaveBeenCalledWith("testnet", ADDRESS);
    expect(onScanned).toHaveBeenCalledWith({ address: ADDRESS, amount: null, label: null, message: null });
    onScanned.mockClear();
    await model.codes(["not an address"]);
    expect(onScanned).not.toHaveBeenCalled();
    expect(model.state).toEqual({ kind: "failed", text: "There is no Dash address or payment link in this QR code." });
  });
});
