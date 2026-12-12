import { describe, expect, it } from "vitest";
import { boundsOf, groupPins } from "./cluster";

describe("groupPins", () => {
  it("keeps distant pins apart and merges close ones", () => {
    const groups = groupPins(
      [
        { id: "a", x: 0, y: 0 },
        { id: "b", x: 10, y: 0 },
        { id: "c", x: 200, y: 0 },
      ],
      40,
    );
    expect(groups.map((g) => g.ids)).toEqual([["a", "b"], ["c"]]);
    expect(groups[0]).toMatchObject({ x: 5, y: 0 });
  });

  it("never groups the selected place", () => {
    const groups = groupPins(
      [
        { id: "a", x: 0, y: 0 },
        { id: "b", x: 5, y: 0 },
        { id: "c", x: 8, y: 0 },
      ],
      40,
      "b",
    );
    expect(groups.map((g) => g.ids)).toEqual([["a", "c"], ["b"]]);
  });
});

describe("boundsOf", () => {
  it("spans every point", () => {
    expect(boundsOf([])).toBeNull();
    expect(
      boundsOf([
        { lat: 40.7, lon: -74 },
        { lat: 40.8, lon: -73.9 },
      ]),
    ).toEqual([
      [-74, 40.7],
      [-73.9, 40.8],
    ]);
  });
});
