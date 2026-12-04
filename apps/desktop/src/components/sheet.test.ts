// The shared sheet's Enter on a finished result (issue 1585), without a DOM: the held-Enter hold on an
// EventTarget, and the result focus move with a stand-in MutationObserver and elements.

import { describe, expect, it, vi } from "vitest";
import { AUTOFOCUS, dropSelectionIn, enterOnResult, FOCUSABLE, focusMoved, holdEnterRepeat, placeFocus, RESULT_ACTION, resultTakesFocus, watchResultAction } from "./sheet";

const key = (type: "keydown" | "keyup", k: string, repeat = false) => Object.assign(new Event(type, { cancelable: true }), { key: k, repeat });

/** Dispatches `e` on `on`: whether it was held (default prevented and stopped). */
function held(on: EventTarget, e: Event): boolean {
  const stop = vi.spyOn(e, "stopPropagation");
  on.dispatchEvent(e);
  expect(stop.mock.calls.length > 0).toBe(e.defaultPrevented);
  return e.defaultPrevented;
}

describe("holdEnterRepeat", () => {
  it("holds Enter's repeats until Enter is released, and nothing else", () => {
    const on = new EventTarget();
    holdEnterRepeat(on);
    expect(held(on, key("keydown", "Enter", true))).toBe(true);
    expect(held(on, key("keydown", "Enter"))).toBe(false);
    expect(held(on, key("keydown", "a", true))).toBe(false);
    on.dispatchEvent(key("keyup", "a"));
    expect(held(on, key("keydown", "Enter", true))).toBe(true);
    on.dispatchEvent(key("keyup", "Enter"));
    expect(held(on, key("keydown", "Enter", true))).toBe(false);
  });
});

describe("enterOnResult", () => {
  const panel = {} as Element;
  const target = (marked: boolean, sheet: Element = panel) => ({ closest: (s: string) => (s === '[aria-modal="true"]' ? sheet : null), matches: (s: string) => s === RESULT_ACTION && marked }) as unknown as Element;
  const press = (k: string, repeat: boolean, on: Element) => {
    const preventDefault = vi.fn();
    const window = new EventTarget();
    enterOnResult({ key: k, repeat, target: on, preventDefault }, panel, window);
    return { prevented: preventDefault.mock.calls.length > 0, holds: held(window, key("keydown", "Enter", true)) };
  };

  it("a held Enter does not press the marked action", () => {
    expect(press("Enter", true, target(true))).toEqual({ prevented: true, holds: false });
  });

  it("a fresh Enter presses it and holds its own repeats", () => {
    expect(press("Enter", false, target(true))).toEqual({ prevented: false, holds: true });
  });

  it("leaves Enter alone on an unmarked button, another key, or another sheet's marked action", () => {
    expect(press("Enter", true, target(false))).toEqual({ prevented: false, holds: false });
    expect(press("Enter", false, target(false))).toEqual({ prevented: false, holds: false });
    expect(press(" ", false, target(true))).toEqual({ prevented: false, holds: false });
    expect(press("Enter", true, target(true, {} as Element))).toEqual({ prevented: false, holds: false });
    expect(press("Enter", false, target(true, {} as Element))).toEqual({ prevented: false, holds: false });
  });
});

type Fake = Element & { focus: () => void };

/** A sheet with a close button, focus on `at`, and `result` as its marked action once `show` runs. */
function sheet() {
  const doc = { body: null as unknown as Element, activeElement: null as Element | null };
  doc.body = { ownerDocument: doc, isConnected: true } as unknown as Element;
  const el = (connected = true) => {
    const e = { ownerDocument: doc, isConnected: connected } as unknown as Fake;
    e.focus = vi.fn(() => void (doc.activeElement = e));
    return e;
  };
  let marked: Fake | null = null;
  const panel = Object.assign(el(), { querySelector: (s: string) => (s === RESULT_ACTION ? marked : null) }) as unknown as HTMLElement & Fake;
  let notify = () => undefined as void;
  const disconnect = vi.fn();
  class Observer {
    constructor(cb: () => void) {
      notify = cb;
    }
    observe() {}
    disconnect = disconnect;
  }
  const placed = { current: null as Element | null };
  const stop = watchResultAction(panel, placed, Observer as unknown as typeof MutationObserver);
  return {
    doc,
    panel,
    placed,
    close: el(),
    result: el(),
    otherSheet: el(),
    removed: el(false),
    /** A commit that marks `action` (or unmarks, with `null`). */
    show(action: Fake | null) {
      marked = action;
      notify();
    },
    stop,
    disconnect,
  };
}

