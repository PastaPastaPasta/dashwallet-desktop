import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** compact.css and every compact-*.css beside it, comments removed. */
const SHEETS = readdirSync(import.meta.dirname)
  .filter((f) => /^compact(-[a-z0-9-]+)?\.css$/.test(f))
  .map((f) => [f, readFileSync(resolve(import.meta.dirname, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")] as const);

/** A selector list split at its top-level commas (not those inside `:is()` or `:not()`). */
function split(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && depth === 0) {
      out.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(list.slice(start).trim());
  return out;
}

/** Each rule's selector list, keyframe steps left out. */
function selectors(css: string): string[] {
  const out: string[] = [];
  const keyframes = /@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g;
  for (const m of css.replace(keyframes, "").matchAll(/([^{}]+)\{[^{}]*\}/g)) {
    const selector = m[1].trim();
    if (selector.startsWith("@")) continue;
    out.push(...split(selector));
  }
  return out;
}

describe("the compact stylesheets", () => {
  it("include compact.css and the per-area sheets", () => {
    expect(SHEETS.map(([f]) => f)).toContain("compact.css");
    expect(SHEETS.map(([f]) => f)).toContain("compact-explore.css");
    expect(selectors(SHEETS.find(([f]) => f === "compact.css")![1]).length).toBeGreaterThan(100);
  });

  describe.each(SHEETS)("%s", (_file, CSS) => {
    it("scopes every selector to the compact layout, so a regular window never matches one", () => {
      const all = selectors(CSS);
      expect(all.length).toBeGreaterThan(0);
      expect(all.filter((s) => !s.startsWith('[data-layout="compact"]') && !s.startsWith(':where([data-layout="compact"])'))).toEqual([]);
    });

    it("keeps media queries inside that scope too", () => {
      for (const m of CSS.matchAll(/@media[^{]*\{([\s\S]*?\})\s*\}/g)) {
        expect(selectors(m[1]).every((s) => s.startsWith('[data-layout="compact"]'))).toBe(true);
      }
    });

    it("takes its colours from tokens", () => {
      expect(CSS).not.toMatch(/#[0-9a-fA-F]{3,6}\b|\brgba?\(|\bhsla?\(/);
    });
  });
});
