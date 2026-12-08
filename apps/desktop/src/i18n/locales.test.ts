import { isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PREFS, ui } from "../app/ui";
import { isComplete, LANGUAGES, t } from "./index";
import { flatten } from "./core";
import { en } from "./en";
import { SHIPPED_LOCALES } from "./locales";

function renderNodes(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderNodes).join("");
  if (isValidElement<{ children?: ReactNode; dir?: string }>(node)) {
    const inner = renderNodes(node.props.children);
    if (typeof node.type === "string") {
      const dir = node.props.dir ? ` dir=${node.props.dir}` : "";
      return `[${node.type}${dir}:${inner}]`;
    }
    return inner;
  }
  return "";
}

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

  it.each(SHIPPED_LOCALES)("translates transfer fee notes and results in $tag", ({ overrides }) => {
    const required = [...flatten(en).keys()].filter((key) =>
      key.startsWith("transfer.review.feeNote.") || key.startsWith("transfer.outcome."));
    required.push(
      "transfer.routeTo", "transfer.review.networkFeeAtMost", "transfer.platformShield.done.text",
      "transfer.shielded.done.backgroundRefresh", "transfer.shielded.done.out.title", "transfer.shielded.done.out.text",
      "dashpay.withdraw.done.title", "dashpay.withdraw.done.text", "dashpay.withdraw.done.timing",
      "dashpay.withdraw.done.balance", "dashpay.withdraw.done.landed",
      "pay.contact.from.sent", "pay.platform.done.confirmed", "pay.platform.done.debit", "pay.platform.done.debitAbout",
    );
    expect(required.filter((key) => !overrides[key])).toEqual([]);
  });

  it("uses translated source strings and keeps missing strings on English", () => {
    ui.set({ prefs: { ...DEFAULT_PREFS, language: "de" } });
    expect(t("common.cancel")).toBe("Abbrechen");
    expect(t("routes.home")).toBe("Startseite");
    expect(t("app.loadingWallet")).toBe("Loading wallet…");
    ui.set({ prefs: { ...DEFAULT_PREFS, language: "ar" } });
    expect(t("settings.general.language")).toBe("اللغة");
  });

  it("uses English plural rules for untranslated keys in ja and ko", () => {
    ui.set({ prefs: { ...DEFAULT_PREFS, language: "ja" } });
    expect(t("lock.attemptsRemaining", { count: 1 })).toBe("1 attempt remaining");
    expect(t("lock.attemptsRemaining", { count: 2 })).toBe("2 attempts remaining");

    ui.set({ prefs: { ...DEFAULT_PREFS, language: "ko" } });
    expect(t("lock.report.moreActions", { count: 1 })).toBe("1 more action");
  });

  it("isolates untranslated strings in ar with LRI/PDI and rich bdi dir=ltr", () => {
    ui.set({ prefs: { ...DEFAULT_PREFS, language: "ar" } });
    expect(t("app.loadingWallet")).toBe("\u2066Loading wallet…\u2069");
    expect(renderNodes(t.rich("network.confirmTitle", { network: "Testnet" }))).toBe("\u2066[bdi dir=ltr:Switch to \u2068Testnet\u2069?]\u2069");
    // Translated Arabic strings stay un-isolated in native RTL.
    expect(t("settings.general.language")).toBe("اللغة");
  });
});
