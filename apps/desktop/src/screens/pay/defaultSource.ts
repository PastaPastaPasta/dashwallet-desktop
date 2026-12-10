// Pay ▸ From: which source the form starts on. A source the user picked stays. Otherwise a Shielded or
// Platform address starts on its own balance, the one that pays it directly (every other source pays
// it through a move first, sendMatrix.ts).
// Otherwise the form starts on the first source in the design order that can pay and holds funds,
// except Shielded, which this walk never chooses, so it never opens on an empty Dash wallet while
// Mixed or the Platform balance could pay. While a balance that could decide it is still unread,
// nothing is decided yet. Once decided, the form keeps it (Pay.tsx): a balance read or emptied later
// never moves the choice by itself.

import type { FromRow, PaySource } from "./fromBalance";

export type SourceChoice = { source: PaySource; by: "user" | "recipient" | "funded" | "fallback" };

/** `rows`: the From rows in the design order; `chosen`: the user's own pick, if any; `address`: the
 * address form, where Platform pays a Dash address only in two steps, which the walk never chooses
 * either. `null`: not decided yet (a source that could pay has no balance read). */
export function defaultSource(rows: readonly FromRow[], recipientPool: "platform" | "shielded" | undefined, chosen: PaySource | null, address = false): SourceChoice | null {
  if (chosen !== null) return { source: chosen, by: "user" };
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
