import type { FromRow, PaySource } from "./fromBalance";

export type SourceChoice = { source: PaySource; by: "user" | "recipient" | "funded" | "fallback" };

/** `rows`: the From rows in the design order; `chosen`: the user's own pick, if any; `address`: the
 * address form, where Platform pays a Dash address only in two steps, which the walk never chooses
 * either. `null`: not decided yet (a source that could pay has no balance read). */
export function defaultSource(rows: readonly FromRow[], recipientPool: "platform" | "shielded" | undefined, chosen: PaySource | null, address = false): SourceChoice | null {
  if (chosen !== null) return { source: chosen, by: "user" };
  if (recipientPool === "shielded" && address) {
    const shielded = rows.find((row) => row.source === "shielded");
    const core = rows.find((row) => row.source === "core");
    if (shielded?.duffs === undefined || (shielded.duffs === 0 && core?.duffs === undefined)) return null;
    if (shielded.duffs === 0 && core && core.reason === null && (core.duffs ?? 0) > 0) return { source: "core", by: "funded" };
  }
  if (recipientPool) return { source: recipientPool, by: "recipient" };
  // Shielded is never this start. A contact payment must not spend the private balance by habit
  // (C-funding P16), and paying a Dash address from it unshields, which the form does not choose.
  // A Shielded address is the recipient case above; a pick stays.
  const payable = rows.filter((r) => r.reason === null && r.source !== "shielded" && !(address && r.source === "platform"));
  for (const r of payable) {
    if (r.duffs === undefined) return null;
    if (r.duffs > 0) return { source: r.source, by: r.source === "core" ? "fallback" : "funded" };
  }
  return { source: "core", by: "fallback" };
}
