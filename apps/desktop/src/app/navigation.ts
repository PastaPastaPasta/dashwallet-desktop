// Back navigation for the compact layout: the tab a page was opened from, the pages stacked on it,
// and the overlays (sheets, menus) open over them. One `goBack` serves the top bar's back button,
// Android's system back and iOS's edge swipe: it closes the topmost overlay, else pops a page, else
// returns from another tab to Home. System back reaches the renderer through browser history: while
// there is something to go back to, one extra history entry is kept, and its pop runs `goBack`.
// At Home with nothing open there is no entry, so system back leaves the app as the OS expects.

import { useEffect, useRef, useSyncExternalStore } from "react";
import { layoutClass, subscribeLayout } from "./layout";
import { navigate, openMore, ui, type Route, type UiState } from "./ui";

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

/** How the page just changed, for the compact layout's transition: `<html data-nav>`, cleared once
 * the page has drawn in. */
let navMark: ReturnType<typeof setTimeout> | undefined;
function markNav(from: readonly StackKey[], to: readonly StackKey[]) {
  if (typeof document === "undefined") return;
  const kind = to.length === 1 && TAB_ROOTS.includes(to[0]) && from.length === 1 ? "tab" : to.length < from.length ? "pop" : "push";
  document.documentElement.dataset.nav = kind;
  clearTimeout(navMark);
  navMark = setTimeout(() => delete document.documentElement.dataset.nav, 400);
}

