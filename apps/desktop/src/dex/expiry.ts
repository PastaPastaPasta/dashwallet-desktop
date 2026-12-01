/** A swap quote is live only while its provider-stated expiry (seconds) is still ahead. */
export function quoteLive(expiresAt: number | null | undefined, nowMs: number): boolean {
  return expiresAt != null && expiresAt * 1000 > nowMs;
}

/** ConfirmSheet refuses a Dash DEX sell whose quote has expired or never stated an expiry. */
export function swapQuoteRefused(draft: { dexSwap?: boolean; dexExpiresAt?: number | null }, nowMs: number): boolean {
  return draft.dexSwap === true && !quoteLive(draft.dexExpiresAt, nowMs);
}
