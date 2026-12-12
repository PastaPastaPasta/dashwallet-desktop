// Paste beside a field. On iOS 16+ the system's own Paste button (UIPasteControl) lies exactly over this
// one: one tap pastes with no "Allow Paste" prompt, and the text comes back as the shell event `pasted`.
// Elsewhere, and where the system button can't show, this button reads the clipboard itself.
import { useEffect, useRef, useState, type ButtonHTMLAttributes } from "react";
import { useBackend } from "../api/queries";
import type { PasteMode, PastePlace } from "../api/generated/types";
import { device } from "../app/device";

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "onPaste" | "type"> & {
  /** The clipboard's text, trimmed: `""` when it held none, `null` when it could not be read. */
  onText(text: string | null): void;
  /** What the system button shows: its word, its icon, or both. */
  mode?: PasteMode;
};

/** The one renderer button the system Paste button covers now: its `pasted` is this button's. */
let owner: symbol | null = null;

/** A computed CSS colour as eight hex digits with alpha (six when opaque); `undefined` for a transparent one (the system's own then). */
export function cssHex(color: string): string | undefined {
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(color.trim());
  if (!m) return undefined;
  const alpha = m[4] === undefined ? 1 : m[4].endsWith("%") ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
  if (alpha === 0) return undefined;
  const byte = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0");
  return `#${byte(+m[1])}${byte(+m[2])}${byte(+m[3])}${alpha < 1 ? byte(alpha * 255) : ""}`;
}

/** The button's box in the web view's own coordinates (the visual viewport's: the page scrolled for the
 * keyboard moves it) when it can be tapped: wholly on screen, not under a sheet or a header, not inert, not
 * zoomed. */
export function tappableBox(el: HTMLButtonElement): Pick<PastePlace, "x" | "y" | "width" | "height"> | null {
  if (!el.isConnected || el.disabled || el.closest("[inert]")) return null;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  const view = window.visualViewport;
  if (view && view.scale !== 1) return null;
  const left = view?.offsetLeft ?? 0;
  const top = view?.offsetTop ?? 0;
  const width = view?.width ?? window.innerWidth;
  const height = view?.height ?? window.innerHeight;
  if (r.top < top || r.left < left || r.bottom > top + height || r.right > left + width) return null;
  // Its centre and the middle of each edge are its own (a rounded corner hits its parent): nothing (a sheet, a
  // sticky header) lies over any part of it.
  const inset = 2;
  const [midX, midY] = [r.left + r.width / 2, r.top + r.height / 2];
  const points = [[midX, midY], [r.left + inset, midY], [r.right - inset, midY], [midX, r.top + inset], [midX, r.bottom - inset]];
  for (const [x, y] of points) {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !el.contains(hit)) return null;
  }
  return { x: r.left - left, y: r.top - top, width: r.width, height: r.height };
}

export function PasteButton({ onText, mode = "label", disabled, children, ...rest }: Props) {
  const ref = useRef<HTMLButtonElement>(null);
  const b = useBackend();
  const latest = useRef(onText);
  latest.current = onText;
  const system = device.info.capabilities.pasteButton === true;
  // Offered only when the clipboard holds text (asked without reading it, so no prompt).
  const [hasText, setHasText] = useState(true);
  const off = !!disabled || !hasText;

  useEffect(() => {
    if (!system) return;
    let live = true;
    const hint = () => void device.pasteHint().then((h) => live && setHasText(h !== false));
    hint();
    const stop = b.onShellEvent((e) => {
      if (e.kind === "presence" && e.state === "front") hint();
    });
    // A copy or cut in the page, or a return to the window, offers Paste again.
    document.addEventListener("copy", hint);
    document.addEventListener("cut", hint);
    window.addEventListener("focus", hint);
    return () => {
      live = false;
      void stop.then((f) => f());
      document.removeEventListener("copy", hint);
      document.removeEventListener("cut", hint);
      window.removeEventListener("focus", hint);
    };
  }, [system, b]);

  useEffect(() => {
    if (!system) return;
    const me = Symbol("paste");
    let placed = "";
    let frame = 0;
    // The system button could not show (before iOS 16): this button reads the clipboard itself from then on.
    let unsupported = false;
    let everShown = false;
    // A slide or a sheet's motion raises no event while it runs: followed frame by frame until the box
    // holds still (or for two seconds at most).
    let seen = "";
    let following = 0;
    const place = () => {
      frame = 0;
      const el = ref.current;
      const box = el && !off ? tappableBox(el) : null;
      const now = JSON.stringify(box);
      if (now !== seen && following < 120) {
        seen = now;
        following++;
        frame = requestAnimationFrame(place);
      } else following = 0;
      if (box === null || unsupported) {
        if (owner === me && placed !== "") void device.placePaste(null);
        if (owner === me) owner = null;
        placed = "";
        return;
      }
      const style = getComputedStyle(el!);
      const at: PastePlace = { ...box, background: cssHex(style.backgroundColor), foreground: cssHex(style.color), mode };
      const key = JSON.stringify(at);
      if (owner === me && key === placed) return;
      owner = me;
      placed = key;
      void device.placePaste(at).then((shown) => {
        if (shown) {
          everShown = true;
          return;
        }
        if (placed !== key) return;
        placed = "";
        unsupported = true;
        // A failed call may have left an earlier placement standing: take it away.
        if (everShown && owner === me) void device.placePaste(null);
        if (owner === me) owner = null;
      });
    };
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    const stop = b.onShellEvent((e) => {
      if (e.kind === "pasted" && owner === me) latest.current(e.text.trim());
      // The shell takes the button away when the app goes to the background (`away`, not `covered`): placed
      // again in front.
      else if (e.kind === "presence") {
        if (e.state === "away") placed = "";
        if (e.state === "front") soon();
      }
    });
    const resized = new ResizeObserver(soon);
    if (ref.current) resized.observe(ref.current);
    const mounted = new MutationObserver(soon);
    mounted.observe(document.body, { childList: true, subtree: true });
    const view = window.visualViewport;
    window.addEventListener("scroll", soon, true);
    window.addEventListener("resize", soon);
    view?.addEventListener("resize", soon);
    view?.addEventListener("scroll", soon);
    document.addEventListener("transitionend", soon, true);
    document.addEventListener("animationend", soon, true);
    document.addEventListener("click", soon, true);
    soon();
    return () => {
      cancelAnimationFrame(frame);
      void stop.then((f) => f());
      resized.disconnect();
      mounted.disconnect();
      window.removeEventListener("scroll", soon, true);
      window.removeEventListener("resize", soon);
      view?.removeEventListener("resize", soon);
      view?.removeEventListener("scroll", soon);
      document.removeEventListener("transitionend", soon, true);
      document.removeEventListener("animationend", soon, true);
      document.removeEventListener("click", soon, true);
      if (owner === me) {
        owner = null;
        if (placed !== "") void device.placePaste(null);
      }
    };
  }, [system, mode, off, b]);

  return (
    <button {...rest} ref={ref} type="button" disabled={off} onClick={() => void device.readClipboard().then((text) => latest.current(text))}>
      {children}
    </button>
  );
}
