import { describe, expect, it, vi } from "vitest";
import type { DexAsset, DexOrder, DexQuote, DexRecordSellInput } from "../api/generated/types";
import { acknowledgeSell, modeAfterResult, modeAfterSend, pinReviewed, reviewSell, SellDeposit, unsettledSell, type SellSent } from "./sell";

const DEST = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const TXID = "ab".repeat(32);

const BTC = { id: "BTC.BTC", symbol: "BTC", chain: "BTC" } as DexAsset;

let seq = 0;
function quote(over: Partial<DexQuote> = {}): DexQuote {
  seq += 1;
  return {
    direction: "sell",
    provider: "maya",
    assetId: "BTC.BTC",
    fromAmount: "1.5",
    expectedToAmount: "0.0005",
    minToAmount: "0.000495",
    estimatedSeconds: 120,
    feeSummary: null,
    requiresMemo: true,
    depositAddress: `XvaultAddress${seq}`,
    depositMemo: `=:b:${DEST}:49500/1/0`,
    expiresAt: 2_000_000_000 + seq,
    orderId: null,
    ...over,
  };
}

function api(record: (input: DexRecordSellInput) => Promise<DexOrder>) {
  return {
    dexSellBroadcast: vi.fn(async () => ({ txid: TXID })),
    dexRecordSellOrder: vi.fn(async (_: string, input: DexRecordSellInput) => record(input)),
  };
}

const saved = async (input: DexRecordSellInput) => ({ id: input.dashTxid }) as DexOrder;

function refusal(run: () => unknown): unknown {
  try {
    run();
  } catch (e) {
    return e;
  }
  return null;
}

