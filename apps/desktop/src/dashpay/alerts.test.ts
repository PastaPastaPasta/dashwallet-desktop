// OS notifications for DashPay news (dashpay/alerts.ts): what the progress screen's button offers,
// and what a registration's end and an incoming contact request post.

import { describe, expect, it } from "vitest";
import type { DashPayEventInfo } from "../api/generated/types";
import { progressOffer, registrationAlert, requestAlert } from "./alerts";

const caps = (notifications: boolean) => ({
  haptics: false,
  share: false,
  nativeScan: false,
  biometrics: false,
  systemBack: true,
  screenCapture: false,
  pasteText: false,
  fileManager: false,
  launchAtLogin: false,
  selfUpdate: false,
  screenProtection: false,
  notifications,
  maps: false,
});

const event = (kind: DashPayEventInfo["kind"], contact: string | null, id = 1): DashPayEventInfo => ({ id, kind, contact, reference: null, at: 1, readAt: null });

describe("the progress screen's button", () => {
  it("goes Home on a computer, asks to notify on a phone that can, and says OK on one that cannot", () => {
    expect(progressOffer({ mobile: false, capabilities: caps(true) })).toBe("home");
    expect(progressOffer({ mobile: true, capabilities: caps(true) })).toBe("notify");
    expect(progressOffer({ mobile: true, capabilities: caps(false) })).toBe("ok");
  });
});

describe("a registration's alert", () => {
  it("posts once an armed registration ends in its name or in the network's vote on it", () => {
    expect(registrationAlert("satoshi42", "registering", { kind: "ready", main: "id" })).toEqual({
      title: "Your username is ready",
      body: "@satoshi42 is yours. Friends can now find you and pay you by name.",
    });
    expect(registrationAlert("satoshi", "registering", { kind: "contestPending", identity: "id", label: "satoshi", endsAt: null, votePollMs: null })).toEqual({
      title: "Your username request is in",
      body: "The network is now voting on @satoshi.",
    });
  });

  it("posts nothing unarmed, without a registration before, or while it still runs or failed", () => {
    expect(registrationAlert(undefined, "registering", { kind: "ready", main: "id" })).toBeNull();
    expect(registrationAlert("a", undefined, { kind: "ready", main: "id" })).toBeNull();
    expect(registrationAlert("a", "ready", { kind: "ready", main: "id" })).toBeNull();
    expect(registrationAlert("a", "registering", { kind: "registering", draft: "d" })).toBeNull();
    expect(registrationAlert("a", "registering", { kind: "noIdentity", reason: null })).toBeNull();
  });
});

describe("a contact request's alert", () => {
  const names = (id: string) => (id === "heidi-id" ? "heidi" : null);

  it("names the one person who asked, or says someone when the name is not known yet", () => {
    expect(requestAlert({ events: [event("requestReceived", "heidi-id")] }, names)).toEqual({ title: "New contact request", body: "heidi wants to add you as a contact." });
    expect(requestAlert({ events: [event("requestReceived", "other")] }, names)?.body).toBe("Someone wants to add you as a contact.");
  });

  it("counts several people once each, and ignores every other event", () => {
    const events = [event("requestReceived", "a", 1), event("requestReceived", "b", 2), event("requestReceived", "a", 3), event("paymentReceived", "c", 4)];
    expect(requestAlert({ events }, names)).toEqual({ title: "New contact requests", body: "2 people want to add you as a contact." });
    expect(requestAlert({ events: [event("paymentReceived", "c"), event("requestAccepted", "d")] }, names)).toBeNull();
  });
});
