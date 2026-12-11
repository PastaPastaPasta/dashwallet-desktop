// A QR code drawn from dw-uri's module matrix (`qrMatrix`, level L): one SVG path, dark modules
// on a light square with the 4-module quiet zone scanners need, in either appearance. No centre
// badge: at level L it would break scanning (UX-SPEC §4.8). A phone draws `MarkedQrCode`
// instead: the same text at level H, which leaves room for the Dash mark in its centre.

import { useMemo } from "react";
import qrcode from "qrcode-generator";
import type { QrMatrix } from "../api/generated/types";

const QUIET = 4;

/** The dark modules as one path of 1×1 squares, offset by the quiet zone. */
export function qrPath(m: QrMatrix): string {
  let d = "";
  for (let y = 0; y < m.size; y++)
    for (let x = 0; x < m.size; x++) if (m.modules[y * m.size + x]) d += `M${x + QUIET} ${y + QUIET}h1v1h-1z`;
  return d;
}

export function QrCode({ matrix, size, label, testId }: { matrix: QrMatrix; size: number; label: string; testId?: string }) {
  const side = matrix.size + 2 * QUIET;
  return (
    <svg className="qr" width={size} height={size} viewBox={`0 0 ${side} ${side}`} role="img" aria-label={label} data-testid={testId} shapeRendering="crispEdges">
      <rect className="qr-light" width={side} height={side} />
      <path className="qr-dark" d={qrPath(matrix)} />
    </svg>
  );
}

export function QrPlaceholder({ size, label, testId, showLabel = false }: { size: number; label: string; testId?: string; showLabel?: boolean }) {
  return (
    <div className={showLabel ? "qr-placeholder qr-placeholder-labeled" : "qr-placeholder"} style={{ width: size, height: size }} role="status" data-testid={testId}>
      {showLabel ? (
        <>
          <span className="spinner" aria-hidden="true" />
          <span className="qr-placeholder-label">{label}</span>
        </>
      ) : (
        <span className="sr-only">{label}</span>
      )}
    </div>
  );
}

/** `text` at error correction level H (30% of the code may be lost), its UTF-8 bytes in byte mode,
 * as payment links are read. */
export function markedMatrix(text: string): QrMatrix {
  const q = qrcode(0, "H");
  q.addData(String.fromCharCode(...new TextEncoder().encode(text)), "Byte");
  q.make();
  const size = q.getModuleCount();
  const modules: boolean[] = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) modules.push(q.isDark(y, x));
  return { size, modules };
}

/** The modules a centred mark covers: an odd square near a fifth of the side, about 4% of the
 * code, well inside what level H restores. */
export function markSpan(size: number): { from: number; to: number } {
  const span = Math.max(5, Math.round(size * 0.2) | 1);
  const from = (size - span) / 2;
  return { from, to: from + span };
}

/** The matrix with the mark's square left light. */
export function withMarkCleared(m: QrMatrix): QrMatrix {
  const { from, to } = markSpan(m.size);
  return {
    size: m.size,
    modules: m.modules.map((dark, i) => {
      const x = i % m.size;
      const y = Math.floor(i / m.size);
      return dark && !(x >= from && x < to && y >= from && y < to);
    }),
  };
}

/** A payment code for another phone's camera: level H, the Dash mark in its centre, dark on white
 * in either appearance. */
export function MarkedQrCode({ text, label, testId }: { text: string; label: string; testId?: string }) {
  const { matrix, path } = useMemo(() => {
    const m = withMarkCleared(markedMatrix(text));
    return { matrix: m, path: qrPath(m) };
  }, [text]);
  const side = matrix.size + 2 * QUIET;
  const { from, to } = markSpan(matrix.size);
  const c = QUIET + (from + to) / 2;
  const r = (to - from) / 2 - 0.4;
  // The Dash "D" on a 32-unit square, scaled to the mark.
  const k = (2 * r) / 32;
  return (
    <svg className="qr qr-marked" viewBox={`0 0 ${side} ${side}`} role="img" aria-label={label} data-testid={testId}>
      <rect className="qr-light" width={side} height={side} />
      <path className="qr-dark" d={path} shapeRendering="crispEdges" />
      <g className="qr-mark" aria-hidden="true">
        <circle cx={c} cy={c} r={r} className="qr-mark-disc" />
        <path
          transform={`translate(${c - r} ${c - r}) scale(${k})`}
          className="qr-mark-d"
          d="M12.6 9.5h7.6c3.2 0 5 1.8 4.4 5l-.6 3c-.6 3.2-3.2 5-6.4 5h-7.6l.8-3.4h6.4c1.6 0 2.7-.8 3-2.3l.3-1.6c.3-1.5-.4-2.3-2-2.3h-6.7l.8-3.4zM7.4 14.5h6.2l-.7 3H6.7l.7-3z"
        />
      </g>
    </svg>
  );
}
