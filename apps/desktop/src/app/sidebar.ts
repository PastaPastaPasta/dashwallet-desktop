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

/** Ctrl+B (⌘B on macOS): no menu item and no other shortcut uses it. */
export const isSidebarShortcut = (e: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "key">): boolean =>
  (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b";
