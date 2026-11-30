// @vitest-environment jsdom

import { cleanup, fireEvent, render } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  });
});

import { Sheet } from "./sheet";

afterEach(cleanup);

function show(children: ReactNode, onClose = vi.fn(), testId = "sheet") {
  return render(createElement(Sheet, { title: "Result", width: "small", testId, onClose, children }));
}

describe("finished sheet result actions", () => {
  it("focuses the marked action and dismisses it on Enter", () => {
    const close = vi.fn();
    const { getByTestId } = show(
      createElement("button", { "data-testid": "done", "data-result-action": "", onClick: close }, "Done"),
      close,
    );
    const done = getByTestId("done");

    expect(document.activeElement).toBe(done);
    fireEvent.keyDown(done, { key: "Enter", code: "Enter" });

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not submit a TopUpSheet confirmation button when Enter is pressed", () => {
    const confirm = vi.fn();
    const { getByTestId } = show(createElement("button", { "data-testid": "confirm", onClick: confirm }, "Confirm"), vi.fn(), "topup-sheet");
    const button = getByTestId("confirm");
    button.focus();
    fireEvent.keyDown(button, { key: "Enter", code: "Enter" });

    expect(confirm).not.toHaveBeenCalled();
  });

  it("does not submit a WithdrawSheet confirmation button when Enter is pressed", () => {
    const confirm = vi.fn();
    const { getByTestId } = show(createElement("button", { "data-testid": "confirm", onClick: confirm }, "Confirm"), vi.fn(), "withdraw-sheet");
    const button = getByTestId("confirm");
    button.focus();
    fireEvent.keyDown(button, { key: "Enter", code: "Enter" });

    expect(confirm).not.toHaveBeenCalled();
  });

  it("does not hijack Enter inside a text input", () => {
    const close = vi.fn();
    const { getByTestId } = show(
      createElement(
        "div",
        null,
        createElement("input", { "data-testid": "field" }),
        createElement("button", { "data-testid": "done", "data-result-action": "", onClick: close }, "Done"),
      ),
    );
    const input = getByTestId("field");
    input.focus();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    expect(close).not.toHaveBeenCalled();
  });
});
