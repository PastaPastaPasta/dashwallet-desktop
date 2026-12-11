import { describe, expect, it } from "vitest";
import { keyed } from "./AmountInput";

describe("the amount keypad", () => {
  it("types digits and one decimal point", () => {
    expect(keyed("", "5", false)).toBe("5");
    expect(keyed("12", "3", false)).toBe("123");
    expect(keyed("", ".", false)).toBe("0.");
    expect(keyed("1.", ".", false)).toBe("1.");
    expect(keyed("1.2", ".", false)).toBe("1.2");
  });

  it("drops a lone leading zero", () => {
    expect(keyed("0", "5", false)).toBe("5");
    expect(keyed("0.", "5", false)).toBe("0.5");
  });

  it("deletes the last character, or a whole selection", () => {
    expect(keyed("1.25", "delete", false)).toBe("1.2");
    expect(keyed("", "delete", false)).toBe("");
    expect(keyed("1.25", "delete", true)).toBe("");
  });

  it("replaces a whole selection with the key", () => {
    expect(keyed("1.25", "7", true)).toBe("7");
    expect(keyed("1.25", ".", true)).toBe("0.");
  });
});
