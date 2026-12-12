import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Dropdown, placement } from "./Dropdown";

describe("Dropdown placement", () => {
  const clip = { top: 0, bottom: 800 };

  it("opens under the trigger when the list fits there", () => {
    expect(placement({ top: 100, bottom: 160 }, clip, 300)).toEqual({ above: false, maxHeight: undefined });
  });

  it("flips over the trigger when there is no room below and more above", () => {
    expect(placement({ top: 600, bottom: 660 }, clip, 300)).toEqual({ above: true, maxHeight: undefined });
  });

  it("stays under when neither side fits but below has more room, and caps the height", () => {
    expect(placement({ top: 200, bottom: 260 }, clip, 900)).toEqual({ above: false, maxHeight: 532 });
  });

  it("never caps below the height of two rows", () => {
    expect(placement({ top: 20, bottom: 780 }, clip, 300).maxHeight).toBe(96);
  });
});

describe("Dropdown", () => {
  const options = [
    { value: "a", text: "Alpha", content: "Alpha", testId: "opt-a" },
    { value: "b", text: "Beta", content: "Beta", testId: "opt-b", disabled: true },
  ];
  const render = (open: boolean) =>
    renderToStaticMarkup(createElement(Dropdown<string>, { open, onOpenChange: () => {}, value: "a", options, onPick: () => {}, label: "Pick", trigger: "Alpha", testId: "menu" }));

  it("is a listbox trigger, the list only while open", () => {
    const closed = render(false);
    expect(closed).toContain('aria-haspopup="listbox"');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain('role="listbox"');
    const open = render(true);
    expect(open).toContain('aria-expanded="true"');
    expect(open).toMatch(/role="listbox" aria-label="Pick"/);
  });

  it("checks the chosen value and marks one that cannot be chosen", () => {
    const open = render(true);
    expect(open).toMatch(/aria-selected="true"[^>]*data-testid="opt-a"[^>]*><span class="dropdown-check"><svg/);
    expect(open).toMatch(/aria-selected="false" aria-disabled="true"[^>]*data-testid="opt-b"/);
  });

  it("as a menu of actions: menu roles, nothing chosen, no check", () => {
    const menu = (open: boolean) =>
      renderToStaticMarkup(createElement(Dropdown<string | null>, { open, onOpenChange: () => {}, value: null, options, onPick: () => {}, label: "More", trigger: "More", testId: "menu", role: "menu" }));
    expect(menu(false)).toContain('aria-haspopup="menu"');
    const open = menu(true);
    expect(open).toMatch(/role="menu" aria-label="More"/);
    expect(open).toMatch(/role="menuitem"[^>]*data-testid="opt-a"/);
    expect(open).not.toContain("aria-selected");
    expect(open).not.toContain("dropdown-check");
    expect(open).toMatch(/role="menuitem"[^>]*aria-disabled="true"[^>]*data-testid="opt-b"/);
  });
});
