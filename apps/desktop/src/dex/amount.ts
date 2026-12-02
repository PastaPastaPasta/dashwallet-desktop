const POSITIVE_DECIMAL_RE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
const DASH_DECIMAL_RE = /^(?:\d+(?:\.\d{0,8})?|\.\d{1,8})$/;

export function normalizeDecimalInput(text: string): string | null {
  const s = text.trim();
  if (!POSITIVE_DECIMAL_RE.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  const withLeadingZero = s.startsWith(".") ? `0${s}` : s;
  return withLeadingZero.endsWith(".") ? withLeadingZero.slice(0, -1) : withLeadingZero;
}

export function dashStringToDuffs(text: string): number | null {
  const s = text.trim();
  if (!DASH_DECIMAL_RE.test(s)) return null;
  const [whole = "", frac = ""] = s.split(".");
  const padded = (frac + "00000000").slice(0, 8);
  const val = Number(whole || "0") * 100_000_000 + Number(padded);
  return Number.isSafeInteger(val) && val > 0 ? val : null;
}
