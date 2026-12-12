// The words the native shell shows outside the web view (docs/mobile.md, "Notifications"): the
// background notifications and the launcher shortcuts. They come from the catalog like every other
// string, in the user's language, and go to the shell at start and whenever the language changes;
// the shell fills in `{amount}` (decimal mark ".", as format/amount.ts) and `{who}` and holds no copy
// of its own.

import type { ShellTexts } from "../api/generated/types";
import { t } from "../i18n";
import { device } from "./device";
import { ui } from "./ui";

export function shellTexts(): ShellTexts {
  return {
    received: t("notifications.received.amount", { amount: "{amount}" }),
    receivedDiscreet: t("notifications.received.discreet"),
    requestReceived: t("notifications.event.requestReceived", { who: "{who}" }),
    requestAccepted: t("notifications.event.requestAccepted", { who: "{who}" }),
    someone: t("notifications.event.someone"),
    shortcutReceive: t("home.shortcuts.receive"),
    shortcutSend: t("home.shortcuts.send"),
    shortcutScan: t("home.shortcuts.scan"),
  };
}

/** Sends the shell its words now and again after each change of language. Phones only. */
export function installShellTexts() {
  if (!device.info.mobile) return;
  // `undefined`: nothing sent yet (`null` is the system's language).
  let sent: string | null | undefined;
  const send = () => {
    const { language } = ui.get().prefs;
    if (language === sent) return;
    sent = language;
    void device.setShellTexts(shellTexts());
  };
  ui.subscribe(send);
  send();
}
