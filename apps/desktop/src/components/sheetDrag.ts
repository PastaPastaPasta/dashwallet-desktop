// A phone's bottom sheet follows a downward drag and is dismissed by it, as the OS's sheets are:
// from its header (the grabber) at any time, from its body when the body is scrolled to the top.
// Past `DISMISS_FRACTION` of its height, or with a downward flick, it slides out and closes;
// otherwise it springs back. Upward it gives a little and springs back. A sheet held open
// (`closable` false) gives both ways and never closes. The backdrop lightens with the drag.

import { useEffect, useRef, type RefObject } from "react";

export const DISMISS_FRACTION = 0.3;
/** A release faster than this (px/ms, downward) closes the sheet once it has moved `FLICK_MIN_PX`. */
export const FLICK_VELOCITY = 0.5;
const FLICK_MIN_PX = 24;
/** A finger still this long before it lifts has no speed left: it lifts at rest. */
const REST_MS = 100;
const SLOP_PX = 6;
const OUT_MS = 200;
const BACK_MS = 260;
const EASE_OUT = "cubic-bezier(0.2, 0.8, 0.2, 1)";

/** Where the sheet sits for a drag of `dy` px: free downward when it may close, resisted otherwise. */
export function sheetOffset(dy: number, closable: boolean): number {
  if (dy >= 0 && closable) return dy;
  const give = Math.pow(Math.abs(dy), 0.7);
  return dy >= 0 ? give : -give;
}

/** Whether a release at `offset` px with `velocity` px/ms (downward positive) closes a sheet of `height` px. */
export function dismissed(offset: number, velocity: number, height: number): boolean {
  return offset > height * DISMISS_FRACTION || (velocity > FLICK_VELOCITY && offset > FLICK_MIN_PX);
}

/** Whether `target` is, or sits in, something that takes a drag itself: a field (its caret and
 * selection) or an element that handles its own touches (`touch-action: none`, a crop frame). */
function ownsDrag(target: Element, sheet: Element): boolean {
  for (let el: Element | null = target; el && el !== sheet; el = el.parentElement) {
    if (el.matches("input, textarea, select, [contenteditable]") || getComputedStyle(el).touchAction === "none") return true;
  }
  return false;
}

/** Whether `target` sits in something scrolled down between it and the sheet: the drag is its scroll. */
function inScrolledContent(target: Element, sheet: Element): boolean {
  for (let el: Element | null = target; el && el !== sheet; el = el.parentElement) if (el.scrollTop > 0) return true;
  return false;
}

export function useSheetDrag(panel: RefObject<HTMLElement | null>, enabled: boolean, closable: boolean, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  const canClose = useRef(closable);
  canClose.current = closable;
  useEffect(() => {
    const sheet = panel.current;
    if (!enabled || !sheet) return;
    const scrim = sheet.parentElement;
    let start: { x: number; y: number; header: boolean } | null = null;
    let dragging = false;
    let offset = 0;
    let last = { y: 0, t: 0 };
    let velocity = 0;

    const place = (y: number, ms = 0, ease = EASE_OUT) => {
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) ms = 0;
      sheet.style.transition = ms ? `transform ${ms}ms ${ease}` : "none";
      sheet.style.transform = y ? `translateY(${y}px)` : "";
      if (scrim) {
        const shown = Math.max(0, Math.min(1, 1 - y / Math.max(1, sheet.offsetHeight)));
        scrim.style.transition = ms ? `background-color ${ms}ms ${ease}` : "none";
        if (y > 0) scrim.style.setProperty("--sheet-shown", String(shown));
        else scrim.style.removeProperty("--sheet-shown");
      }
    };

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        // A second finger ends the drag where it is: the sheet goes back.
        if (dragging) place(0, BACK_MS);
        dragging = false;
        offset = 0;
        return void (start = null);
      }
      const target = e.target as Element;
      if (ownsDrag(target, sheet)) return void (start = null);
      const header = target.closest(".sheet-header") !== null && target.closest("button, a") === null;
      if (!header && inScrolledContent(target, sheet)) return void (start = null);
      const touch = e.touches[0];
      start = { x: touch.clientX, y: touch.clientY, header };
      dragging = false;
      last = { y: touch.clientY, t: e.timeStamp };
      velocity = 0;
    };

    const onMove = (e: TouchEvent) => {
      if (!start) return;
      const touch = e.touches[0];
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (!dragging) {
        if (Math.abs(dx) < SLOP_PX && Math.abs(dy) < SLOP_PX) return;
        // Sideways is the content's; from the body only a downward pull is the sheet's.
        if (Math.abs(dx) > Math.abs(dy) || (!start.header && dy < 0)) return void (start = null);
        dragging = true;
        sheet.style.animation = "none";
      }
      e.preventDefault();
      const dt = Math.max(1, e.timeStamp - last.t);
      velocity = (touch.clientY - last.y) / dt;
      last = { y: touch.clientY, t: e.timeStamp };
      offset = sheetOffset(dy, canClose.current);
      place(offset);
    };

    const onEnd = (e: TouchEvent) => {
      if (!start) return;
      if (e.timeStamp - last.t > REST_MS) velocity = 0;
      const was = dragging;
      start = null;
      dragging = false;
      if (!was) return;
      if (canClose.current && dismissed(offset, velocity, sheet.offsetHeight)) {
        place(sheet.offsetHeight, OUT_MS, "ease-in");
        setTimeout(() => {
          close.current();
          // A sheet may refuse (a busy step, a question first): still there a frame later, it comes back.
          requestAnimationFrame(() => requestAnimationFrame(() => sheet.isConnected && place(0, BACK_MS)));
        }, OUT_MS);
      } else {
        place(0, BACK_MS);
      }
      offset = 0;
    };

    sheet.addEventListener("touchstart", onStart, { passive: true });
    sheet.addEventListener("touchmove", onMove, { passive: false });
    sheet.addEventListener("touchend", onEnd);
    sheet.addEventListener("touchcancel", onEnd);
    return () => {
      sheet.removeEventListener("touchstart", onStart);
      sheet.removeEventListener("touchmove", onMove);
      sheet.removeEventListener("touchend", onEnd);
      sheet.removeEventListener("touchcancel", onEnd);
    };
  }, [panel, enabled]);
}
