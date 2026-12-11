// OS notifications for DashPay news (dashpay/alerts.ts): what the progress screen's button offers,
// and what a registration's end and an incoming contact request post.

import { describe, expect, it } from "vitest";
import type { DashPayEventInfo, DashPayStatus } from "../api/generated/types";
import { progressOffer, publicName, registrationAlert, requestAlert } from "./alerts";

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
const phone = { mobile: true, capabilities: caps(true) };

const event = (kind: DashPayEventInfo["kind"], contact: string | null, id = 1): DashPayEventInfo => ({ id, kind, contact, reference: null, at: 1, readAt: null });
const ready: DashPayStatus = { kind: "ready", main: "id" };

describe("the progress screen's button", () => {
  it("goes Home on a computer, and asks to notify on a phone that can, for a new identity", () => {
    expect(progressOffer(true, { mobile: false, capabilities: caps(true) }, null)).toBe("home");
    expect(progressOffer(true, phone, null)).toBe("notify");
    expect(progressOffer(true, phone, "granted")).toBe("notify");
  });

  it("says OK where no notification could follow: none on the phone, refused, or a name added to an identity", () => {
    expect(progressOffer(true, { mobile: true, capabilities: caps(false) }, null)).toBe("ok");
    expect(progressOffer(true, phone, "denied")).toBe("ok");
    expect(progressOffer(false, phone, "granted")).toBe("ok");
  });
});

describe("a registration's alert", () => {
  it("posts the name once the identity holds it, or the network's vote on it", () => {
    expect(registrationAlert("satoshi42", ready, ["satoshi42"])).toEqual({
      title: "Your username is ready",
      body: "@satoshi42 is yours. Friends can now find you and pay you by name.",
    });
    expect(registrationAlert("satoshi", { kind: "contestPending", identity: "id", label: "satoshi", endsAt: null, votePollMs: null }, undefined)).toEqual({
      title: "Your username request is in",
      body: "The network is now voting on @satoshi.",
    });
  });

  it("says the name was not created when the identity is ready without it, or none came", () => {
    const failed = { title: "Your username wasn't created", body: "@satoshi42 couldn't be registered. Open DashPay to see why and try again." };
    expect(registrationAlert("satoshi42", ready, [])).toEqual(failed);
    expect(registrationAlert("satoshi42", { kind: "noIdentity", reason: null }, undefined)).toEqual(failed);
  });

  it("waits while the registration runs, the start-up is incomplete, or the identity's names are not read", () => {
    expect(registrationAlert("a", { kind: "registering", draft: "d" }, undefined)).toBeUndefined();
    expect(registrationAlert("a", { kind: "startupIncomplete", startup: {} as never }, undefined)).toBeUndefined();
    expect(registrationAlert("a", ready, undefined)).toBeUndefined();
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

  it("names people publicly, never by the user's private alias", () => {
    expect(publicName({ displayName: "Grace Hopper", username: "grace" })).toBe("Grace Hopper");
    expect(publicName({ displayName: " ", username: "heidi" })).toBe("@heidi");
    expect(publicName({ displayName: null, username: null })).toBeNull();
  });
});
