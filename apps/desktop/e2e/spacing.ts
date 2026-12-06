import type { Page } from "@playwright/test";

/** A pair of stacked siblings closer than the spacing rules allow. */
export type SpacingIssue = { root: string; container: string; above: string; below: string; gap: number; min: number };

/** The smallest gap, in px, between what two stacked siblings show (their text and controls, not
 * their padding): `text` between two lines (a name and its detail), `heading` under a heading,
 * `label` from a label to its field, a field to its hint and one choice to the next, `control` next
 * to a control or a framed box, `actions` from a field to the form's buttons. A list spaces its own
 * rows. */
export const MIN_GAP = { text: 1, heading: 4, label: 4, control: 8, actions: 12 } as const;

/** Sheets whose spacing is reworked on its own: the transfer and move sheets, a transaction's and a
 * source's details, and Top up and Withdraw. */
export const SPACING_EXEMPT = ["transfer-sheet", "move-mixed-sheet", "return-to-core-sheet", "shielded-sheet", "tx-detail", "source-detail", "topup-sheet", "withdraw-sheet"];

/** The elements matching `within`, else every open dialog, else the page, checked against `MIN_GAP`. */
export function spacingIssues(page: Page, within?: string): Promise<SpacingIssue[]> {
  return page.evaluate(([MIN, within, exempt]) => {
    const FIELD = "input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea";
    const BUTTON = "button, [role=button], a.dash-button";
    const transparent = (c: string) => c === "transparent" || /^rgba\(.*,\s*0\)$/.test(c);
    const name = (el: Element) => {
      const id = el.getAttribute("data-testid");
      const cls = [...el.classList].slice(0, 3).map((c) => `.${c}`).join("");
      return `${el.tagName.toLowerCase()}${id ? `[${id}]` : ""}${cls}`;
    };
    const shown = (el: Element) => {
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
      // Out of the flow, or a sticky bar that overlaps what scrolls under it.
      if (s.position === "absolute" || s.position === "fixed" || s.position === "sticky") return false;
      const r = el.getBoundingClientRect();
      return s.display === "contents" || (r.width > 1 && r.height > 1);
    };
    /** The colour behind an element: the nearest ancestor's own background. */
    const behind = (el: Element): string => {
      for (let p = el.parentElement; p; p = p.parentElement) {
        const bg = getComputedStyle(p).backgroundColor;
        if (!transparent(bg)) return bg;
      }
      return "";
    };
    const framed = (el: Element) => {
      const s = getComputedStyle(el);
      return (
        el.matches(`${FIELD}, ${BUTTON}, img, svg, canvas, video, hr, progress, meter`) ||
        ["top", "right", "bottom", "left"].some((side) => s.getPropertyValue(`border-${side}-style`) !== "none" && parseFloat(s.getPropertyValue(`border-${side}-width`)) > 0) ||
        (!transparent(s.backgroundColor) && s.backgroundColor !== behind(el)) ||
        s.backgroundImage !== "none"
      );
    };
    type Box = { top: number; bottom: number; left: number; right: number };
    const union = (a: Box | null, b: Box | null): Box | null =>
      !a ? b : !b ? a : { top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom), left: Math.min(a.left, b.left), right: Math.max(a.right, b.right) };
    /** What an element shows: its border box when framed, else the union of its text and its shown children's ink. */
    const ink = (el: Element): Box | null => {
      if (framed(el)) {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      }
      let box: Box | null = null;
      const s = getComputedStyle(el);
      const clips = s.overflowY !== "visible" || s.overflowX !== "visible";
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) box = union(box, { top: r.top, bottom: r.bottom, left: r.left, right: r.right });
        } else if (node instanceof Element && shown(node)) {
          box = union(box, ink(node));
        }
      }
      // A scroller shows only what is inside its own box.
      if (box && clips) {
        const r = el.getBoundingClientRect();
        box = { top: Math.max(box.top, r.top), bottom: Math.min(box.bottom, r.bottom), left: Math.max(box.left, r.left), right: Math.min(box.right, r.right) };
        if (box.bottom <= box.top) return null;
      }
      return box;
    };
    // A sheet's header is its frame and a nav is the window's: neither is part of a form.
    const kids = (el: Element): Element[] =>
      [...el.children].flatMap((c) => (!shown(c) || c.matches(".sheet-header, nav") ? [] : getComputedStyle(c).display === "contents" ? kids(c) : [c]));
    const holds = (el: Element, sel: string) => el.matches(sel) || [...el.querySelectorAll(sel)].some((c) => c.getClientRects().length > 0 && getComputedStyle(c).visibility !== "hidden");
    const kind = (el: Element) => {
      if (el.matches("h1, h2, h3, h4, h5, h6, legend")) return "heading";
      if (el.matches("label") && el.querySelector("input[type=radio], input[type=checkbox]")) return "option";
      if (holds(el, FIELD)) return "field";
      if (holds(el, BUTTON)) return "actions";
      if (el.matches("label, .detail-label") || el.matches(".form-field > span:first-child")) return "label";
      return framed(el) ? "control" : "text";
    };
    const need = (above: Element, below: Element) => {
      const a = kind(above);
      const b = kind(below);
      if (a === "heading") return MIN.heading;
      // A field's own buttons (Scan, Address book) sit with it; the form's actions sit apart.
      if (a === "field" && b === "actions") return above.parentElement?.closest(".form-field") ? MIN.control : MIN.actions;
      if (a === "option" && b === "option") return MIN.label;
      if (b === "heading") return MIN.control;
      if ((a === "label" && b !== "label") || (a === "field" && (b === "text" || b === "label"))) return MIN.label;
      if (a === "text" && b === "text") return MIN.text;
      if (a === "label" || b === "label") return a === "text" || b === "text" ? MIN.heading : MIN.control;
      return MIN.control;
    };
    const ROW = "li, tr, thead, tbody, [role=row], [role=option]";
    const listRows = (a: Element, b: Element) => a.matches(ROW) && b.matches(ROW);
    // Framed boxes that touch form one group (a card's rows, a list of choices); a field touching a button does not.
    const group = (a: Element, b: Element) => framed(a) && framed(b) && (a.matches(BUTTON) || b.matches(BUTTON) ? a.className === b.className : true);

    const skipped = exempt.map((id) => `[data-testid="${id}"]`).join(", ");
    const open = [...document.querySelectorAll(within ?? "[role=dialog]")].filter((d) => d.getBoundingClientRect().height > 0);
    const roots = open.filter((d, _, all) => !d.closest(skipped) && !d.closest("nav") && !all.some((o) => o !== d && o.contains(d)));
    const issues: { root: string; container: string; above: string; below: string; gap: number; min: number }[] = [];
    for (const root of open.length || within ? roots : [document.querySelector("main") ?? document.body]) {
      const walk = (container: Element) => {
        const children = kids(container);
        let prev: { el: Element; box: Box } | null = null;
        for (const el of children) {
          const box = ink(el);
          if (!box) continue;
          if (prev && box.top >= prev.box.bottom - 0.5 && Math.min(box.right, prev.box.right) > Math.max(box.left, prev.box.left)) {
            const gap = Math.round((box.top - prev.box.bottom) * 10) / 10;
            const min = need(prev.el, el);
            const touching = gap <= 0.5 && group(prev.el, el);
            if (gap < min - 0.5 && !touching && !listRows(prev.el, el)) issues.push({ root: name(root), container: name(container), above: name(prev.el), below: name(el), gap, min });
          }
          if (!prev || box.top >= prev.box.top) prev = { el, box };
          if (!el.matches(`${FIELD}, ${BUTTON}, svg`)) walk(el);
        }
      };
      walk(root);
    }
    return issues;
  }, [MIN_GAP, within, SPACING_EXEMPT] as const);
}
