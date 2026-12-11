// OS notifications for DashPay news while the app runs: a username registration the user asked to
// hear about (Join's "Let me know when it's done"), and a contact request that arrives (the
// engine's `dashPayNews`, api/events.ts). Where the device shows no notifications (`device`'s
// capability: a computer, the fixture build) nothing here asks or posts, and the progress
// screen's button says OK instead of promising one.

import { useEffect, useRef } from "react";
import type { Backend } from "../api/backend";
import type { AppEvent } from "../api/generated/commands";
import type { DashPayStatus } from "../api/generated/types";
import { device, type DeviceInfo } from "../app/device";
import { shownName } from "../contacts/model";
import { messageTable, t } from "../i18n";

const COPY = messageTable("dashpay.alerts", ["readyTitle", "votingTitle", "requestTitle", "requestsTitle"]);

/** What the progress screen's button does: a computer goes Home (its Home card shows the
 * progress); a phone that can notify asks once and posts when it is done; one that cannot says OK. */
export type ProgressOffer = "home" | "notify" | "ok";

export function progressOffer(info: Pick<DeviceInfo, "mobile" | "capabilities"> = device.info): ProgressOffer {
  if (!info.mobile) return "home";
  return info.capabilities.notifications ? "notify" : "ok";
}

/** Registrations the user asked to hear about, by wallet: the username each one registers. */
const armed = new Map<string, string>();

/** "Let me know when it's done": asks for notifications, and arms the alert once they are allowed. */
export async function notifyWhenRegistered(walletId: string, label: string): Promise<boolean> {
  if ((await device.notifications(true)) !== "granted") return false;
  armed.set(walletId, label);
  return true;
}

/** Whether `walletId`'s registration alert is armed (tests). */
export const registrationArmed = (walletId: string) => armed.has(walletId);

/** The alert a status change calls for, or `null`: an armed registration that ended in a name
 * (`ready`) or in the network's vote on it (`contestPending`). */
export function registrationAlert(armedLabel: string | undefined, before: DashPayStatus["kind"] | undefined, now: DashPayStatus | undefined): { title: string; body: string } | null {
  if (armedLabel === undefined || before !== "registering") return null;
  const username = `@${armedLabel}`;
  if (now?.kind === "ready") return { title: COPY.readyTitle, body: t("dashpay.alerts.readyBody", { username }) };
  if (now?.kind === "contestPending") return { title: COPY.votingTitle, body: t("dashpay.alerts.votingBody", { username: `@${now.label}` }) };
  return null;
}

/** Watches the shown wallet's DashPay status and posts the armed registration's alert once it ends. */
export function useRegistrationAlert(walletId: string | undefined, status: DashPayStatus | undefined) {
  const last = useRef<{ walletId: string | undefined; kind: DashPayStatus["kind"] | undefined }>({ walletId, kind: undefined });
  useEffect(() => {
    if (!walletId || !status) return;
    const before = last.current.walletId === walletId ? last.current.kind : undefined;
    last.current = { walletId, kind: status.kind };
    const alert = registrationAlert(armed.get(walletId), before, status);
    if (status.kind !== "registering") armed.delete(walletId);
    if (alert) void device.notify(alert.title, alert.body).then((shown) => shown && device.haptic("success"));
  }, [walletId, status]);
}

type DashPayNews = Extract<AppEvent, { kind: "dashPayNews" }>;

/** The alert for the contact requests in `event`, named from the identity's waiting requests;
 * `null` when it holds none. */
export function requestAlert(event: Pick<DashPayNews, "events">, nameOf: (contact: string) => string | null): { title: string; body: string } | null {
  const from = [...new Set(event.events.filter((e) => e.kind === "requestReceived" && e.contact !== null).map((e) => e.contact!))];
  if (from.length === 0) return null;
  if (from.length > 1) return { title: COPY.requestsTitle, body: t("dashpay.alerts.requestsBody", { count: from.length }) };
  const who = nameOf(from[0]);
  return { title: COPY.requestTitle, body: who === null ? t("dashpay.alerts.requestBodySomeone") : t("dashpay.alerts.requestBody", { who }) };
}

/** A `dashPayNews` that brings contact requests posts one notification, where the device shows them. */
export async function alertDashPayNews(backend: Pick<Backend, "dashpayContacts">, event: DashPayNews): Promise<void> {
  if (!device.info.capabilities.notifications) return;
  if (!event.events.some((e) => e.kind === "requestReceived")) return;
  const waiting = await backend
    .dashpayContacts(event.walletId, event.identity, { sections: ["requests"], sort: "dateAdded", text: null })
    .then((l) => l.sections.flatMap((s) => s.contacts))
    .catch(() => []);
  const alert = requestAlert(event, (id) => {
    const c = waiting.find((w) => w.contact === id);
    return c ? shownName(c) : null;
  });
  if (alert) await device.notify(alert.title, alert.body);
}
