import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkRoute } from "../api/generated/types";
import { routeScanned } from "./scanRoute";
import { applyLink } from "./shellBridge";
import { ui } from "./ui";

vi.mock("./shellBridge", async (load) => ({ ...(await load<typeof import("./shellBridge")>()), applyLink: vi.fn() }));

const ADDRESS = "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf";

function api(route: LinkRoute | null, kind: "core" | "platform" | "invalid" = "invalid") {
  return {
    routeLink: vi.fn(async () => route ?? ({ kind: "rejected", reason: { kind: "notALink" } } as LinkRoute)),
    classifyAddress: vi.fn(async () => ({ kind })) as never,
  };
}

const start = ui.get();
afterEach(() => ui.set(start));

describe("routeScanned", () => {
  it("opens Send filled in from a payment link, its review to follow when it names an amount", async () => {
    const pay: LinkRoute = { kind: "pay", uri: { address: ADDRESS, amount: 10_000_000, label: "Coffee", message: null } as never, username: null };
    expect(await routeScanned(api(pay), "testnet", [`dash:${ADDRESS}?amount=0.1`])).toBeNull();
    expect(ui.get()).toMatchObject({ route: "pay", payReview: true, payPrefill: { address: ADDRESS, amount: 10_000_000, label: "Coffee" } });
  });

  it("opens Send without a review for a link with no amount", async () => {
    const pay: LinkRoute = { kind: "pay", uri: { address: ADDRESS, amount: null, label: null, message: null } as never, username: null };
    await routeScanned(api(pay), "testnet", [`dash:${ADDRESS}`]);
    expect(ui.get()).toMatchObject({ route: "pay", payReview: false, payPrefill: { address: ADDRESS, amount: null } });
  });

  it("opens Send with a bare Dash address", async () => {
    const a = api(null, "core");
    expect(await routeScanned(a, "testnet", [ADDRESS])).toBeNull();
    expect(a.routeLink).not.toHaveBeenCalled();
    expect(ui.get()).toMatchObject({ route: "pay", payPrefill: { address: ADDRESS } });
  });

  it("opens a contact, invitation or app link as the same link opened from outside would", async () => {
    const contact: LinkRoute = { kind: "addContact", identity: "id1", username: "bob" };
    expect(await routeScanned(api(contact), "testnet", ["dashpay://user?du=bob"])).toBeNull();
    expect(applyLink).toHaveBeenCalledWith(contact);
  });

  it("says why when no code can be used, and stays where it was", async () => {
    const why = await routeScanned(api(null), "testnet", ["hello there"]);
    expect(why).toBeTruthy();
    expect(ui.get().route).toBe(start.route);
  });
});
