// SheetScaffold (UX-SPEC C23): a modal dialog with the 64 pt header (title, close), Escape to
// close, focus kept inside while open and returned to the opener on close. Focus starts on a
// finished result's marked action, else the element marked `data-autofocus` (when enabled), else on
// the first focusable one (the close button), and again whenever `focusKey` changes (a sheet with
// steps). `closable={false}` holds the sheet open while something it must report back is running.
//
// A finished result's only action (Done, Close) is marked `data-result-action`: it takes focus on open
// and on a `focusKey` change, and when it shows inside a step unless the user has moved focus elsewhere
// in the sheet, so Enter or Return presses it. Only a result step marks it, never a step that confirms. The Enter that presses it is held to one press:
// its auto-repeat presses nothing that gets focus next.
//
// A sheet opened from inside the shell (Pay, Receive) renders into App's sheet layer, above the
// shell and below the lock screen, and the shell goes inert while it is open (U-03 D22).

import { device } from "../app/device";
import { useCompact } from "../app/layout";
import { scriptFocus } from "../app/userGesture";
import { useSheetDrag } from "./sheetDrag";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useBackHandler } from "../app/navigation";
import { useT } from "../i18n";
import { DashButton } from "./basics";
import { sheetOpened } from "./sheetOrder";

// What last lost focus: a sheet opened before its code arrived reads its opener from here (the page
// goes inert first, and the browser moves focus to the body).
let lastBlurred: HTMLElement | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("focusout", (e) => {
    if (e.target instanceof HTMLElement) lastBlurred = e.target;
  }, true);
}

/** App's layer for sheets opened inside the shell; `null` renders a sheet in place. */
export const SheetLayer = createContext<HTMLElement | null>(null);
/** The enclosing sheet's close: a step inside that hands over to another sheet closes this one first. */
export const SheetClose = createContext<(() => void) | null>(null);

let layered = 0;
const watchers = new Set<() => void>();
function hold(by: number) {
  layered += by;
  for (const w of watchers) w();
}

/** Whether a sheet is open in the layer: the shell behind it takes no focus. */
export function useLayeredSheet(): boolean {
  return useSyncExternalStore(
    (w) => {
      watchers.add(w);
      return () => void watchers.delete(w);
    },
    () => layered > 0,
    () => false,
  );
}

/** A scrim press this soon after a sheet opens is the rest of the click that opened it (a quick
 * second click on the button the sheet replaced), not a dismissal. */
const CARRIED_PRESS_MS = 600;

export const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select, textarea, summary, [tabindex]:not([tabindex="-1"])';
export const RESULT_ACTION = "[data-result-action]:not(:disabled)";
export const AUTOFOCUS = "[data-autofocus]:not(:disabled)";

function tabbable(el: HTMLElement): boolean {
  if (el.matches(":disabled") || el.closest("[inert]") || getComputedStyle(el).visibility !== "visible") return false;
  const ownDetails = el.tagName === "SUMMARY" && el.parentElement?.tagName === "DETAILS" ? el.parentElement.parentElement : el;
  if (ownDetails?.closest("details:not([open])")) return false;
  return el.checkVisibility ? el.checkVisibility({ checkVisibilityCSS: true }) : el.getClientRects().length > 0;
}

/** Where focus starts in `panel`: a finished result's marked action, else `data-autofocus`, else the
 * first control. A disabled field takes no focus: the first control that can does, else the dialog
 * itself, so a screen reader says its title (a payment being sent has nothing to press). */
export function focusTarget(panel: HTMLElement): HTMLElement {
  return panel.querySelector<HTMLElement>(RESULT_ACTION) ?? panel.querySelector<HTMLElement>(AUTOFOCUS) ?? panel.querySelector<HTMLElement>(FOCUSABLE) ?? panel;
}

const CAPTURE = { capture: true };

/** Until Enter is released, its auto-repeat presses nothing: the sheet it dismissed gives focus back
 * to its opener, which can be a confirm button. */
export function holdEnterRepeat(on: EventTarget = window) {
  const repeat = (e: Event) => {
    const k = e as KeyboardEvent;
    if (k.key !== "Enter" || !k.repeat) return;
    k.preventDefault();
    k.stopPropagation();
  };
  const release = (e: Event) => {
    if ((e as KeyboardEvent).key !== "Enter") return;
    on.removeEventListener("keydown", repeat, CAPTURE);
    on.removeEventListener("keyup", release, CAPTURE);
  };
  on.addEventListener("keydown", repeat, CAPTURE);
  on.addEventListener("keyup", release, CAPTURE);
}

