import { Activity, memo, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { dropSelectionIn, SheetLayer } from "../components/sheet";

/** A box a page renders into, out of the document while another page shows. It remembers where
 * its scrollers were, since a box taken out of the document loses its scroll offsets. */
class Box {
  readonly el = document.createElement("div");
  private readonly scrolled = new Map<Element, [number, number]>();

  constructor(className: string) {
    this.el.className = className;
    this.el.addEventListener(
      "scroll",
      (e) => {
        const at = e.target;
        if (at instanceof Element) this.scrolled.set(at, [at.scrollTop, at.scrollLeft]);
      },
      { capture: true, passive: true },
    );
  }

  restoreScroll() {
    for (const [at, [top, left]] of this.scrolled) {
      if (!this.el.contains(at)) this.scrolled.delete(at);
      else restoreWhenThere(at, top, left);
    }
  }
}

/** Scrolls `at` back, and again as its content comes in (a list read again while the page was
 * hidden), until it reaches the place, the user scrolls, or a few seconds pass. */
function restoreWhenThere(at: Element, top: number, left: number) {
  const go = () => at.scrollTo({ top, left, behavior: "instant" });
  go();
  if (at.scrollTop >= top - 1 || typeof ResizeObserver === "undefined") return;
  const grown = new ResizeObserver(() => {
    go();
    if (at.scrollTop >= top - 1) stop();
  });
  for (const child of at.children) grown.observe(child);
  const inputs = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
  const timer = setTimeout(() => stop(), 5000);
  function stop() {
    grown.disconnect();
    clearTimeout(timer);
    for (const e of inputs) at.removeEventListener(e, stop);
  }
  for (const e of inputs) at.addEventListener(e, stop, { passive: true, once: true });
}

interface Placement {
  page: Box;
  sheets: Box;
  slot: RefObject<HTMLElement | null>;
  layer: RefObject<HTMLElement | null>;
  /** Set as the shell renders, outside `Activity`, whose hidden content renders later. */
  shown: RefObject<boolean>;
  onDrop: () => void;
}

function Attach({ page, sheets, slot, layer, shown, onDrop }: Placement) {
  const drop = useRef(onDrop);
  drop.current = onDrop;
  // A layout effect of the portal's first child: the page is back in the document before its own
  // layout effects run (focus, measuring).
  useLayoutEffect(() => {
    slot.current?.append(page.el);
    layer.current?.append(sheets.el);
    page.restoreScroll();
    sheets.restoreScroll();
    return () => {
      // A sheet open as the page hides (a link, a menu), or a payment still being sent behind a
      // closed one, holds a flow tied to the page being shown: that page is not kept, and starts
      // over when opened. Read from the DOM, which the page's own cleanups leave as it was.
      const holds = [page.el, sheets.el].some((box) => box.querySelector(NOT_KEPT) !== null);
      // A caret left in nodes taken out of the document aborts WebKitGTK's web process (sheet.tsx).
      dropSelectionIn(page.el, document.getSelection());
      dropSelectionIn(sheets.el, document.getSelection());
      page.el.remove();
      sheets.el.remove();
      if (holds && !shown.current) drop.current();
    };
  }, [page, sheets, slot, layer]);
  return null;
}

const NOT_KEPT = '[aria-modal="true"], [data-not-kept]';

/** Marks the page it is in as not to be kept while `when` holds, such as while a payment is being
 * sent: a form whose payment settles while it is hidden would miss the clearing it gets. */
export function NotKept({ when }: { when: boolean }) {
  return when ? <span hidden data-not-kept="" /> : null;
}

/** A hidden page renders again only once it shows: what the shell passes it meanwhile is not
 * wanted until then. */
const Held = memo(({ children }: { shown: boolean; children: ReactNode }) => children, (was, now) => !was.shown && !now.shown);

/** A page the user opened, kept while another shows so that coming back finds it as it was left.
 * Hidden, its effects are paused (`Activity`), and its DOM and its sheets leave the document, so
 * only the shown page can be found, focused or read. */
export function KeptPage({ shown, slot, layer, onDrop, children }: { shown: boolean; slot: RefObject<HTMLElement | null>; layer: RefObject<HTMLElement | null>; onDrop: () => void; children: ReactNode }) {
  const [page] = useState(() => new Box("app-page"));
  const [sheets] = useState(() => new Box("app-page-sheets"));
  const shownNow = useRef(shown);
  shownNow.current = shown;
  return (
    <Activity mode={shown ? "visible" : "hidden"}>
      <SheetLayer.Provider value={sheets.el}>
        {createPortal(
          <>
            <Attach page={page} sheets={sheets} slot={slot} layer={layer} shown={shownNow} onDrop={onDrop} />
            <Held shown={shown}>{children}</Held>
          </>,
          page.el,
        )}
      </SheetLayer.Provider>
    </Activity>
  );
}
