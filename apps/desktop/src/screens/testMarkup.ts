// Tests: what a sheet rendered to static markup offers Enter. The node test environment has no DOM,
// so the markup's tags stand in for it, and `focusTarget` reads them.

import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Backend } from "../api/backend";
import { BackendContext } from "../api/queries";
import { AUTOFOCUS, FOCUSABLE, focusTarget, RESULT_ACTION, Sheet } from "../components/sheet";

export type Tag = { name: string; attrs: Map<string, string> };

export function tags(html: string): Tag[] {
  return [...html.matchAll(/<([a-z0-9]+)((?:\s+[a-zA-Z-]+(?:="[^"]*")?)*)\s*\/?>/g)].map(([, name, attrs]) => ({
    name,
    attrs: new Map([...attrs.matchAll(/([a-zA-Z-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? ""])),
  }));
}

const enabled = (t: Tag) => !t.attrs.has("disabled");
const focusable = (t: Tag) =>
  (["button", "input"].includes(t.name) && enabled(t)) || ["select", "textarea", "summary"].includes(t.name) || t.attrs.has("href") || (t.attrs.has("tabindex") && t.attrs.get("tabindex") !== "-1");

/** What the sheet focuses first in `html`: `focusTarget` over the markup's tags, by data-testid
 * (the header's close button has none, and reads "close"). */
export function startsOn(html: string): string {
  const all = tags(html);
  const found = (t: Tag | undefined) => (t ? ({ id: t.attrs.get("data-testid") ?? (t.attrs.get("class") === "sheet-close" ? "close" : t.name) }) : null);
  const panel = {
    id: "dialog",
    querySelector(selector: string) {
      if (selector === RESULT_ACTION) return found(all.find((t) => t.attrs.has("data-result-action") && enabled(t)));
      if (selector === AUTOFOCUS) return found(all.find((t) => t.attrs.has("data-autofocus") && enabled(t)));
      if (selector === FOCUSABLE) return found(all.find(focusable));
      throw new Error(`unexpected selector ${selector}`);
    },
  };
  return (focusTarget(panel as unknown as HTMLElement) as unknown as { id: string }).id;
}

export const marked = (html: string) => tags(html).filter((t) => t.attrs.has("data-result-action")).map((t) => t.attrs.get("data-testid"));
export const button = (html: string, testId: string) => tags(html).find((t) => t.attrs.get("data-testid") === testId);

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The text a screen reader reads with `testId` focused: its `aria-describedby` elements' text,
 * joined; `null` when it has none, or one names an element the markup lacks. */
export function description(html: string, testId: string): string | null {
  const ids = button(html, testId)?.attrs.get("aria-describedby");
  if (!ids) return null;
  const texts = ids.split(/\s+/).map((id) => html.match(new RegExp(`<([a-z0-9]+)[^>]*\\sid="${escapeRe(id)}"[^>]*>([\\s\\S]*?)</\\1>`))?.[2]);
  if (texts.some((t) => t === undefined)) return null;
  return unescape(texts.map((t) => t!.replace(/<[^>]*>/g, "")).join(" "));
}

/** `body` inside the shared sheet, so its header's close button is there to take focus. */
export const inSheet = (body: ReactNode) => createElement(Sheet, { title: "Sheet", width: "small", testId: "sheet", onClose: () => undefined, children: body });

export function renderWith(backend: Backend, sheet: ReactElement, seed: (client: QueryClient) => void = () => undefined) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  seed(client);
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(BackendContext.Provider, { value: backend }, sheet)));
}
