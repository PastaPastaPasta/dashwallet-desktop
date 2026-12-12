// Pins that would overlap on screen become one numbered pin; the selected place always keeps its own.

export interface ScreenPoint {
  id: string;
  x: number;
  y: number;
}

export interface PinGroup {
  ids: string[];
  x: number;
  y: number;
}

/** Greedy grouping in screen pixels: each point joins the first group whose centre is within
 * `radius`, else starts one. `keep` is never grouped. Input order decides ties, so a list sorted
 * nearest first keeps its nearest places as lone pins. */
export function groupPins(points: readonly ScreenPoint[], radius: number, keep: string | null = null): PinGroup[] {
  const groups: (PinGroup & { sx: number; sy: number })[] = [];
  const r2 = radius * radius;
  for (const p of points) {
    if (p.id === keep) {
      groups.push({ ids: [p.id], x: p.x, y: p.y, sx: p.x, sy: p.y });
      continue;
    }
    const near = groups.find((g) => g.ids[0] !== keep && (g.x - p.x) ** 2 + (g.y - p.y) ** 2 <= r2);
    if (!near) {
      groups.push({ ids: [p.id], x: p.x, y: p.y, sx: p.x, sy: p.y });
      continue;
    }
    near.ids.push(p.id);
    near.sx += p.x;
    near.sy += p.y;
    near.x = near.sx / near.ids.length;
    near.y = near.sy / near.ids.length;
  }
  return groups.map(({ ids, x, y }) => ({ ids, x, y }));
}

/** The box around points, in degrees, or null for none. */
export function boundsOf(points: readonly { lat: number; lon: number }[]): [[number, number], [number, number]] | null {
  if (points.length === 0) return null;
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const p of points) {
    w = Math.min(w, p.lon);
    e = Math.max(e, p.lon);
    s = Math.min(s, p.lat);
    n = Math.max(n, p.lat);
  }
  return [
    [w, s],
    [e, n],
  ];
}

/** Rough distance in kilometres, good enough to frame a view. */
export function kmApart(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const x = (b.lon - a.lon) * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = b.lat - a.lat;
  return Math.sqrt(x * x + y * y) * 111.32;
}

/** The points within `radiusKm` of `at`; else the nearest one, so the view always shows a place. */
export function nearOf<T extends { at: { lat: number; lon: number } }>(points: readonly T[], at: { lat: number; lon: number }, radiusKm = 25): T[] {
  if (points.length === 0) return [];
  const within = points.filter((p) => kmApart(at, p.at) <= radiusKm);
  if (within.length) return within;
  return [points.reduce((best, p) => (kmApart(at, p.at) < kmApart(at, best.at) ? p : best))];
}
