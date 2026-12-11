// The window's layout class, decided in this one place: `compact` below the compact width token
// (a phone, or a narrow desktop window), `regular` otherwise. It is mirrored into
// `<html data-layout>`, and every compact style keys off that attribute (styles/compact.css), so a
// regular window never matches one. React reads it through `useCompact`.

import { useSyncExternalStore } from "react";
import { layout as tokens } from "../styles/tokens.generated";

export type LayoutClass = "compact" | "regular";

/** Below this width the window lays out as a phone. */
export const COMPACT_MAX_WIDTH = tokens.compactMaxWidth;
export const COMPACT_QUERY = `(max-width: ${COMPACT_MAX_WIDTH - 0.02}px)`;

const media = typeof window === "undefined" || !window.matchMedia ? null : window.matchMedia(COMPACT_QUERY);
const listeners = new Set<() => void>();

export const layoutClass = (): LayoutClass => (media?.matches ? "compact" : "regular");

function mirror() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (layoutClass() === "compact") root.dataset.layout = "compact";
  else delete root.dataset.layout;
}

media?.addEventListener("change", () => {
  mirror();
  for (const l of listeners) l();
});

/** Sets `<html data-layout>` before the first render, so no frame draws the other layout. */
export function installLayoutClass() {
  mirror();
}

export function subscribeLayout(l: () => void): () => void {
  listeners.add(l);
  return () => void listeners.delete(l);
}

export function useCompact(): boolean {
  return useSyncExternalStore(subscribeLayout, () => layoutClass() === "compact", () => false);
}

/** The on-screen keyboard's height as `--keyboard-inset` on <html> (0 when closed), from the visual
 * viewport: the compact shell shrinks by it, so a pinned action and the focused field stay above the
 * keyboard on iOS too, whose web view lays out under it. A field that gains focus scrolls into view
 * once the keyboard has opened. The app's own amount keypad (components/AmountInput.tsx) is a
 * keyboard too: its height adds in through `setKeypadInset`, so the shell makes room for it the
 * same way. */
let systemInset = 0;
let keypadInset = 0;
let keypadOwner: object | null = null;
let applyInset: (() => void) | null = null;

/** The keypad `owner` shows is `px` tall; the last one shown owns the inset. */
export function setKeypadInset(owner: object, px: number) {
  keypadOwner = owner;
  keypadInset = Math.max(0, Math.round(px));
  applyInset?.();
}

/** `owner`'s keypad closed: the inset goes, unless another keypad has taken it since. */
export function clearKeypadInset(owner: object) {
  if (keypadOwner !== owner) return;
  keypadOwner = null;
  keypadInset = 0;
  applyInset?.();
}

export function installKeyboardInset(win: Window = window) {
  const viewport = win.visualViewport;
  const root = win.document.documentElement;
  let inset = 0;
  applyInset = () => {
    const value = systemInset + keypadInset;
    if (value === inset) return;
    inset = value;
    if (value) root.style.setProperty("--keyboard-inset", `${value}px`);
    else root.style.removeProperty("--keyboard-inset");
    if (value) revealFocus(win.document);
  };
  if (!viewport) return;
  const update = () => {
    // Under 80 px is a browser bar or rounding, not a keyboard.
    const next = Math.max(0, Math.round(win.innerHeight - viewport.height - viewport.offsetTop));
    // A pinch zoom shrinks the visual viewport too: only an unzoomed one has a keyboard under it.
    systemInset = next > 80 && Math.abs(viewport.scale - 1) < 0.01 && layoutClass() === "compact" ? next : 0;
    applyInset?.();
  };
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  win.document.addEventListener("focusin", (event) => {
    plainSearch(event.target);
    if (inset) win.requestAnimationFrame(() => revealFocus(win.document));
  });
}

function revealFocus(doc: Document) {
  if (layoutClass() !== "compact") return;
  const el = doc.activeElement;
  if (el instanceof HTMLElement && el.matches("input, textarea, select, [contenteditable]")) el.scrollIntoView({ block: "center", behavior: "auto" });
}

/** On a phone a search field takes addresses, ids and usernames: unless the field says otherwise, the
 * keyboard does not capitalise, correct or spell-check them (iOS's would turn "yQ8V" into "YQ8V"). */
export function plainSearch(target: EventTarget | null) {
  if (layoutClass() !== "compact" || typeof HTMLInputElement === "undefined" || !(target instanceof HTMLInputElement) || target.type !== "search") return;
  if (!target.hasAttribute("autocapitalize")) target.setAttribute("autocapitalize", "off");
  if (!target.hasAttribute("autocorrect")) target.setAttribute("autocorrect", "off");
  if (!target.hasAttribute("spellcheck")) target.spellcheck = false;
}


/** How the user last acted, as `<html data-input>`: `keyboard` after Tab or an arrow key (keys that move focus), `touch`
 * after a tap or a click. The compact layout draws focus rings for the keyboard only. */
export function installInputModality(win: Window = window) {
  const root = win.document.documentElement;
  const set = (mode: "keyboard" | "touch") => {
    if (root.dataset.input !== mode) root.dataset.input = mode;
  };
  win.addEventListener("keydown", (e) => {
    if (e.key === "Tab" || e.key?.startsWith("Arrow")) set("keyboard");
  }, true);
  win.addEventListener("pointerdown", () => set("touch"), true);
}
