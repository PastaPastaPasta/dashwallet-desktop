import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { appError } from "../onboarding/testWorld";
import { RescanHoldAction } from "../screens/RescanHoldAction";
import { heldForRescan, isRescanFirst, openRescan, RESCAN_HOLD_TEXT } from "./rescanHold";
import { ui } from "./ui";

const rescanFirst = appError("tx_action_refused", { kind: "txAction", refusal: "rescanFirst", walletId: null });
const start = ui.get();
afterEach(() => ui.set(start));

describe("coins held until a rescan", () => {
  it("is a coin read refused with rescanFirst, not another refusal or a read that worked", () => {
    expect(isRescanFirst(rescanFirst)).toBe(true);
    expect(isRescanFirst(appError("tx_action_refused", { kind: "txAction", refusal: "confirmed", walletId: null }))).toBe(false);
    expect(isRescanFirst(appError("rescan_interrupted"))).toBe(false);
    expect(heldForRescan(null, rescanFirst)).toBe(true);
    expect(heldForRescan(null, undefined, appError("rescan_in_progress"))).toBe(false);
  });

  it("offers Rescan, which opens Repair", () => {
    const html = renderToStaticMarkup(createElement(RescanHoldAction, { text: true }));
    expect(html).toContain('data-testid="rescan-hold-action"');
    expect(html).toContain(RESCAN_HOLD_TEXT.action);
    expect(html).toContain(RESCAN_HOLD_TEXT.text.replaceAll("'", "&#x27;"));
    expect(renderToStaticMarkup(createElement(RescanHoldAction))).not.toContain('data-testid="rescan-hold"');
    openRescan();
    expect(ui.get()).toMatchObject({ route: "tools", toolsTab: "repair" });
  });
});