describe("a Sell swap's deposit", () => {
  it("retires both the estimate awaiting a draft and the one queued behind it", async () => {
    const deposit = new SellDeposit(api(saved), "w", reviewSell(quote(), BTC, DEST)!, () => undefined);
    let opened!: (handle: number) => void;
    const opening = new Promise<number>((resolve) => { opened = resolve; });
    const create = vi.fn(async () => 8).mockReturnValueOnce(opening);
    const estimate = vi.fn(async (handle: number) => handle);
    const unlocked = () => false;

    deposit.activate();
    const awaitingDraft = deposit.withDraft(create, unlocked, estimate);
    await Promise.resolve();
    expect(create).toHaveBeenCalledTimes(1);
    const queued = deposit.withDraft(create, unlocked, estimate);

    const retiredDraft = deposit.retire();
    deposit.activate();
    const next = deposit.withDraft(create, unlocked, estimate);
    opened(7);

    await expect(retiredDraft).resolves.toBe(7);
    await expect(awaitingDraft).rejects.toMatchObject({ code: "send.cancelled" });
    await expect(queued).rejects.toMatchObject({ code: "send.cancelled" });
    await expect(next).resolves.toBe(8);
    expect(create).toHaveBeenCalledTimes(2);
    expect(estimate).toHaveBeenCalledExactlyOnceWith(8);
  });

  it("leaves Review once broadcast when its order record fails to save, and never pays again", async () => {
    const reviewed = reviewSell(quote(), BTC, DEST)!;
    const b = api(async () => {
      throw { code: "invalid_argument", message: "Could not read or save Dash DEX orders.", data: null };
    });
    const sent: SellSent[] = [];
    const deposit = new SellDeposit(b, "w", reviewed, (s) => sent.push(s));

    await expect(deposit.broadcast(1, 2, TXID)).resolves.toEqual({ txid: TXID });
    expect(sent).toEqual([{ txid: TXID, orderId: null }]);
    expect(modeAfterSend(sent[0])).toEqual({ kind: "sent", txid: TXID, known: true });

    expect(refusal(() => deposit.refuseIfSent())).toMatchObject({ message: expect.stringContaining("already sent") });
    await expect(deposit.broadcast(1, 3, TXID)).rejects.toMatchObject({ message: expect.stringContaining("already sent") });
    const remounted = new SellDeposit(b, "w", reviewed, () => undefined);
    expect(refusal(() => remounted.refuseIfSent())).not.toBeNull();
    await expect(remounted.broadcast(4, 5, TXID)).rejects.toMatchObject({ message: expect.stringContaining("already sent") });
    expect(b.dexSellBroadcast).toHaveBeenCalledTimes(1);
  });

  it("opens the saved order when the record is saved", async () => {
    const sent: SellSent[] = [];
    await new SellDeposit(api(saved), "w", reviewSell(quote(), BTC, DEST)!, (s) => sent.push(s)).broadcast(1, 2, TXID);
    expect(sent).toEqual([{ txid: TXID, orderId: TXID }]);
    expect(modeAfterSend(sent[0])).toEqual({ kind: "order", orderId: TXID });
  });

  it("keeps every deposit handed to the broadcast for its wallet until it is read, whatever page sent it", async () => {
    const W = "w-unsettled";
    const OTHER = "ef".repeat(32);
    const b = api(saved);
    let answer!: (e: unknown) => void;
    b.dexSellBroadcast.mockImplementationOnce(() => new Promise((_, reject) => (answer = reject)));
    const deposit = new SellDeposit(b, W, reviewSell(quote(), BTC, DEST)!, () => undefined);
    const first = deposit.broadcast(1, 2, TXID);
    expect(unsettledSell(W), "kept before the network answers").toEqual({ kind: "sent", txid: TXID, known: false, inFlight: true });
    expect(unsettledSell("w-other")).toBeNull();
    answer({ code: "send.broadcast_unknown", message: "No answer.", data: null });
    await expect(first).rejects.toMatchObject({ code: "send.broadcast_unknown" });
    expect(unsettledSell(W)).toEqual({ kind: "sent", txid: TXID, known: false, inFlight: false });

    // A second deposit, recorded, leaves the first one standing.
    const second = api(saved);
    second.dexSellBroadcast.mockResolvedValueOnce({ txid: OTHER });
    await new SellDeposit(second, W, reviewSell(quote(), BTC, DEST)!, () => undefined).broadcast(1, 3, OTHER);
    expect(unsettledSell(W)).toEqual({ kind: "sent", txid: TXID, known: false, inFlight: false });

    // Reading another txid's page does not clear it; the retry that records it does.
    acknowledgeSell(W, OTHER);
    expect(unsettledSell(W)?.txid).toBe(TXID);
    await deposit.broadcast(1, 2, TXID, true);
    expect(unsettledSell(W), "a recorded order is listed under Recent swaps").toBeNull();

    const unrecorded = api(async () => {
      throw { code: "invalid_argument", message: "Could not read or save Dash DEX orders.", data: null };
    });
    await new SellDeposit(unrecorded, W, reviewSell(quote(), BTC, DEST)!, () => undefined).broadcast(1, 2, TXID);
    expect(unsettledSell(W)).toEqual({ kind: "sent", txid: TXID, known: true, inFlight: false });
    acknowledgeSell(W, TXID);
    expect(unsettledSell(W)).toBeNull();

    const refused = api(saved);
    refused.dexSellBroadcast.mockRejectedValueOnce({ code: "send.no_peers", message: "No peers.", data: null });
    await expect(new SellDeposit(refused, W, reviewSell(quote(), BTC, DEST)!, () => undefined).broadcast(1, 2, TXID)).rejects.toMatchObject({ code: "send.no_peers" });
    expect(unsettledSell(W), "a deposit that never left is not kept").toBeNull();

    await expect(new SellDeposit(api(saved), W, reviewSell(quote(), BTC, DEST)!, () => undefined).broadcast(1, 2, "")).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("keeps nothing for a first broadcast Pay's result sheet reports as not sent", async () => {
    const W = "w-not-sent";
    for (const code of ["send.no_peers", "send.broadcast_rejected", "send.cancelled", "send.prepared_tx_spent", "storage", "app.unknown_handle", "send.held_until_restart"]) {
      const b = api(saved);
      b.dexSellBroadcast.mockRejectedValueOnce({ code, message: code, data: null });
      const deposit = new SellDeposit(b, W, reviewSell(quote(), BTC, DEST)!, () => undefined);
      await expect(deposit.broadcast(1, 2, TXID)).rejects.toMatchObject({ code });
      expect(unsettledSell(W), code).toBeNull();
      expect(refusal(() => deposit.refuseIfSent()), `${code}: the quote may be paid again`).toBeNull();
    }
    const b = api(saved);
    b.dexSellBroadcast.mockRejectedValueOnce({ code: "send.broadcast_unknown", message: "No answer.", data: null });
    await expect(new SellDeposit(b, W, reviewSell(quote(), BTC, DEST)!, () => undefined).broadcast(1, 2, TXID)).rejects.toMatchObject({ code: "send.broadcast_unknown" });
    expect(unsettledSell(W)).toEqual({ kind: "sent", txid: TXID, known: false, inFlight: false });
    acknowledgeSell(W, TXID);
  });

  it("leaves Review when the result sheet closes on a deposit that may have reached the network", () => {
    expect(modeAfterResult(null, { kind: "unknown", txid: TXID })).toEqual({ kind: "sent", txid: TXID, known: false });
    expect(modeAfterResult(null, { kind: "sent", txid: TXID })).toEqual({ kind: "sent", txid: TXID, known: true });
    expect(modeAfterResult({ txid: TXID, orderId: TXID }, { kind: "unknown", txid: TXID })).toEqual({ kind: "order", orderId: TXID });
    expect(modeAfterResult(null, { kind: "failed" }), "a deposit that never left keeps Review").toBeNull();
  });

  it("may retry the same transaction after an unknown outcome, and is free again after a refusal that sent nothing", async () => {
    const reviewed = reviewSell(quote(), BTC, DEST)!;
    const b = api(saved);
    b.dexSellBroadcast.mockRejectedValueOnce({ code: "send.broadcast_unknown", message: "No answer.", data: null });
    const deposit = new SellDeposit(b, "w", reviewed, () => undefined);
    await expect(deposit.broadcast(1, 2, TXID)).rejects.toMatchObject({ code: "send.broadcast_unknown" });
    expect(refusal(() => deposit.refuseIfSent())).not.toBeNull();
    await expect(deposit.broadcast(1, 2, TXID, true)).resolves.toEqual({ txid: TXID });

    const other = new SellDeposit(b, "w", reviewSell(quote(), BTC, DEST)!, () => undefined);
    b.dexSellBroadcast.mockRejectedValueOnce({ code: "send.no_peers", message: "No peers.", data: null });
    await expect(other.broadcast(1, 3, TXID)).rejects.toMatchObject({ code: "send.no_peers" });
    expect(refusal(() => other.refuseIfSent())).toBeNull();
  });

  it("signs and saves the quote Review opened with, not one fetched while it was open", async () => {
    const shown = quote();
    const refetched = quote({ expectedToAmount: "0.0004", minToAmount: "0.000396", depositMemo: `=:b:${DEST}:39600/1/0` });
    const pinned = pinReviewed(null, shown, BTC, DEST);
    const afterRefetch = pinReviewed(pinned, refetched, BTC, DEST);
    expect(afterRefetch).toBe(pinned);
    expect(afterRefetch).toMatchObject({
      depositAddress: shown.depositAddress,
      amountDuffs: 150_000_000,
      memo: shown.depositMemo,
      expiresAt: shown.expiresAt,
      toAddress: DEST,
    });

    const b = api(saved);
    await new SellDeposit(b, "w", afterRefetch!, () => undefined).broadcast(1, 2, TXID);
    expect(b.dexRecordSellOrder).toHaveBeenCalledWith("w", {
      provider: "maya",
      assetId: "BTC.BTC",
      symbol: "BTC",
      chain: "BTC",
      fromAmount: "1.5",
      expectedToAmount: shown.expectedToAmount,
      toAddress: DEST,
      depositAddress: shown.depositAddress,
      depositMemo: shown.depositMemo,
      dashTxid: TXID,
      expiresAt: shown.expiresAt,
    });
  });

  it("pins nothing that cannot be paid as shown", () => {
    expect(reviewSell(quote({ depositAddress: null }), BTC, DEST)).toBeNull();
    expect(reviewSell(quote({ expiresAt: null }), BTC, DEST)).toBeNull();
    expect(reviewSell(quote({ assetId: "ETH.ETH" }), BTC, DEST)).toBeNull();
    expect(reviewSell(quote({ direction: "buy" }), BTC, DEST)).toBeNull();
    expect(reviewSell(quote({ fromAmount: "1.123456789" }), BTC, DEST)).toBeNull();
    expect(reviewSell(undefined, BTC, DEST)).toBeNull();
  });
});
