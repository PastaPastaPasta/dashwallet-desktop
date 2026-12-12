import { describe, expect, it } from "vitest";
import { boundsOf, groupPins, kmApart, nearOf } from "./cluster";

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

describe("nearOf", () => {
  const at = { lat: 40.75, lon: -73.99 };
  const p = (id: string, lat: number, lon: number) => ({ id, at: { lat, lon } });
  it("keeps what is within the radius and drops far places", () => {
    expect(nearOf([p("a", 40.76, -73.98), p("far", 34.05, -118.24)], at).map((x) => x.id)).toEqual(["a"]);
  });
  it("falls back to the nearest place when none is close", () => {
    expect(nearOf([p("la", 34.05, -118.24), p("chi", 41.88, -87.63)], at).map((x) => x.id)).toEqual(["chi"]);
    expect(nearOf([], at)).toEqual([]);
  });
  it("measures roughly in kilometres", () => {
    expect(kmApart({ lat: 40.7484, lon: -73.9857 }, { lat: 40.7128, lon: -74.006 })).toBeCloseTo(4.3, 0);
  });
});