/** Enter on this sheet's marked result action: a held Enter (the passphrase's, say) does not press it,
 * and a fresh one holds its own repeats until it is released. */
export function enterOnResult(e: Pick<KeyboardEvent, "key" | "repeat" | "target" | "preventDefault">, panel: Element | null, on?: EventTarget) {
  const target = e.target as Element;
  if (e.key !== "Enter" || target.closest('[aria-modal="true"]') !== panel || !target.matches(RESULT_ACTION)) return;
  if (e.repeat) return e.preventDefault();
  holdEnterRepeat(on);
}

/** Whether a result action that just showed takes focus from `at`: only from focus the sheet lost (on
 * nothing, the page, the dialog itself or a removed node) or still holds where it put it. Never from
 * what the user moved to, and never from another sheet. */
export function resultTakesFocus(at: Element | null, panel: Element, placed: Element | null): boolean {
  return !at || at === at.ownerDocument.body || at === panel || !at.isConnected || at === placed;
}

/** Focuses where the sheet starts (`focusTarget`) and remembers it as the sheet's own placement. */
export function placeFocus(panel: HTMLElement, placed: { current: Element | null }) {
  // iOS types only into a field focused while a tap is handled (app/userGesture.ts): a sheet that
  // opened by itself (a background step's grant) starts on the dialog, and the field waits for a tap.
  placed.current = scriptFocus(focusTarget(panel), panel, device.info.os);
  (placed.current as HTMLElement).focus();
}

/** Focus moved to `target`: anywhere else in this sheet than where the sheet put it, the user moved it. */
export function focusMoved(target: Element, panel: Element | null, placed: { current: Element | null }) {
  if (target !== placed.current && target.closest('[aria-modal="true"]') === panel) placed.current = null;
}

/** Moves focus to a result action when one shows in `panel` (`resultTakesFocus`); `placed` is where
 * the sheet last put focus. Returns the disconnect. */
