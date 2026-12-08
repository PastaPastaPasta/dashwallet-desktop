import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFS, ui } from "../app/ui";
import {
  ErrorBoundary,
  formatErrorDetails,
  InlineErrorFallback,
  reportRenderError,
  resetKeysChanged,
  RootErrorFallback,
  ScreenErrorFallback,
  SheetErrorFallback,
} from "./ErrorBoundary";

const choose = (language: string | null) => ui.set({ prefs: { ...DEFAULT_PREFS, language } });
afterEach(() => {
  choose(null);
  vi.restoreAllMocks();
});

describe("ErrorBoundary helpers", () => {
  it("formats Error instances with bounded stack and component stack", () => {
    const err = new TypeError("Cannot read properties of null (reading 'kind')");
    err.stack = Array.from({ length: 25 }, (_, i) => `    at frame${i} (app.js:${i + 1}:1)`).join("\n");
    const comp = Array.from({ length: 20 }, (_, i) => `    at Comp${i}`).join("\n");
    const details = formatErrorDetails("screen:activity", err, comp);
    expect(details).toContain("Scope: screen:activity");
    expect(details).toContain("Error: TypeError: Cannot read properties of null (reading 'kind')");
    expect(details).toContain("frame0");
    expect(details).toContain("frame11");
    expect(details).not.toContain("frame12");
    expect(details).toContain("Component stack:");
    expect(details).toContain("Comp0");
    expect(details).toContain("Comp11");
    expect(details).not.toContain("Comp12");
  });

  it("formats non-Error throws without leaking arbitrary object properties", () => {
    expect(formatErrorDetails("app", "boom")).toBe("Scope: app\nError: boom");
    expect(formatErrorDetails("app", { secret: "twelve words" })).toBe("Scope: app\nError: Unknown render error");
  });

  it("detects resetKeys changes using Object.is", () => {
    const same = ["home", "w1"] as const;
    expect(resetKeysChanged(same, same)).toBe(false);
    expect(resetKeysChanged(["home", "w1"], ["home", "w1"])).toBe(false);
    expect(resetKeysChanged([Number.NaN], [Number.NaN])).toBe(false);
    expect(resetKeysChanged(["home", "w1"], ["activity", "w1"])).toBe(true);
    expect(resetKeysChanged(["home"], ["home", "w1"])).toBe(true);
    expect(resetKeysChanged(undefined, ["home"])).toBe(true);
    expect(resetKeysChanged(undefined, undefined)).toBe(false);
  });

  it("logs render errors through console.error with scope and details", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    reportRenderError("screen:pay", new Error("bad dto"), { componentStack: "\n    at PayPage" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toContain("[dashpay] render error (screen:pay)");
    expect(spy.mock.calls[0]?.[0]).toContain("Error: bad dto");
    expect(spy.mock.calls[0]?.[0]).toContain("at PayPage");
  });

  it("captures errors in getDerivedStateFromError and resets when resetKeys change", () => {
    const boom = new Error("render boom");
    const nextState = ErrorBoundary.getDerivedStateFromError(boom);
    expect(nextState).toEqual({ caught: { error: boom, componentStack: null } });

    const onError = vi.fn();
    const boundary = new ErrorBoundary({
      scope: "screen:activity",
      resetKeys: ["activity", "w1"],
      fallback: () => null,
      onError,
      children: null,
    });
    const updates: unknown[] = [];
    boundary.state = nextState;
    boundary.setState = ((updater: unknown) => {
      updates.push(updater);
      const patch = typeof updater === "function" ? updater(boundary.state) : updater;
      boundary.state = { ...boundary.state, ...patch };
    }) as typeof boundary.setState;

    boundary.componentDidCatch(boom, { componentStack: "\n    at Transactions" });
    expect(onError).toHaveBeenCalledWith(boom, { componentStack: "\n    at Transactions" });
    expect(boundary.state.caught?.componentStack).toBe("\n    at Transactions");

    // Unchanged resetKeys leave the caught error in place.
    boundary.componentDidUpdate({ ...boundary.props, resetKeys: ["activity", "w1"] });
    expect(boundary.state.caught).not.toBeNull();

    // Navigating to a different route clears the caught error automatically.
    const prevProps = boundary.props;
    (boundary as { props: typeof prevProps }).props = { ...prevProps, resetKeys: ["home", "w1"] };
    boundary.componentDidUpdate(prevProps);
    expect(boundary.state.caught).toBeNull();
    expect(updates.length).toBeGreaterThanOrEqual(2);
  });
});

describe("ErrorBoundary fallbacks", () => {
  it("renders readable screen, sheet, inline and root error states in English", () => {
    const err = new TypeError("Cannot read properties of null");
    const screenHtml = renderToStaticMarkup(
      createElement(ScreenErrorFallback, {
        scope: "screen:activity",
        error: err,
        componentStack: null,
        onReload: () => {},
        onGoHome: () => {},
      }),
    );
    expect(screenHtml).toContain("Something went wrong on this screen");
    expect(screenHtml).toContain("Reload screen");
    expect(screenHtml).toContain("Go to Home");
    expect(screenHtml).toContain("Copy details");
    expect(screenHtml).toContain("Technical details");
    expect(screenHtml).toContain("Scope: screen:activity");

    const sheetHtml = renderToStaticMarkup(
      createElement(SheetErrorFallback, {
        scope: "sheet:txDetail",
        error: err,
        componentStack: null,
        onReload: () => {},
        onClose: () => {},
      }),
    );
    expect(sheetHtml).toContain("Could not open this panel");
    expect(sheetHtml).toContain("Try again");
    expect(sheetHtml).toContain("Close");

    const inlineHtml = renderToStaticMarkup(
      createElement(InlineErrorFallback, {
        scope: "popover:notifications",
        error: err,
        componentStack: null,
        onReload: () => {},
        onClose: () => {},
      }),
    );
    expect(inlineHtml).toContain("Could not open this panel");

    const rootHtml = renderToStaticMarkup(
      createElement(RootErrorFallback, {
        scope: "app",
        error: err,
        componentStack: null,
        onRetry: () => {},
        onReloadWindow: () => {},
      }),
    );
    expect(rootHtml).toContain("Something went wrong");
    expect(rootHtml).toContain("Reload window");
    expect(rootHtml).toContain("Try again");
    expect(rootHtml).toContain("Copy details");
  });

  it("localizes error boundary copy under en-XA and isolates English fallback in ar", () => {
    const err = new Error("boom");
    choose("en-XA");
    const pseudo = renderToStaticMarkup(
      createElement(ScreenErrorFallback, {
        scope: "screen:pay",
        error: err,
        componentStack: null,
        onReload: () => {},
        onGoHome: () => {},
      }),
    );
    expect(pseudo).toMatch(/<h1[^>]*>⟦[^<]+⟧<\/h1>/);
    expect(pseudo).not.toContain(">Reload screen<");
    expect(pseudo).not.toContain(">Go to Home<");

    choose("ar");
    const ar = renderToStaticMarkup(
      createElement(ScreenErrorFallback, {
        scope: "screen:pay",
        error: err,
        componentStack: null,
        onReload: () => {},
        onGoHome: () => {},
      }),
    );
    expect(ar).toContain("\u2066Something went wrong on this screen\u2069");
  });
});
