// A Sell swap's reviewed quote and its one deposit. Review pins the quote it opened with: the
// confirm sheet, the signed deposit and the saved order all come from that pin, and a quote
// fetched later never replaces it. Once the deposit is broadcast, nothing pays it again,
// whatever happens to the order record.

import type { Backend } from "../api/backend";
import type { AppError, BroadcastOutcome, DexAsset, DexQuote, DexRecordSellInput } from "../api/generated/types";
import { refusedWhileLocked } from "../api/lockGate";
import { firstBroadcastNotSent } from "../screens/pay/model";
import { sameAssetId } from "./picker";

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
  if (!quote || !asset || quote.direction !== "sell" || !sameAssetId(quote.assetId, asset.id)) return null;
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
export const SWAP_DRAFT_CLOSED: AppError = { code: "send.cancelled", message: "The swap draft is not ready.", data: null };

/** Quotes whose deposit this window broadcast or is broadcasting. */
const sentQuotes = new Set<string>();

/** `inFlight`: its broadcast has not answered yet. */
export type UnsettledSell = Extract<SellMode, { kind: "sent" }> & { inFlight: boolean };

/** Per wallet, by txid: deposits handed to the broadcast, or sent, with no order record and not yet
 * read. Swap shows the oldest in place of its portal, whatever page sent it (a lock or a
 * navigation unmounts that page while the broadcast runs on). */
const unsettled = new Map<string, readonly UnsettledSell[]>();
const pending = new Map<string, SellDeposit>();
const listeners = new Set<() => void>();

function keepUnsettled(walletId: string, update: (list: readonly UnsettledSell[]) => readonly UnsettledSell[]) {
  const list = update(unsettled.get(walletId) ?? []);
  if (list.length > 0) unsettled.set(walletId, list);
  else unsettled.delete(walletId);
  listeners.forEach((l) => l());
}

const putUnsettled = (walletId: string, entry: UnsettledSell) =>
  keepUnsettled(walletId, (list) => {
    const i = list.findIndex((e) => e.txid === entry.txid);
    return i < 0 ? [...list, entry] : list.map((e, j) => (j === i ? entry : e));
  });

const dropUnsettled = (walletId: string, txid: string) => keepUnsettled(walletId, (list) => list.filter((e) => e.txid !== txid));

export const subscribeSellDeposits = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const sellDepositPending = (walletId: string): boolean => pending.has(walletId);

/** The oldest deposit of `walletId` Swap must show before it offers another swap. */
export const unsettledSell = (walletId: string): UnsettledSell | null => unsettled.get(walletId)?.[0] ?? null;

/** The page of the deposit `txid` was read. */
export const acknowledgeSell = (walletId: string, txid: string) => dropUnsettled(walletId, txid);

/** The deposit of one reviewed quote: broadcast once at most, its order saved from that quote. */
export class SellDeposit {
  readonly key: string;
  #sent: SellSent | null = null;
  #lifetime: symbol | null = null;
  #draft: Promise<number> | null = null;
  #queue: Promise<unknown> = Promise.resolve();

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

  get active(): boolean {
    return this.#lifetime !== null;
  }

  activate(): void {
    this.#lifetime = Symbol();
  }

  beginPayment(): boolean {
    if (!this.active || pending.has(this.walletId) || unsettledSell(this.walletId)) return false;
    pending.set(this.walletId, this);
    listeners.forEach((l) => l());
    return true;
  }

  finishPayment(): void {
    if (pending.get(this.walletId) !== this) return;
    pending.delete(this.walletId);
    listeners.forEach((l) => l());
  }

  retire(): Promise<number> | null {
    this.#lifetime = null;
    const pending = this.#draft;
    this.#draft = null;
    return pending;
  }

  withDraft<T>(
    create: (reviewed: ReviewedSell) => Promise<number>,
    locked: () => boolean,
    job: (handle: number) => Promise<T>,
  ): Promise<T> {
    const lifetime = this.#lifetime;
    if (!lifetime) return Promise.reject(SWAP_DRAFT_CLOSED);
    const checkActive = () => {
      if (this.#lifetime !== lifetime || locked()) throw SWAP_DRAFT_CLOSED;
    };
    const run = this.#queue.then(async () => {
      checkActive();
      this.refuseIfSent();
      const pending = this.#draft ??= create(this.reviewed);
      const handle = await pending.catch((e: unknown) => {
        if (this.#draft === pending) this.#draft = null;
        throw e;
      });
      checkActive();
      return job(handle);
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Refuses signing once this quote's deposit was broadcast or is being broadcast. */
  refuseIfSent(): void {
    if (this.#sent || sentQuotes.has(this.key)) throw ALREADY_SENT;
  }

  /** `txid`: the prepared transaction's. `retry`: the same prepared transaction again, after an
   * unknown outcome. */
  async broadcast(draft: number, prepared: number, txid: string, retry = false): Promise<BroadcastOutcome> {
    if (this.#sent || (!retry && sentQuotes.has(this.key))) throw ALREADY_SENT;
    if (!txid) throw { code: "invalid_argument", message: "The swap deposit names no transaction.", data: null } satisfies AppError;
    sentQuotes.add(this.key);
    putUnsettled(this.walletId, { kind: "sent", txid, known: false, inFlight: true });
    let outcome: BroadcastOutcome;
    try {
      outcome = await this.api.dexSellBroadcast(draft, prepared);
    } catch (e) {
      if (!retry && notSent(e)) {
        sentQuotes.delete(this.key);
        dropUnsettled(this.walletId, txid);
      } else putUnsettled(this.walletId, { kind: "sent", txid, known: false, inFlight: false });
      throw e;
    }
    this.#sent = { txid: outcome.txid, orderId: null };
    if (outcome.txid !== txid) dropUnsettled(this.walletId, txid);
    putUnsettled(this.walletId, { kind: "sent", txid: outcome.txid, known: true, inFlight: false });
    try {
      const order = await this.api.dexRecordSellOrder(this.walletId, recordInput(this.reviewed, outcome.txid));
      this.#sent = { txid: outcome.txid, orderId: order.id };
      dropUnsettled(this.walletId, outcome.txid);
    } catch {
      // Sent all the same: the flow says the record is missing and offers no second payment.
    }
    this.onSent(this.#sent);
    return outcome;
  }
}

/** A first broadcast's refusal after which the transaction never reached the network: what Pay's
 * result sheet reports as not sent, or the window locked before the broadcast was asked. */
function notSent(e: unknown): boolean {
  return firstBroadcastNotSent(e) || refusedWhileLocked(e);
}
