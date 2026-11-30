import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");
const SHEET = read("./ShieldedSheet.tsx");
const STYLESHEET = read("../styles/app.css");

/** The declarations of every rule whose selector list is exactly `selector`. */
function declarations(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  return [...STYLESHEET.matchAll(new RegExp(`(?:^|})\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))].flatMap((m) =>
    m[1].split(";").map((d) => d.trim()).filter(Boolean),
  );
}

describe("the Shielded confirmation's pool fee note", () => {
  it("carries its own spacing class", () => {
    const note = SHEET.match(/<p className="([^"]*)" data-testid="shielded-pool-fee-note">/);
    expect(note?.[1].split(/\s+/)).toEqual(expect.arrayContaining(["field-hint", "shielded-pool-fee-note"]));
  });

  it("keeps the Transfer body's gap between it and Back and Confirm, as a logical property", () => {
    expect(declarations(".shielded-pool-fee-note")).toContain("margin-block-end: var(--dw-space-l)");
  });
});