export function watchResultAction(panel: HTMLElement, placed: { current: Element | null }, Observer: typeof MutationObserver = MutationObserver): () => void {
  let shown = panel.querySelector(RESULT_ACTION);
  const watch = new Observer(() => {
    const now = panel.querySelector<HTMLElement>(RESULT_ACTION);
    if (now && now !== shown && resultTakesFocus(panel.ownerDocument.activeElement, panel, placed.current)) {
      placed.current = now;
      now.focus();
    }
    shown = now;
  });
  watch.observe(panel, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-result-action", "disabled"] });
  return () => watch.disconnect();
}

/** Clears the selection when it is in `panel`, as the sheet closes and before its nodes go. A click on
 * the sheet's text (its Details summary) leaves a caret there; removing it under that caret while a
 * screen reader or another AT-SPI client reads the window aborts WebKitGTK's web process (issue 1635). */
export function dropSelectionIn(panel: Node, selection: Selection | null) {
  if (!selection || selection.rangeCount === 0) return;
  if (panel.contains(selection.anchorNode) || panel.contains(selection.focusNode)) selection.removeAllRanges();
}

export function Sheet({
  title,
  onClose,
  width,
  testId,
  focusKey,
  closable = true,
  inert = false,
  returnFocus,
  children,
}: {
  title: ReactNode;
  onClose: () => void;
  width: "small" | "medium" | "large";
  testId: string;
  focusKey?: string;
  closable?: boolean;
  /** Another sheet (for example the pre-release notice or About) covers this one: no focus, hidden from assistive tech. */
  inert?: boolean;
  /** Where focus goes on close, instead of the element focused at open (gone, or `<body>`
   * when one sheet replaced another). */
  returnFocus?: () => HTMLElement | null;
  children: ReactNode;
}) {
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);
  const openedAt = useRef(performance.now());
  const layer = useContext(SheetLayer);
  // On a phone a downward drag closes it too (sheetDrag.ts).
  const compact = useCompact();
  useSheetDrag(panel, compact && !inert, closable, onClose);
  // System back (Android back, iOS edge swipe) closes the sheet, or does nothing while it is held open.
  useBackHandler(true, () => {
    if (closable) onClose();
  });
  useEffect(() => {
    if (!layer) return;
    hold(1);
    return () => hold(-1);
  }, [layer]);
  useEffect(sheetOpened, []);
  useEffect(() => {
    // The opener first: the effect below moves focus away from it. A sheet whose code arrived late
    // finds the page already inert and focus on the body: its opener is what lost focus to that.
    const active = document.activeElement as HTMLElement | null;
    const opener = active && active !== document.body ? active : lastBlurred;
    return () => {
      const back = () => {
        const to = returnFocus?.() ?? opener;
        if (to?.isConnected) to.focus();
      };
      if (!layer) return back();
      // In the layer the shell is still inert now, so focusing into it would do nothing: once it is
      // not, return focus if it was lost (not if another sheet took it).
      requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) back();
      });
    };
    // The opener and the return target are read when the sheet opens and closes.
  }, []);
  // Where the sheet last put focus; cleared once the user moves it within the sheet.
  const placed = useRef<Element | null>(null);
  useEffect(() => {
    if (!inert && panel.current) placeFocus(panel.current, placed);
  }, [focusKey, inert]);
  // A step inside the sheet that shows a result moves focus to its marked action.
  useEffect(() => (panel.current ? watchResultAction(panel.current, placed) : undefined), []);
  // A layout effect's cleanup runs before React removes the sheet's nodes; a passive one's, after.
  useLayoutEffect(() => {
    const el = panel.current;
    return () => {
      if (el) dropSelectionIn(el, el.ownerDocument.getSelection());
    };
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      if (closable) onClose();
      return;
    }
    enterOnResult(e, panel.current);
    const own = (e.target as Element).closest('[aria-modal="true"]') === panel.current;
    // A sheet opened from inside this one handles its own Tab: React bubbles it here through the portal.
    if (e.key !== "Tab" || e.defaultPrevented || !panel.current || !own) return;
    const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(tabbable);
    const active = document.activeElement;
    const at = items.indexOf(active as HTMLElement);
    if (at >= 0 && at !== (e.shiftKey ? 0 : items.length - 1)) return;
    e.preventDefault();
    if (items.length === 0) return panel.current.focus();
    if (at >= 0) return void items.at(e.shiftKey ? -1 : 0)?.focus();
    const after = (el: HTMLElement) => active !== null && (active.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    (e.shiftKey ? items.findLast((el) => !after(el)) ?? items.at(-1) : items.find(after) ?? items[0])?.focus();
  };

  const sheet = (
    <div className="sheet-scrim" inert={inert} onMouseDown={(e) => closable && !inert && e.target === e.currentTarget && performance.now() - openedAt.current > CARRIED_PRESS_MS && onClose()}>
      <div
        ref={panel}
        className={`sheet sheet-${width}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${testId}-title`}
        // Android's WebView can hand TalkBack the heading's id instead of its text: the name is said outright too.
        aria-label={typeof title === "string" ? title : undefined}
        tabIndex={-1}
        data-testid={testId}
        onKeyDown={onKeyDown}
        onFocus={(e) => focusMoved(e.target, panel.current, placed)}
      >
        <header className="sheet-header" data-testid={`${testId}-header`}>
          {/* A phone centres the title between two equal sides. */}
          {compact && <span className="sheet-header-side" />}
          <h2 id={`${testId}-title`} className="sheet-title">
            {title}
          </h2>
          <span className="sheet-header-side">
            <button type="button" className="sheet-close" aria-label={t("components.sheet.close")} disabled={!closable} onClick={onClose}>
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M5 5l10 10M15 5 5 15" />
              </svg>
            </button>
          </span>
        </header>
        <div className="sheet-body">
          <SheetClose.Provider value={onClose}>{children}</SheetClose.Provider>
        </div>
      </div>
    </div>
  );
  return layer ? createPortal(sheet, layer) : sheet;
}

/** A question with Cancel and one confirming button; `onConfirm` runs after the sheet has closed. */
export function QuestionSheet({
  title,
  text,
  confirm,
  testId,
  confirmTestId,
  onConfirm,
  onClose,
}: {
  title: string;
  text: string;
  confirm: string;
  testId: string;
  confirmTestId: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Sheet title={title} width="small" testId={testId} onClose={onClose}>
      <p className="sheet-text">{text}</p>
      <div className="sheet-actions">
        <DashButton variant="tintedGray" data-autofocus onClick={onClose}>
          {t("common.cancel")}
        </DashButton>
        <DashButton
          variant="filledBlue"
          data-testid={confirmTestId}
          onClick={() => {
            onClose();
            onConfirm();
          }}
        >
          {confirm}
        </DashButton>
      </div>
    </Sheet>
  );
}
