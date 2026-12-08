import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");
const SUMMARY = read("../components/ReviewSummary.tsx");
const STYLESHEET = read("../components/transfer-summary.css");

/** The declarations of every rule whose selector list is exactly `selector`. */
function declarations(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  return [...STYLESHEET.matchAll(new RegExp(`(?:^|})\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))].flatMap((m) =>
    m[1].split(";").map((d) => d.trim()).filter(Boolean),
  );
}

describe("the Shielded confirmation's pool fee note", () => {
  it("carries its own spacing class", () => {
    const note = SUMMARY.match(/<p className="([^"]*)" data-testid=\{`\$\{testId\}-fee-note`\}/);
    expect(note?.[1].split(/\s+/)).toEqual(expect.arrayContaining(["field-hint", "review-summary-note"]));
  });

  it("sits inside the review, spaced by the review's gap rather than its own margin", () => {
    expect(SUMMARY).toMatch(/<\/dl>\s+\{feeNote && <p className="field-hint review-summary-note"/);
    expect(declarations(".review-summary")).toContain("gap: var(--dw-space-l)");
    expect(declarations(".review-summary-note")).toContain("margin: 0");
  });
});
