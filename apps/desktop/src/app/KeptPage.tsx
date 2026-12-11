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
      else at.scrollTo({ top, left, behavior: "instant" });
    }
  }
}

interface Placement {
  page: Box;
  sheets: Box;
  slot: RefObject<HTMLElement | null>;
  layer: RefObject<HTMLElement | null>;
  onDrop: () => void;
}

function Attach({ page, sheets, slot, layer, onDrop }: Placement) {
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
      // A sheet open as the page goes (a link, a menu, a lock) holds a flow tied to the page being
      // shown, such as a payment being sent: that page is not kept, and starts over when opened.
      const modal = page.el.querySelector(MODAL) !== null || sheets.el.querySelector(MODAL) !== null;
      // A caret left in nodes taken out of the document aborts WebKitGTK's web process (sheet.tsx).
      dropSelectionIn(page.el, document.getSelection());
      dropSelectionIn(sheets.el, document.getSelection());
      page.el.remove();
      sheets.el.remove();
      if (modal) drop.current();
    };
  }, [page, sheets, slot, layer]);
  return null;
}

const MODAL = '[aria-modal="true"]';

/** A hidden page renders again only once it shows: what the shell passes it meanwhile is not
 * wanted until then. */
const Held = memo(({ children }: { shown: boolean; children: ReactNode }) => children, (was, now) => !was.shown && !now.shown);

/** A page the user opened, kept while another shows so that coming back finds it as it was left.
 * Hidden, its effects are paused (`Activity`), and its DOM and its sheets leave the document, so
 * only the shown page can be found, focused or read. */
export function KeptPage({ shown, slot, layer, onDrop, children }: { shown: boolean; slot: RefObject<HTMLElement | null>; layer: RefObject<HTMLElement | null>; onDrop: () => void; children: ReactNode }) {
  const [page] = useState(() => new Box("app-page"));
  const [sheets] = useState(() => new Box("app-page-sheets"));
  return (
    <Activity mode={shown ? "visible" : "hidden"}>
      <SheetLayer.Provider value={sheets.el}>
        {createPortal(
          <>
            <Attach page={page} sheets={sheets} slot={slot} layer={layer} onDrop={onDrop} />
            <Held shown={shown}>{children}</Held>
          </>,
          page.el,
        )}
      </SheetLayer.Provider>
    </Activity>
  );
}