let last = stack[0];
ui.subscribe(() => {
  const key = stackKey(ui.get());
  if (key === last) return;
  last = key;
  const from = stack;
  stack = nextStack(stack, key);
  if (layoutClass() === "compact") markNav(from, stack);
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
  if (key === "more") openMore();
  else navigate(key);
}

// ------------------------------------------------------------------ overlays

type Handler = { current: () => void; page: boolean };
const handlers: Handler[] = [];

/** While `active`, system back (and the top bar's back) runs `onBack` instead of leaving the page:
 * a sheet closes, a menu folds. The last one registered is the one on top. A `page` handler steps
 * back within a page (a flow's previous step); a screen that covers the pages (useBackSuspended)
 * keeps back from it. */
export function useBackHandler(active: boolean, onBack: () => void, { page = false }: { page?: boolean } = {}) {
  const ref = useRef(onBack);
  ref.current = onBack;
  useEffect(() => {
    if (!active) return;
    const h: Handler = { current: () => ref.current(), page };
    handlers.push(h);
    scheduleGuard();
    return () => {
      const at = handlers.indexOf(h);
      if (at >= 0) handlers.splice(at, 1);
      scheduleGuard();
    };
  }, [active, page]);
}

// ------------------------------------------------------------------ sub-pages

// A page within a tab's page (a contact's profile over the contact list): it takes back like an
// overlay, and the top bar shows back and its title as for a pushed page. The last one opened is
// the one on top.
type SubPage = { title: string };
let subPages: SubPage[] = [];
const subWatchers = new Set<() => void>();
const subChanged = () => {
  for (const w of subWatchers) w();
};

/** Opens a sub-page on top of those open; returns its entry. */
export function openSubPage(title: string): SubPage {
  const e = { title };
  subPages = [...subPages, e];
  subChanged();
  return e;
}

export function closeSubPage(e: SubPage) {
  subPages = subPages.filter((x) => x !== e);
  subChanged();
}

/** Renames an open sub-page where it stands in the stack. */
export function renameSubPage(e: SubPage, title: string) {
  if (e.title === title) return;
  e.title = title;
  subChanged();
}

/** The title of the sub-page on top, or `null` when none is open. */
export const subPageTitle = (): string | null => subPages.at(-1)?.title ?? null;

/** While `open`, the page shows a sub-page titled `title`, which back (`onBack`) closes. */
export function useSubPage(open: boolean, title: string, onBack: () => void) {
  useBackHandler(open, onBack, { page: true });
  const entry = useRef<SubPage | null>(null);
  useEffect(() => {
    if (!open) return;
    const e = openSubPage(title);
    entry.current = e;
    return () => {
      entry.current = null;
      closeSubPage(e);
    };
  }, [open]);
  useEffect(() => {
    if (entry.current) renameSubPage(entry.current, title);
  }, [title]);
}

/** `subPageTitle`, rendering again as it changes. */
export function useSubPageTitle(): string | null {
  return useSyncExternalStore(
    (w) => {
      subWatchers.add(w);
      return () => void subWatchers.delete(w);
    },
    subPageTitle,
    () => null,
  );
}

// A screen that covers the pages (the lock screen, onboarding) keeps back away from the pages under
// it: only its own sheets, or its own steps, take back; with none, back leaves the app.
let suspended = 0;

/** While `active`, back does not reach the pages under this screen. */
export function useBackSuspended(active: boolean) {
  useEffect(() => {
    if (!active) return;
    suspended++;
    scheduleGuard();
    return () => {
      suspended--;
      scheduleGuard();
    };
  }, [active]);
}

/** The handlers back may run: a covering screen hides the pages' own. */
const live = () => (suspended > 0 ? handlers.filter((h) => !h.page) : handlers);

/** Which page is up, for the native shell (`postPage`): the page stack, the sub-pages and how many
 * overlays are open, the same string whenever the same page is back; `covered` while a screen
 * covers the pages, which may change under it, so that it forgets them, and a picture of the
 * covering screen never stands in for a page under. */
export function pageMark(): string {
  if (suspended > 0) return "covered";
  return [stack.join(">"), subPages.map((p) => p.title).join(">"), String(live().length)].join("|");
}

/** What `goBack` would do: close a sheet or overlay, pop a page, return from another tab to Home,
 * or nothing. iOS's edge swipe takes only the first two (a tab bar's roots have no back gesture);
 * Android's back takes all three. */
export function backKind(): "sheet" | "page" | "tab" | null {
  if (live().length > 0) return "sheet";
  if (suspended > 0) return null;
  if (stack.length > 1) return "page";
  return stack[0] !== "home" ? "tab" : null;
}

/** Whether `goBack` has anything to do. */
export function canGoBack(): boolean {
  return live().length > 0 || (suspended === 0 && (stack.length > 1 || stack[0] !== "home"));
}

/** Closes the topmost overlay, else pops a page, else goes from another tab to Home. */
export function goBack(): boolean {
  const top = live().at(-1);
  if (top) {
    top.current();
    return true;
  }
  if (suspended > 0) return false;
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

let postedPage: string | null = null;
let postQueued = false;

/** Sends `pageMark` to iOS's shell when it changes (a WebKit message handler; none elsewhere), once
 * a frame, after React has committed: never a page halfway through a navigation. */
function postPage() {
  if (postQueued || typeof requestAnimationFrame !== "function") return;
  postQueued = true;
  requestAnimationFrame(() => {
    postQueued = false;
    const page = pageMark();
    if (page === postedPage) return;
    postedPage = page;
    (window as { webkit?: { messageHandlers?: { dwPage?: { postMessage(body: string): void } } } }).webkit?.messageHandlers?.dwPage?.postMessage(page);
  });
}

function syncGuard() {
  scheduled = false;
  if (!installed) return;
  // For the native shell (iOS's edge swipe: DevicePlugin.swift): what back would do, read when a
  // swipe starts, and which page is up, sent as it changes, which tells it the page it left.
  const kind = layoutClass() === "compact" ? backKind() : null;
  if (kind) document.documentElement.dataset.back = kind;
  else delete document.documentElement.dataset.back;
  postPage();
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
  // A reload keeps the entry's state: a guard left by the page before it is this page's to keep or drop.
  guarded = (history.state as Record<string, unknown> | null)?.[GUARD] === true;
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
  // A window that turns compact starts its stack at the page it shows: the sidebar's clicks were no stack.
  subscribeLayout(() => {
    const key = stackKey(ui.get());
    stack = nextStack(["home"], key);
    last = key;
    notify();
  });
  scheduleGuard();
}
