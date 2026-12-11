// The sidebar collapses to an icon rail (UI preference, this device only): its state is kept in
// local storage, read once at start, and toggled by the sidebar's own button or Ctrl/⌘+B.

import { SIDEBAR_KEY as KEY, ui } from "./ui";

export function toggleSidebar() {
  const collapsed = !ui.get().sidebarCollapsed;
  ui.set({ sidebarCollapsed: collapsed });
  try {
    localStorage.setItem(KEY, collapsed ? "1" : "0");
  } catch {
    // No storage: the choice lasts for this window.
  }
}

export const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);

/** ⌘B on macOS (where Ctrl+B moves the caret in a text field), Ctrl+B elsewhere: no menu item and
 * no other shortcut uses it. The key's position counts on layouts whose B is another letter. */
export const isNavigationShortcut = (event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "key" | "code">, mac: boolean, letter: "b" | "k"): boolean =>
  (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) && !event.shiftKey && !event.altKey &&
  (event.key.toLowerCase() === letter || (!/^[\x20-\x7e]$/.test(event.key) && event.code === `Key${letter.toUpperCase()}`));

/** Whether the shortcut may toggle now: not on a repeat, nor while a sheet, dialog or onboarding
 * covers the sidebar. */
export const sidebarShortcutLive = (e: Pick<KeyboardEvent, "repeat">, doc: Pick<Document, "querySelector">): boolean =>
  !e.repeat && doc.querySelector('.app-chrome[inert], [aria-modal="true"], .onboarding') === null;
