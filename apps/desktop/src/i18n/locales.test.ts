import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PREFS, ui } from "../app/ui";
import { isComplete, LANGUAGES, t } from "./index";
import { flatten } from "./core";
import { en } from "./en";

afterEach(() => ui.set({ prefs: DEFAULT_PREFS }));

describe("shipped locales", () => {
  it("does not use the bare Marketplace label in any catalog", () => {
    const messages = [
      ...flatten(en).values(),
      ...LANGUAGES.flatMap((language) => [...language.messages.values()]),
    ];
    const strings = messages.flatMap((message) => (typeof message === "string" ? [message] : Object.values(message)));
    expect(strings.filter((text) => /(?<!username )\bmarketplace\b/i.test(text))).toEqual([]);
  });

  it("ships the release-candidate languages with complete English fallback catalogs", () => {
    expect(LANGUAGES.filter((l) => !l.pseudo).map((l) => l.tag)).toEqual(["en", "es", "pt-BR", "de", "fr", "it", "ru", "tr", "zh-Hans", "ja", "ko", "ar"]);
    for (const language of LANGUAGES.filter((l) => !l.pseudo)) expect(isComplete(language)).toBe(true);
    expect(LANGUAGES.find((l) => l.tag === "ar")?.dir).toBe("rtl");
  });

  it("uses translated source strings and keeps missing strings on English", () => {
    ui.set({ prefs: { ...DEFAULT_PREFS, language: "de" } });
    expect(t("common.cancel")).toBe("Abbrechen");
    expect(t("routes.home")).toBe("Startseite");
    expect(t("app.loadingWallet")).toBe("Loading wallet…");
    ui.set({ prefs: { ...DEFAULT_PREFS, language: "ar" } });
    expect(t("settings.general.language")).toBe("اللغة");
  });
});
