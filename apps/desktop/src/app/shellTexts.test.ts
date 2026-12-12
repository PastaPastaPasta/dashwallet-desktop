import { afterEach, describe, expect, it } from "vitest";
import { shellTexts } from "./shellTexts";
import { DEFAULT_PREFS, ui } from "./ui";

const initial = ui.get();
afterEach(() => ui.set(initial));

describe("the shell's words", () => {
  it("come from the catalog in the chosen language, with the shell's placeholders left in", () => {
    ui.set({ prefs: { ...DEFAULT_PREFS, language: "en" } });
    expect(shellTexts()).toMatchObject({ received: "Received {amount}", requestReceived: "{who} sent you a contact request", shortcutScan: "Scan" });
    ui.set({ prefs: { ...DEFAULT_PREFS, language: "en-XA" } });
    const pseudo = shellTexts();
    expect(pseudo.received).toContain("{amount}");
    expect(pseudo.received).not.toBe("Received {amount}");
    expect(pseudo.requestAccepted).toContain("{who}");
    expect(pseudo.shortcutScan).not.toBe("Scan");
  });
});
