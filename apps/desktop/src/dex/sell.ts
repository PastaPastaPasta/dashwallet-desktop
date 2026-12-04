// A Sell swap's reviewed quote and its one deposit. Review pins the quote it opened with: the
// confirm sheet, the signed deposit and the saved order all come from that pin, and a quote
// fetched later never replaces it. Once the deposit is broadcast, nothing pays it again,
// whatever happens to the order record.

import type { Backend } from "../api/backend";
import type { AppError } from "../api/generated/AppError";
import type { BroadcastOutcome } from "../api/generated/BroadcastOutcome";
import type { DexAsset } from "../api/generated/DexAsset";
import type { DexQuote } from "../api/generated/DexQuote";
import type { DexRecordSellInput } from "../api/generated/DexRecordSellInput";

export function dashStringToDuffs(text: string): number | null {
  const s = text.trim();
  if (!/^\d+(?:\.\d{0,8})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const padded = (frac + "00000000").slice(0, 8);
  const val = Number(whole) * 100_000_000 + Number(padded);
  return Number.isSafeInteger(val) && val > 0 ? val : null;
}

export interface ReviewedSell {
  /** What Review shows. */
  quote: DexQuote;
  depositAddress: string;
  amountDuffs: number;
  memo: string | null;
  expiresAt: number;
  toAddress: string;
  assetId: string;
  symbol: string;
  chain: string;
}

/** The quote Review opened with, or `null` when it cannot be paid as shown. */
export function reviewSell(quote: DexQuote | null | undefined, asset: DexAsset | null, toAddress: string): ReviewedSell | null {
  if (!quote || !asset || quote.direction !== "sell" || quote.assetId.toUpperCase() !== asset.id.toUpperCase()) return null;
  const amountDuffs = dashStringToDuffs(quote.fromAmount);
  const depositAddress = quote.depositAddress?.trim();
  if (!depositAddress || amountDuffs === null || quote.expiresAt === null) return null;
  return {
    quote,
    depositAddress,
    amountDuffs,
    memo: quote.depositMemo?.trim() || null,
    expiresAt: quote.expiresAt,
    toAddress: toAddress.trim(),
    assetId: asset.id,
    symbol: asset.symbol,
    chain: asset.chain,
  };
}

/** The quote to show and sign: the pinned one; a fresh quote pins only when none is. */
export function pinReviewed(pinned: ReviewedSell | null, fresh: DexQuote | null | undefined, asset: DexAsset | null, toAddress: string): ReviewedSell | null {
  return pinned ?? reviewSell(fresh, asset, toAddress);
}

export function sellKey(r: ReviewedSell): string {
  return [r.depositAddress, r.amountDuffs, r.memo ?? "", r.expiresAt].join("\n");
}

export function recordInput(r: ReviewedSell, txid: string): DexRecordSellInput {
  return {
    provider: r.quote.provider,
    assetId: r.assetId,
    symbol: r.symbol,
    chain: r.chain,
    fromAmount: r.quote.fromAmount,
    expectedToAmount: r.quote.expectedToAmount,
    toAddress: r.toAddress,
    depositAddress: r.depositAddress,
    depositMemo: r.memo,
    dashTxid: txid,
    expiresAt: r.expiresAt,
  };
}

/** A broadcast deposit: `orderId` is `null` when its order record could not be saved. */
export type SellSent = { txid: string; orderId: string | null };

/** `known`: the deposit reached the network; otherwise it may have. */
export type SellMode = { kind: "order"; orderId: string } | { kind: "sent"; txid: string; known: boolean };

/** Where the flow goes once the deposit was sent: never back to Review. */
export function modeAfterSend(sent: SellSent): SellMode {
  return sent.orderId ? { kind: "order", orderId: sent.orderId } : { kind: "sent", txid: sent.txid, known: true };
}

/** What a closed result sheet reported for the deposit. */
export type SellResult = { kind: "sent" | "unknown"; txid: string } | { kind: "failed" };

/** Where the flow goes when the result sheet closes: back to Review (`null`) only when the deposit
 * never left. One that may have reached the network leaves Review, so no new quote is paid. */
export function modeAfterResult(sent: SellSent | null, result: SellResult): SellMode | null {
  if (sent) return modeAfterSend(sent);
  if (result.kind === "failed") return null;
  return { kind: "sent", txid: result.txid, known: result.kind === "sent" };
}

const ALREADY_SENT: AppError = { code: "send.cancelled", message: "This swap was already sent. Its deposit address must not be paid again.", data: null };

/** Quotes whose deposit this window broadcast or is broadcasting. */
const sentQuotes = new Set<string>();

/** Per wallet, the last deposit that went, or may have, with no order record: Swap opens on it
 * until it is acknowledged, even when the page that sent it went (a lock, a navigation). */
const unsettled = new Map<string, Extract<SellMode, { kind: "sent" }>>();

export const unsettledSell = (walletId: string): Extract<SellMode, { kind: "sent" }> | null => unsettled.get(walletId) ?? null;

/** The deposit's page was read: Swap no longer opens on it. */
export const acknowledgeSell = (walletId: string) => void unsettled.delete(walletId);

/** The deposit of one reviewed quote: broadcast once at most, its order saved from that quote. */
export class SellDeposit {
  readonly key: string;
  #sent: SellSent | null = null;

  constructor(
    private readonly api: Pick<Backend, "dexSellBroadcast" | "dexRecordSellOrder">,
    private readonly walletId: string,
    readonly reviewed: ReviewedSell,
    private readonly onSent: (sent: SellSent) => void,
  ) {
    this.key = sellKey(reviewed);
  }

  get sent(): SellSent | null {
    return this.#sent;
  }

  /** Refuses signing once this quote's deposit was broadcast or is being broadcast. */
  refuseIfSent(): void {
    if (this.#sent || sentQuotes.has(this.key)) throw ALREADY_SENT;
  }

  /** `txid`: the prepared transaction's. `retry`: the same prepared transaction again, after an
   * unknown outcome. */
  async broadcast(draft: number, prepared: number, txid: string, retry = false): Promise<BroadcastOutcome> {
    if (this.#sent || (!retry && sentQuotes.has(this.key))) throw ALREADY_SENT;
    sentQuotes.add(this.key);
    let outcome: BroadcastOutcome;
    try {
      outcome = await this.api.dexSellBroadcast(draft, prepared);
    } catch (e) {
      if (retry || !isReleased(e)) unsettled.set(this.walletId, { kind: "sent", txid, known: false });
      else sentQuotes.delete(this.key);
      throw e;
    }
    this.#sent = { txid: outcome.txid, orderId: null };
    unsettled.set(this.walletId, { kind: "sent", txid: outcome.txid, known: true });
    try {
      const order = await this.api.dexRecordSellOrder(this.walletId, recordInput(this.reviewed, outcome.txid));
      this.#sent = { txid: outcome.txid, orderId: order.id };
      unsettled.delete(this.walletId);
    } catch {
      // Sent all the same: the flow says the record is missing and offers no second payment.
    }
    this.onSent(this.#sent);
    return outcome;
  }
}

/** A refusal after which the transaction never reached the network. */
function isReleased(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "send.no_peers" || code === "send.broadcast_rejected" || code === "send.cancelled";
}
