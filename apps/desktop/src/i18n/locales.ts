import { flatten, type Message } from "./core";
import { en } from "./en";
import { ar } from "./locales/ar";
import { de } from "./locales/de";
import { es } from "./locales/es";
import { fr } from "./locales/fr";
import { it } from "./locales/it";
import { ja } from "./locales/ja";
import { ko } from "./locales/ko";
import { pt } from "./locales/pt";
import { ru } from "./locales/ru";
import { tr } from "./locales/tr";
import { zh } from "./locales/zh";

export interface ShippedLocale {
  tag: string;
  name: string;
  dir: "ltr" | "rtl";
  overrides: Record<string, Message>;
}

/** The first release-candidate languages from PLAN-1.0, with English as the source fallback. */
export const SHIPPED_LOCALES: readonly ShippedLocale[] = [
  { tag: "es", name: "Español", dir: "ltr", overrides: es },
  { tag: "pt-BR", name: "Português (Brasil)", dir: "ltr", overrides: pt },
  { tag: "de", name: "Deutsch", dir: "ltr", overrides: de },
  { tag: "fr", name: "Français", dir: "ltr", overrides: fr },
  { tag: "it", name: "Italiano", dir: "ltr", overrides: it },
  { tag: "ru", name: "Русский", dir: "ltr", overrides: ru },
  { tag: "tr", name: "Türkçe", dir: "ltr", overrides: tr },
  { tag: "zh-Hans", name: "简体中文", dir: "ltr", overrides: zh },
  { tag: "ja", name: "日本語", dir: "ltr", overrides: ja },
  { tag: "ko", name: "한국어", dir: "ltr", overrides: ko },
  { tag: "ar", name: "العربية", dir: "rtl", overrides: ar },
];

const english = flatten(en);

/** Build a complete catalog so missing messages keep the documented English fallback. */
export function messagesFor(overrides: Record<string, Message>): Map<string, Message> {
  const messages = new Map(english);
  for (const [key, message] of Object.entries(overrides)) if (english.has(key)) messages.set(key, message);
  return messages;
}

/** The keys genuinely translated by `overrides` (excluding English fallback entries). */
export function translatedKeysFor(overrides: Record<string, Message>): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const key of Object.keys(overrides)) if (english.has(key)) keys.add(key);
  return keys;
}
