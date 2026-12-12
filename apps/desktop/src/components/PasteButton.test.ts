import { describe, expect, it } from "vitest";
import { cssHex } from "./PasteButton";

describe("cssHex", () => {
  it("reads a computed colour as #rrggbb, with alpha when not opaque", () => {
    expect(cssHex("rgb(0, 141, 228)")).toBe("#008de4");
    expect(cssHex("rgba(255, 255, 255, 0.5)")).toBe("#ffffff80");
    expect(cssHex("rgb(10 20 30 / 50%)")).toBe("#0a141e80");
  });
  it("leaves a transparent or unknown colour to the system", () => {
    expect(cssHex("rgba(0, 0, 0, 0)")).toBeUndefined();
    expect(cssHex("transparent")).toBeUndefined();
    expect(cssHex("color(display-p3 1 0 0)")).toBeUndefined();
  });
});