describe("a result that shows takes focus only from focus the user did not move", () => {
  it("takes it from nothing, the page, the dialog itself or a removed node", () => {
    for (const lost of ["none", "body", "dialog", "removed"] as const) {
      const s = sheet();
      s.doc.activeElement = lost === "none" ? null : lost === "body" ? s.doc.body : lost === "dialog" ? s.panel : s.removed;
      s.show(s.result);
      expect(s.doc.activeElement, lost).toBe(s.result);
      expect(s.placed.current).toBe(s.result);
    }
  });

  it("takes it from where the sheet put focus", () => {
    const s = sheet();
    s.placed.current = s.close;
    s.doc.activeElement = s.close;
    s.show(s.result);
    expect(s.doc.activeElement).toBe(s.result);
  });

  it("leaves it on a control the user moved to in the sheet, as when Resend resolves after a Tab to the close button", () => {
    const s = sheet();
    s.doc.activeElement = s.close;
    s.show(s.result);
    expect(s.result.focus).not.toHaveBeenCalled();
    expect(s.doc.activeElement).toBe(s.close);
  });

  it("leaves it in another sheet, even while this one still holds its own placement", () => {
    const s = sheet();
    s.placed.current = s.close;
    s.doc.activeElement = s.otherSheet;
    s.show(s.result);
    expect(s.result.focus).not.toHaveBeenCalled();
  });

  it("moves it once per result shown, not on every commit", () => {
    const s = sheet();
    s.doc.activeElement = s.doc.body;
    s.show(s.result);
    s.doc.activeElement = s.doc.body;
    s.show(s.result);
    expect(s.result.focus).toHaveBeenCalledTimes(1);
    s.show(null);
    s.show(s.result);
    expect(s.result.focus).toHaveBeenCalledTimes(2);
  });

  it("stops watching on unmount", () => {
    const s = sheet();
    s.stop();
    expect(s.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe("resultTakesFocus", () => {
  const doc = { body: null as unknown as Element };
  const at = (isConnected = true) => ({ ownerDocument: doc, isConnected }) as unknown as Element;
  doc.body = at();
  const panel = at();

  it("only from lost focus or where the sheet put it", () => {
    const placed = at();
    expect(resultTakesFocus(null, panel, null)).toBe(true);
    expect(resultTakesFocus(doc.body, panel, null)).toBe(true);
    expect(resultTakesFocus(panel, panel, null)).toBe(true);
    expect(resultTakesFocus(at(false), panel, null)).toBe(true);
    expect(resultTakesFocus(placed, panel, placed)).toBe(true);
    expect(resultTakesFocus(at(), panel, placed)).toBe(false);
    expect(resultTakesFocus(at(), panel, null)).toBe(false);
  });
});

describe("where the sheet put focus", () => {
  const fake = (sheet: object | null) => ({ focus: vi.fn(), closest: (s: string) => (s === '[aria-modal="true"]' ? sheet : null) }) as unknown as HTMLElement & { focus: ReturnType<typeof vi.fn> };

  it("placeFocus focuses the start and remembers it", () => {
    const close = fake(null);
    const panel = { querySelector: (s: string) => (s === FOCUSABLE ? close : s === RESULT_ACTION || s === AUTOFOCUS ? null : null) } as unknown as HTMLElement;
    const placed = { current: null as Element | null };
    placeFocus(panel, placed);
    expect(close.focus).toHaveBeenCalledTimes(1);
    expect(placed.current).toBe(close);
  });

  it("focusMoved forgets it once focus goes elsewhere in this sheet, not for its own placement or another sheet", () => {
    const panel = {} as Element;
    const close = fake(panel);
    const placed = { current: close as Element | null };
    focusMoved(close, panel, placed);
    expect(placed.current).toBe(close);
    focusMoved(fake({}), panel, placed);
    expect(placed.current).toBe(close);
    focusMoved(fake(panel), panel, placed);
    expect(placed.current).toBe(null);
  });
});

describe("dropSelectionIn (issue 1635)", () => {
  const inside = {} as Node;
  const outside = {} as Node;
  const panel = { contains: (n: Node | null) => n === inside } as unknown as Node;
  const selection = (anchorNode: Node | null, focusNode: Node | null = anchorNode, rangeCount = 1) =>
    ({ anchorNode, focusNode, rangeCount, removeAllRanges: vi.fn() }) as unknown as Selection & { removeAllRanges: ReturnType<typeof vi.fn> };

  it("clears a caret or a selection that starts or ends in the sheet", () => {
    for (const s of [selection(inside), selection(inside, outside), selection(outside, inside)]) {
      dropSelectionIn(panel, s);
      expect(s.removeAllRanges).toHaveBeenCalledTimes(1);
    }
  });

  it("leaves a selection elsewhere in the page, or none, alone", () => {
    for (const s of [selection(outside), selection(null, null, 0)]) {
      dropSelectionIn(panel, s);
      expect(s.removeAllRanges).not.toHaveBeenCalled();
    }
    expect(() => dropSelectionIn(panel, null)).not.toThrow();
  });
});
