// Back navigation for the compact layout: the tab a page was opened from, the pages stacked on it,
// and the overlays (sheets, menus) open over them. One `goBack` serves the top bar's back button,
// Android's system back and iOS's edge swipe: it closes the topmost overlay, else pops a page, else
// returns from another tab to Home. System back reaches the renderer through browser history: while
// there is something to go back to, one extra history entry is kept, and its pop runs `goBack`.
// At Home with nothing open there is no entry, so system back leaves the app as the OS expects.

import { useEffect, useRef, useSyncExternalStore } from "react";
import { layoutClass, subscribeLayout } from "./layout";
import { navigate, ui, type Route, type UiState } from "./ui";

/** A page in the stack: a route, or the More hub. */
export type StackKey = Route | "more";

/** The bottom tab bar's destinations: opening one starts a new stack. */
export const TAB_ROOTS: readonly StackKey[] = ["home", "activity", "contacts", "joinDashPay", "more"];

export const stackKey = (s: Pick<UiState, "route" | "more">): StackKey => (s.more ? "more" : s.route);

let stack: StackKey[] = [stackKey(ui.get())];
const watchers = new Set<() => void>();
const notify = () => {
  for (const w of watchers) w();
  scheduleGuard();
};

/** Where `key` lands in `from`: a tab root starts over, a page already in the stack pops back to
 * it, any other page is pushed. */
export function nextStack(from: readonly StackKey[], key: StackKey): StackKey[] {
  if (TAB_ROOTS.includes(key)) return [key];
  const at = from.indexOf(key);
  return at >= 0 ? from.slice(0, at + 1) : [...from, key];
}

let last = stack[0];
ui.subscribe(() => {
  const key = stackKey(ui.get());
  if (key === last) return;
  last = key;
  stack = nextStack(stack, key);
  notify();
});

/** The stack's pages, bottom first. */
export function pageStack(): readonly StackKey[] {
  return stack;
}

export function usePageStack(): readonly StackKey[] {
  return useSyncExternalStore(
    (w) => {
      watchers.add(w);
      return () => void watchers.delete(w);
    },
    () => stack,
    () => stack,
  );
}

/** Opens a stack key: the More hub, or a route. */
export function openKey(key: StackKey) {
  if (key === "more") ui.set({ more: true, detail: null });
  else navigate(key);
}

// ------------------------------------------------------------------ overlays

type Handler = { current: () => void };
const handlers: Handler[] = [];

/** While `active`, system back (and the top bar's back) runs `onBack` instead of leaving the page:
 * a sheet closes, a menu folds. The last one registered is the one on top. */
export function useBackHandler(active: boolean, onBack: () => void) {
  const ref = useRef(onBack);
  ref.current = onBack;
  useEffect(() => {
    if (!active) return;
    const h: Handler = { current: () => ref.current() };
    handlers.push(h);
    scheduleGuard();
    return () => {
      const at = handlers.indexOf(h);
      if (at >= 0) handlers.splice(at, 1);
      scheduleGuard();
    };
  }, [active]);
}

/** Whether `goBack` has anything to do. */
export function canGoBack(): boolean {
  return handlers.length > 0 || stack.length > 1 || stack[0] !== "home";
}

/** Closes the topmost overlay, else pops a page, else goes from another tab to Home. */
export function goBack(): boolean {
  const top = handlers.at(-1);
  if (top) {
    top.current();
    return true;
  }
  if (stack.length > 1) {
    openKey(stack[stack.length - 2]);
    return true;
  }
  if (stack[0] !== "home") {
    navigate("home");
    return true;
  }
  return false;
}

// ------------------------------------------------------------------ system back (history)

const GUARD = "dw-back";
let guarded = false;
let swallowPop = false;
let scheduled = false;
let installed = false;

function syncGuard() {
  scheduled = false;
  if (!installed) return;
  const want = layoutClass() === "compact" && canGoBack();
  if (want && !guarded) {
    history.pushState({ [GUARD]: true }, "");
    guarded = true;
  } else if (!want && guarded) {
    guarded = false;
    swallowPop = true;
    history.back();
  }
}

function scheduleGuard() {
  if (scheduled || !installed) return;
  scheduled = true;
  queueMicrotask(syncGuard);
}

/** Routes the browser's (and so the OS's) back to `goBack`. Call once at start. */
export function installSystemBack() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("popstate", () => {
    if (swallowPop) {
      swallowPop = false;
      return;
    }
    if (!guarded) return;
    guarded = false;
    goBack();
    scheduleGuard();
  });
  subscribeLayout(scheduleGuard);
  scheduleGuard();
}
