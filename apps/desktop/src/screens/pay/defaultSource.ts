// Pay ▸ From: which source the form starts on. A source the user picked always stays. Otherwise a
// recipient that only one balance can pay (a Shielded or Platform address) takes that balance; and
// else the form starts on the first source in the design order that can pay and holds funds, so it
// never opens on an empty Dash wallet while another balance could pay. While a balance that could
// decide it is still unread, nothing is decided yet. Once decided, the form keeps it (Pay.tsx):
// a balance read or emptied later never moves the choice by itself.

import type { FromRow, PaySource } from "./fromBalance";

export type SourceChoice = { source: PaySource; by: "user" | "recipient" | "funded" | "fallback" };

/** `rows`: the From rows in the design order; `chosen`: the user's own pick, if any. `null`: not
 * decided yet (a source that could pay has no balance read). */
export function defaultSource(rows: readonly FromRow[], recipientPool: "platform" | "shielded" | undefined, chosen: PaySource | null): SourceChoice | null {
  if (recipientPool) return { source: recipientPool, by: "recipient" };
  if (chosen !== null) return { source: chosen, by: "user" };
  // Shielded starts the form only for a Shielded address or when picked: paying a Dash address from
  // it unshields, which the form never chooses by itself (#1961 follow-up).
  const payable = rows.filter((r) => r.reason === null && r.source !== "shielded");
  for (const r of payable) {
    if (r.duffs === undefined) return null;
    if (r.duffs > 0) return { source: r.source, by: r.source === "core" ? "fallback" : "funded" };
  }
  return { source: "core", by: "fallback" };
}
