// TransferSheet error boundary recovery mode: pre-submission steps may reset cleanly back to
// the route form, while in-flight, settled, or refused routes must never offer Try again or turn
// a submitted transfer back into an empty form where the same amount could be authorized again.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SheetErrorFallback } from "../components/ErrorBoundary";
import { t } from "../i18n";
import { transferFallbackMode } from "./TransferSheet";
import type { RouteId } from "../transfer/model";

function modelWith(flow: { running: boolean; step: string }) {
  return {
    flowOf: () => flow,
  } as unknown as Parameters<typeof transferFallbackMode>[0];
}

describe("TransferSheet error recovery mode", () => {
  it("allows retry only on pre-submission form and confirmation steps", () => {
    expect(transferFallbackMode(modelWith({ running: false, step: "form" }), null)).toBe("retry");
    expect(transferFallbackMode(modelWith({ running: false, step: "form" }), "coreToMixing")).toBe("retry");
    for (const route of ["coreToPlatform", "platformToCore", "platformToShielded", "coreToShielded", "shieldedToCore", "shieldedToPlatform"] as RouteId[]) {
      expect(transferFallbackMode(modelWith({ running: false, step: "form" }), route)).toBe("retry");
      expect(transferFallbackMode(modelWith({ running: false, step: "confirm" }), route)).toBe("retry");
    }
  });

  it("forces static submitted fallback whenever a transfer is in flight or settled on any route", () => {
    for (const route of ["coreToPlatform", "platformToCore", "platformToShielded", "coreToShielded", "shieldedToCore", "shieldedToPlatform"] as RouteId[]) {
      expect(transferFallbackMode(modelWith({ running: true, step: "confirm" }), route)).toBe("submitted");
      expect(transferFallbackMode(modelWith({ running: true, step: "running" }), route)).toBe("submitted");
      expect(transferFallbackMode(modelWith({ running: false, step: "running" }), route)).toBe("submitted");
      expect(transferFallbackMode(modelWith({ running: false, step: "done" }), route)).toBe("submitted");
    }
  });

  it("forces non-restarting refused fallback when an attempt already settled as refused", () => {
    for (const route of ["coreToPlatform", "platformToCore", "platformToShielded", "coreToShielded", "shieldedToCore", "shieldedToPlatform"] as RouteId[]) {
      expect(transferFallbackMode(modelWith({ running: false, step: "refused" }), route)).toBe("refused");
    }
  });

  it("renders the static Transfer submitted fallback with Check Activity and Close, omitting Try again", () => {
    const html = renderToStaticMarkup(
      createElement(SheetErrorFallback, {
        scope: "sheet:transfer",
        error: new TypeError("corrupt receipt"),
        componentStack: "\n    at Outcome",
        title: t("app.errorBoundary.transferSubmittedTitle"),
        message: t("app.errorBoundary.transferSubmittedBody"),
        primaryAction: {
          label: t("app.errorBoundary.checkActivity"),
          testId: "sheet-error-activity",
          onClick: () => undefined,
        },
        onReload: null,
        onClose: () => undefined,
      }),
    );

    expect(html).toContain("Transfer submitted");
    expect(html).toContain("This transfer was already submitted. Check Activity to confirm its status.");
    expect(html).toContain('data-testid="sheet-error-activity"');
    expect(html).toContain('data-testid="sheet-error-close"');
    expect(html).toContain('data-testid="sheet-error-copy"');
    expect(html).not.toContain('data-testid="sheet-error-reload"');
    expect(html).not.toContain("Try again");
    expect(html).not.toContain("corrupt receipt");
  });
});
