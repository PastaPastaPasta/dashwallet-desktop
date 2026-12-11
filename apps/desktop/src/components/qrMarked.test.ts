import jsQR from "jsqr";
import { describe, expect, it } from "vitest";
import type { QrMatrix } from "../api/generated/types";
import { markedMatrix, markSpan, withMarkCleared } from "./qr";

/** The code as a scanner sees it: 4-module quiet zone, `scale` pixels a module, and the mark's disc
 * drawn `disc` (dark: the worst case, a mark a camera reads as ink). */
function pixels(m: QrMatrix, scale: number, disc: "light" | "dark") {
  const side = (m.size + 8) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  const { from, to } = markSpan(m.size);
  const c = 4 + (from + to) / 2;
  const r = (to - from) / 2 - 0.4;
  for (let py = 0; py < side; py++)
    for (let px = 0; px < side; px++) {
      const x = Math.floor(px / scale) - 4;
      const y = Math.floor(py / scale) - 4;
      const inCode = x >= 0 && y >= 0 && x < m.size && y < m.size;
      let dark = inCode && m.modules[y * m.size + x];
      if (disc === "dark" && Math.hypot(px / scale - c, py / scale - c) <= r) dark = true;
      if (dark) data.fill(0, (py * side + px) * 4, (py * side + px) * 4 + 3);
    }
  return { data, side };
}

const TEXTS = [
  "dash:yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf",
  "dash:yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf?amount=1.5&label=Coffee%20for%20two&message=Thanks%21&user=alice",
  "tdash1zq0k8yv6m2e3x9n4c5w7a8s0d2f4g6h8j0k2l4m6n8p0q2r4s6t8u0v2w4x6y8z0a2c4e6g8j0m2",
  `dash:yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf?label=${"Café ".repeat(20)}`,
];

describe("the phone's marked QR code", () => {
  for (const text of TEXTS)
    for (const disc of ["light", "dark"] as const)
      it(`reads back with the mark ${disc}: ${text.slice(0, 32)}…`, () => {
        const m = withMarkCleared(markedMatrix(text));
        const { data, side } = pixels(m, 4, disc);
        expect(jsQR(data, side, side)?.data).toBe(text);
      });

  it("clears an odd square of about a fifth of the side, centred", () => {
    const m = markedMatrix(TEXTS[0]);
    const { from, to } = markSpan(m.size);
    expect((to - from) % 2).toBe(1);
    expect(from).toBe(m.size - to);
    expect(((to - from) / m.size) ** 2).toBeLessThan(0.06);
    const cleared = withMarkCleared(m);
    expect(cleared.modules[Math.floor(m.size / 2) * m.size + Math.floor(m.size / 2)]).toBe(false);
  });
});
