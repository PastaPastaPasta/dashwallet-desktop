// Pay ▸ every source to every kind of address: each of the twelve pairs is selectable and says how it
// pays (direct, two steps, or a move into the destination's balance first).

import { describe, expect, it } from "vitest";
import { DESTS, nextMove, nextMoveText, pairNote, pairRoute, SOURCES } from "./sendMatrix";

describe("the send matrix", () => {
  it("routes all twelve pairs", () => {
    const table = Object.fromEntries(SOURCES.flatMap((s) => DESTS.map((d) => [`${s}→${d}`, pairRoute(s, d)])));
    expect(table).toEqual({
      "core→core": { kind: "direct" },
      "core→shielded": { kind: "moveFirst", via: "shielded", move: "coreToShielded" },
      "core→platform": { kind: "moveFirst", via: "platform", move: "coreToPlatform" },
      "mixed→core": { kind: "direct" },
      "mixed→shielded": { kind: "moveFirst", via: "shielded", move: "mixedToShielded" },
      "mixed→platform": { kind: "mixedToPlatform" },
      "shielded→core": { kind: "twoStep", direct: true },
      "shielded→shielded": { kind: "direct" },
      "shielded→platform": { kind: "moveFirst", via: "platform", move: "shieldedToPlatform" },
      "platform→core": { kind: "twoStep", direct: false },
      "platform→shielded": { kind: "moveFirst", via: "shielded", move: "platformToShielded" },
      "platform→platform": { kind: "direct" },
    });
  });

  it("gives every pair this form does not send itself a next step and words for it", () => {
    for (const s of SOURCES) {
      for (const d of DESTS) {
        const route = pairRoute(s, d);
        const move = nextMove(route);
        const note = pairNote(route, "X");
        if (route.kind === "direct" || route.kind === "twoStep") {
          expect([move, note]).toEqual([null, null]);
        } else {
          expect(move).not.toBeNull();
          expect(note).toMatch(/\S/);
          expect(nextMoveText(move!)).toMatch(/^Move to (Shielded|Platform)$/);
        }
      }
    }
  });

  it("takes Mixed to Platform through Shielded, the only move out of Mixed into Platform's side", () => {
    expect(nextMove(pairRoute("mixed", "platform"))).toBe("mixedToShielded");
    expect(nextMoveText("mixedToShielded")).toBe("Move to Shielded");
    expect(nextMoveText("coreToPlatform")).toBe("Move to Platform");
  });
});
