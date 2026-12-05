import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../onboarding/model", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../onboarding/model")>();
  return { ...actual, useModel: <M,>(model: M) => model };
});
import type { Backend } from "../api/backend";
import type { NetworkInfo } from "../api/generated/NetworkInfo";
import type { TxRow } from "../api/generated/TxRow";
import type { PlatformActivity } from "../api/generated/PlatformActivity";
import type { ShieldedActivity } from "../api/generated/ShieldedActivity";
import type { ShieldedStatus } from "../api/generated/ShieldedStatus";
import { BackendContext, keys } from "../api/queries";
import { SourceDetailSheet } from "../screens/SourceDetailSheet";
import { activityRowTitle, decorateActivityRow, dedupeCoreWithdrawals, filterExtra, findSourceRecord, heldActivities, isMayLandRow, isReplacedRow, isSettledUnknownRow, mergeActivity, pairedExtra, pendingShieldDispatches, platformRow, rowSource, settledUnknownText, shieldedRow, SourceRowText, sourceRowTitle, withShieldedLegs } from "./sourceRows";
import { creditsToDuffs } from "../api/pending";
import { TxTitle, txTitle } from "../format/tx";

const act = (id: string, over: Partial<PlatformActivity> = {}): PlatformActivity => ({
  id,
  kind: "incoming",
  state: "done",
  credits: "30000000000",
  address: "tdash1abc",
  to: null,
  expectedDuffs: null,
  feeCredits: null,
  at: 1000,
  mayLand: false,
  estimated: false,
  ...over,
});

const shield = (id: string, over: Partial<ShieldedActivity> = {}): ShieldedActivity => ({
  id,
  kind: "received",
  direction: "in",
  credits: "50000000000",
  feeCredits: null,
  counterparty: null,
  memo: "Lunch",
  blockHeight: 12,
  status: "confirmed",
  createdAt: 1000,
  ...over,
});

const core = (txid: string, timestamp: number, amount = 5): TxRow => ({
  txid,
  recordIndex: 0,
  txType: "recvWithAddress",
  category: "received",
  status: { kind: "confirmed", confirmations: 6, instantLocked: false, chainLocked: true, maturesIn: null },
  timestamp,
  blockHeight: 1,
  amount,
  fee: null,
  address: null,
  label: null,
  countsTowardBalance: true,
  involvesWatchOnly: false,
});

const ids = (rows: TxRow[]) => rows.map((r) => r.txid);

describe("pending transfer labels", () => {
  it.each([
    ["broadcast", "Sent"],
    ["queued", "Sending…"],
    ["preparing", "Sending…"],
  ] as const)("labels a %s move %s and keeps its pending marker", (pendingDispatch, label) => {
    const platform = { ...act("p", { kind: "moveToCore", state: "pending" }), pendingDispatch };
    const shielded = { ...shield("s", { kind: "withdrawal", status: "pending", direction: "selfTransfer" }), pendingDispatch };
    for (const row of [platformRow(platform), shieldedRow(shielded)]) {
      expect(activityRowTitle(row)).toBe(label);
      expect(row.status.kind).toBe("unconfirmed");
    }
  });

  it("uses the failed row after a pending withdrawal is released", () => {
    const failed = { ...shield("s", { kind: "withdrawal", status: "failed", direction: "selfTransfer", refusal: "released" }), pendingDispatch: "broadcast" as const };
    const row = shieldedRow(failed);
    expect(activityRowTitle(row)).toBe(SourceRowText.moveToCore);
    expect(row.status.kind).toBe("notAccepted");
  });

  it("decorates Core assetLock rows from pendingShields and ignores stale locks when the status read erred", () => {
    const lockTxid = "ab".repeat(32);
    const queuedTxid = "cd".repeat(32);
    const assetLock = (txid: string, statusKind: TxRow["status"]["kind"] = "unconfirmed"): TxRow => ({
      ...core(txid, 100),
      txType: "assetLock",
      status: { kind: statusKind, confirmations: 0, instantLocked: false, chainLocked: false, maturesIn: null },
    });
    const status = {
      pendingShields: [
        { txid: lockTxid, duffs: 1_000_000, proved: true, pendingDispatch: "broadcast" as const, consumptionUnknown: false },
        { txid: queuedTxid, duffs: 2_000_000, proved: false, pendingDispatch: "queued" as const, consumptionUnknown: false },
      ],
    } as unknown as ShieldedStatus;

    const okMap = pendingShieldDispatches(status, false);
    expect(decorateActivityRow(assetLock(lockTxid), okMap)).toEqual({ title: "Sent", note: "Pending" });
    expect(decorateActivityRow(assetLock(queuedTxid), okMap)).toEqual({ title: "Sending…", note: "Pending" });
    // A problem status never reads as Sent.
    expect(decorateActivityRow(assetLock(lockTxid, "notAccepted"), okMap)).toEqual({});
    // An errored status read drops stale cached pendingShields so it cannot keep showing Sent.
    const errMap = pendingShieldDispatches(status, true);
    expect(errMap.size).toBe(0);
    expect(decorateActivityRow(assetLock(lockTxid), errMap)).toEqual({});
    // A settled shield asset lock carries the Shielded tag.
    expect(decorateActivityRow({ ...assetLock(lockTxid, "confirmed"), purpose: { kind: "shield" } }, errMap)).toEqual({ tag: "Shielded" });
    // A Core Unshield payout carries the Shielded tag.
    expect(decorateActivityRow({ ...assetLock("unshield1", "confirmed"), txType: "platformTransfer", amount: 99_999_810, label: "Unshield" }, errMap)).toEqual({ tag: "Shielded" });
    // A Core receive matching a completed Buy swap carries the Swap title, asset icon, and Swap tag.
    const buyOrder = {
      id: "ord-swap",
      direction: "buy" as const,
      provider: "near" as const,
      assetId: "USDC.ARB",
      symbol: "USDC",
      chain: "ARB",
      fromAmount: "25",
      expectedToAmount: "0.8145",
      actualToAmount: "0.8145",
      toAddress: "Xaddr",
      refundAddress: "0xrefund",
      depositAddress: "0xdep",
      depositMemo: null,
      dashTxid: "abc123",
      outboundTxHash: null,
      explorerUrl: null,
      refundReason: null,
      status: "completed" as const,
      createdAt: 1000,
      expiresAt: 2800,
      updatedAt: 1010,
    };
    const receiveRow = { ...assetLock("ABC123", "confirmed"), txType: "recvWithAddress" as const, category: "received" as const, amount: 81_450_000 };
    const swapMap = new Map([["abc123", buyOrder]]);
    const decorated = decorateActivityRow(receiveRow, errMap, swapMap);
    expect(decorated.title).toBe("Swapped 25 USDC → DASH");
    expect(decorated.tag).toBe("Swap");
    expect(decorated.leading).toBeDefined();
    // Respects a custom user label while keeping the Swap icon and tag.
    const labeled = decorateActivityRow({ ...receiveRow, label: "My swap" }, errMap, swapMap);
    expect(labeled.title).toBeUndefined();
    expect(labeled.tag).toBe("Swap");
  });

  it("titles SourceDetailSheet as Sent or Sending… while pending, and past-tense once done", () => {
    const network: NetworkInfo = { kind: "testnet", dirName: "testnet", unitName: "tDASH" };
    const renderDetail = (record: PlatformActivity) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      client.setQueryData(keys.platformActivity("w1"), [record]);
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(BackendContext.Provider, { value: { locale: "en-US" } as Backend }, createElement(SourceDetailSheet, { walletId: "w1", txid: `platform:moveToCore:${record.id}`, network })),
        ),
      );
    };

    const broadcastHtml = renderDetail({ ...act("m1", { kind: "moveToCore", state: "pending" }), pendingDispatch: "broadcast" });
    expect(broadcastHtml).toContain('data-testid="source-detail-title">Sent</h3>');
    expect(broadcastHtml).toContain('data-testid="source-detail-status">Pending</span>');

    const queuedHtml = renderDetail({ ...act("m2", { kind: "moveToCore", state: "pending" }), pendingDispatch: "queued" });
    expect(queuedHtml).toContain('data-testid="source-detail-title">Sending…</h3>');

    const doneHtml = renderDetail(act("m3", { kind: "moveToCore", state: "done" }));
    expect(doneHtml).toContain(`data-testid="source-detail-title">${SourceRowText.moveToCore}</h3>`);
  });

  it("shows the do-not-resend note in SourceDetailSheet for generic pending Shielded spends only", () => {
    const network: NetworkInfo = { kind: "testnet", dirName: "testnet", unitName: "tDASH" };
    const renderShielded = (record: ShieldedActivity) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      client.setQueryData(keys.shieldedHistory("w1"), [record]);
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(BackendContext.Provider, { value: { locale: "en-US" } as Backend }, createElement(SourceDetailSheet, { walletId: "w1", txid: shieldedRow(record).txid, network })),
        ),
      );
    };

    const pendingSent = renderShielded({ ...shield("s1", { kind: "sent", direction: "out", status: "pending" }), pendingDispatch: "queued" });
    expect(pendingSent).toContain('data-testid="source-detail-pending-note">Don&#x27;t send it again: Activity shows it until it&#x27;s confirmed.</p>');

    const pendingWithdrawal = renderShielded({ ...shield("s2", { kind: "withdrawal", direction: "out", status: "pending" }), pendingDispatch: "queued" });
    expect(pendingWithdrawal).toContain('data-testid="source-detail-pending-note"');

    const heldRefusal = renderShielded(shield("s3", { kind: "sent", direction: "out", status: "pending", refusal: "held" }));
    expect(heldRefusal).not.toContain('data-testid="source-detail-pending-note"');
    expect(heldRefusal).toContain('data-testid="source-detail-refusal"');

    const confirmed = renderShielded(shield("s4", { kind: "sent", direction: "out", status: "confirmed" }));
    expect(confirmed).not.toContain('data-testid="source-detail-pending-note"');

    const pendingAdd = renderShielded({ ...shield("s5", { kind: "shieldFromCore", direction: "selfTransfer", status: "pending" }), pendingDispatch: "queued" });
    expect(pendingAdd).not.toContain('data-testid="source-detail-pending-note"');
  });

  it("draws no facts card for a Shielded receipt with no memo, sender, fee or block (#1723)", () => {
    const network: NetworkInfo = { kind: "testnet", dirName: "testnet", unitName: "tDASH" };
    const render = (record: ShieldedActivity) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      client.setQueryData(keys.shieldedHistory("w1"), [record]);
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(BackendContext.Provider, { value: { locale: "en-US" } as Backend }, createElement(SourceDetailSheet, { walletId: "w1", txid: shieldedRow(record).txid, network })),
        ),
      );
    };
    const bare = render(shield("r1", { memo: null, blockHeight: null }));
    expect(bare).toContain('data-testid="source-detail-title"');
    expect(bare).not.toContain('data-testid="source-detail-facts"');
    const withBlock = render(shield("r2", { memo: null, blockHeight: 12 }));
    expect(withBlock).toContain('data-testid="source-detail-facts"');
    expect(withBlock).toContain('data-testid="source-detail-block"');
  });
});

describe("platform activity rows", () => {
  it("shows an add from the Dash wallet as a receipt on Platform", () => {
    const done = platformRow(act("f", { kind: "fromCore", credits: "49944000000" }));
    expect([rowSource(done), sourceRowTitle(done), done.category, done.txType, done.amount, done.address, done.status]).toEqual(["platform", "Moved from Dash wallet", "received", "recvWithAddress", 49_944_000, "tdash1abc", done.status]);
    const pending = platformRow(act("g", { kind: "fromCore", state: "pending", estimated: true }));
    expect(pending.status).not.toBe(done.status);
    expect(isMayLandRow(pending)).toBe(false);
  });

  it("shows a recover of a refused transfer to Shielded as a receipt on Platform, with its own title (#402)", () => {
    const done = platformRow(act("r", { kind: "recovered", credits: "289944000000" }));
    expect([rowSource(done), sourceRowTitle(done), done.category, done.txType, done.amount, done.address]).toEqual(["platform", "Recovered from an unfinished transfer", "received", "recvWithAddress", 289_944_000, "tdash1abc"]);
    const pending = platformRow(act("s", { kind: "recovered", state: "pending", estimated: true }));
    expect(pending.status.kind).toBe("unconfirmed");
  });

  it("shows an unshield to an own Platform address as From Shielded, a receipt there", () => {
    const done = platformRow(act("s", { kind: "fromShielded", credits: "25000000000" }));
    expect([sourceRowTitle(done), done.category, done.txType, done.amount, done.address]).toEqual(["From Shielded", "received", "recvWithAddress", 25_000_000, "tdash1abc"]);
    const pending = platformRow(act("t", { kind: "fromShielded", state: "pending", mayLand: true }));
    expect(pending.status).not.toBe(done.status);
    expect(isMayLandRow(pending)).toBe(false);
    const failed = platformRow(act("u", { kind: "fromShielded", state: "failed" }));
    expect([sourceRowTitle(failed), failed.status.kind]).toEqual(["From Shielded", "notAccepted"]);
  });

  it("maps incoming, outgoing and a move to history rows", () => {
    const incoming = platformRow(act("a"));
    expect(incoming).toMatchObject({ txid: "platform:incoming:a", txType: "recvWithAddress", category: "received", amount: 30_000_000, address: "tdash1abc" });
    expect(sourceRowTitle(incoming)).toBe("Received on Platform");
    const outgoing = platformRow(act("b", { kind: "outgoing", credits: "2000000000" }));
    expect(outgoing).toMatchObject({ txType: "sendToAddress", category: "sent", amount: -2_000_000 });
    expect(sourceRowTitle(outgoing)).toBe("Sent from Platform");
    const move = platformRow(act("c", { kind: "moveToCore", address: null, to: "ycore", expectedDuffs: 39_998_000, credits: "40000000000" }));
    expect(move).toMatchObject({ txType: "platformTransfer", category: "platform", amount: 39_998_000, address: "ycore" });
    expect(sourceRowTitle(move)).toBe("Moved to Dash wallet");
    expect([rowSource(move), rowSource(core("abc", 1))]).toEqual(["platform", null]);
  });

  it("shows a send to a Platform address as a payment to its recipient", () => {
    const send = platformRow(act("s", { kind: "send", address: null, to: "tdash1kpayee", credits: "1006500000" }));
    expect(send).toMatchObject({ txid: "platform:send:s", txType: "sendToAddress", category: "sent", amount: -1_006_500, address: "tdash1kpayee" });
    expect(sourceRowTitle(send)).toBe("Sent to a Platform address");
    expect(platformRow(act("sp", { kind: "send", state: "pending", to: "tdash1kpayee" })).status.kind).toBe("unconfirmed");
  });

  it("shows a pending move as pending and a failed one as a problem", () => {
    expect(platformRow(act("p", { state: "pending" })).status.kind).toBe("unconfirmed");
    expect(platformRow(act("f", { state: "failed" })).status.kind).toBe("notAccepted");
  });

  it("shows a failed send or move that may still land as unconfirmed with its amount, never as not accepted", () => {
    const send = platformRow(act("s", { kind: "send", state: "failed", mayLand: true, address: null, to: "tdash1kpayee", credits: "1019500000" }));
    expect(send).toMatchObject({ txid: "platform:send:s:mayland", amount: -1_019_500, status: { kind: "unconfirmed" }, address: "tdash1kpayee" });
    expect(isMayLandRow(send)).toBe(true);
    expect(sourceRowTitle(send)).toBe("Sent to a Platform address");
    const move = platformRow(act("m", { kind: "moveToCore", state: "failed", mayLand: true, to: "ycore", expectedDuffs: null, credits: "40000000000" }));
    expect(move).toMatchObject({ status: { kind: "unconfirmed" }, amount: 40_000_000 });
    expect(isMayLandRow(move)).toBe(true);
    // One that never will stays a problem; a pending one is a plain pending row.
    const gone = platformRow(act("g", { kind: "send", state: "failed", mayLand: false, to: "tdash1kpayee" }));
    expect([gone.status.kind, isMayLandRow(gone)]).toEqual(["notAccepted", false]);
    expect(isMayLandRow(platformRow(act("p", { kind: "send", state: "pending", mayLand: true, to: "tdash1kpayee" })))).toBe(false);
  });

  it("shows a replaced send like a replaced move: no amount, no problem", () => {
    const row = platformRow(act("r", { kind: "send", state: "replaced", to: "tdash1kpayee" }));
    expect(row).toMatchObject({ amount: 0, status: { kind: "confirmed" } });
    expect(isReplacedRow(row)).toBe(true);
  });

  it("shows a replaced move as neither a problem nor an amount", () => {
    const row = platformRow(act("r", { kind: "moveToCore", state: "replaced", expectedDuffs: null, to: null, address: null }));
    expect(row).toMatchObject({ amount: 0, status: { kind: "confirmed" } });
    expect([isReplacedRow(row), isReplacedRow(platformRow(act("d", { kind: "moveToCore" })))]).toEqual([true, false]);
    expect(rowSource(row)).toBe("platform");
  });
});

describe("a group that settled with no named winner", () => {
  const unknown = (id: string, over: Partial<PlatformActivity>) => platformRow(act(id, { address: null, winnerKnown: false, ...over }));
  const MOVE = "This move and another payment or move from the same Platform addresses couldn't both go through, and only one did. DashPay Desktop can't tell which. Check your Platform balance and Dash wallet before moving again.";
  const PAY = "This payment and another payment or move from the same Platform addresses couldn't both go through, and only one did. DashPay Desktop can't tell which. Before paying again, check whether the recipient was paid.";
  const TOP_UP = "This top-up and another payment or move from the same Platform addresses couldn't both go through, and only one did. DashPay Desktop can't tell which. Check your identity balance before topping up again.";

  it("titles every row of each kind as settled with another, with the kind's text", () => {
    const rows = [
      unknown("m", { kind: "moveToCore", state: "done" }),
      unknown("s", { kind: "send", state: "replaced", to: "tdash1kpayee" }),
      unknown("c", { kind: "contactPayment", state: "replaced", to: "tdash1kpayee" }),
      unknown("t", { kind: "toIdentity", state: "done" }),
      unknown("x", { kind: "moveToCore", state: "failed", mayLand: true }),
    ];
    expect(rows.map(sourceRowTitle)).toEqual(Array(5).fill("Settled with another payment or move"));
    expect(rows.map((r) => settledUnknownText(r).text)).toEqual([MOVE, PAY, PAY, TOP_UP, MOVE]);
    expect(rows.map((r) => [isSettledUnknownRow(r), isReplacedRow(r), isMayLandRow(r), r.status.kind])).toEqual(Array(5).fill([true, false, false, "confirmed"]));
  });

  it("puts the group's debit on its newest (done) row only", () => {
    const newest = unknown("m", { kind: "moveToCore", state: "done", credits: "30000000000" });
    const older = unknown("s", { kind: "send", state: "replaced", credits: "25000000000", to: "tdash1kpayee" });
    const exit = unknown("x", { kind: "moveToCore", state: "failed", credits: "20000000000" });
    expect([newest.amount, older.amount, exit.amount]).toEqual([30_000_000, 0, 0]);
    const topUp = unknown("t", { kind: "toIdentity", state: "done", credits: "20000000000" });
    expect(topUp.amount).toBe(-20_000_000);
  });

  it("keeps a group with a named winner as it was", () => {
    const replaced = platformRow(act("r", { kind: "moveToCore", state: "replaced", address: null }));
    expect([isSettledUnknownRow(replaced), isReplacedRow(replaced), sourceRowTitle(replaced)]).toEqual([false, true, "Moved to Dash wallet"]);
  });

  it("finds a settled row's record", () => {
    const record = act("m", { kind: "moveToCore", winnerKnown: false });
    expect(findSourceRecord(platformRow(record).txid, [record], [])?.record).toBe(record);
  });
});

describe("shielded activity rows", () => {
  it("titles each kind and signs the direction", () => {
    const received = shieldedRow(shield("a"));
    expect(received).toMatchObject({ txid: "shielded:received:a", txType: "recvWithAddress", amount: 50_000_000, label: "Lunch", blockHeight: 12 });
    expect(sourceRowTitle(received)).toBe("Received in Shielded");
    const sent = shieldedRow(shield("b", { kind: "sent", direction: "out", credits: "10000000000", counterparty: "tdash1zxyz" }));
    expect(sent).toMatchObject({ txType: "sendToAddress", amount: -10_000_000, address: "tdash1zxyz" });
    expect(sourceRowTitle(sent)).toBe("Sent from Shielded");
    const sentWithFee = shieldedRow(shield("b2", { kind: "sent", direction: "out", credits: "50000000000", feeCredits: "114140000", counterparty: "tdash1zxyz" }));
    expect(sentWithFee.amount).toBe(-50_114_140);
    const refused = shieldedRow(shield("b3", { kind: "sent", direction: "out", status: "failed", refusal: "released", credits: "50000000000", feeCredits: "114140000" }));
    expect(refused.amount).toBe(-50_000_000);
    const addWithFee = shieldedRow(shield("c2", { kind: "shieldFromCore", direction: "selfTransfer", credits: "85000000000", feeCredits: "10000000" }));
    expect(addWithFee.amount).toBe(85_000_000);
    const add = shieldedRow(shield("c", { kind: "shieldFromCore", direction: "selfTransfer" }));
    expect(add).toMatchObject({ txType: "platformTransfer", category: "platform" });
    expect(sourceRowTitle(add)).toBe("Added to Shielded");
    // E1's contract: `unshield` pays a Platform address, `withdrawal` a Core address.
    const unshield = shieldedRow(shield("d", { kind: "unshield", direction: "out", credits: "10000000000", counterparty: "tdash1platformaddress" }));
    expect(unshield).toMatchObject({ txType: "sendToAddress", category: "sent", amount: -10_000_000, address: "tdash1platformaddress" });
    expect(sourceRowTitle(unshield)).toBe("Sent to Platform");
    const unshieldSelf = shieldedRow(shield("d2", { kind: "unshield", direction: "selfTransfer" }));
    expect([unshieldSelf.category, sourceRowTitle(unshieldSelf)]).toEqual(["platform", "Moved to Platform"]);
    const withdrawal = shieldedRow(shield("w", { kind: "withdrawal", direction: "out", counterparty: "yCoreAddress" }));
    expect([withdrawal.category, sourceRowTitle(withdrawal)]).toEqual(["platform", "Moved to Dash wallet"]);
    // Whatever its kind, a move between the account's own notes is internal: no sign.
    expect(shieldedRow(shield("s", { kind: "spend", direction: "selfTransfer" })).txType).toBe("platformTransfer");
    expect(sourceRowTitle(shieldedRow(shield("e", { kind: "identityTopUp", direction: "out" })))).toBe("Paid from Shielded");
    expect(rowSource(received)).toBe("shielded");
  });

  it("titles a contact payment by its source: Paid from Platform", () => {
    const row = platformRow(act("cp", { kind: "contactPayment", state: "done", to: "yXcontact", contact: { identity: "bob", contact: "me" } as never }));
    expect([sourceRowTitle(row), row.amount < 0]).toEqual(["Paid from Platform", true]);
    expect(sourceRowTitle(shieldedRow(shield("sp", { kind: "spend", direction: "out" })))).toBe("Paid from Shielded");
  });

  it("keeps a contact payment that failed by height but may still land unconfirmed and outgoing, at its recipient", () => {
    const contact = { identity: "bob", contact: "me" } as never;
    const held = platformRow(act("cq", { kind: "contactPayment", state: "failed", mayLand: true, address: "tdash1kfrom", to: "yXcontact", credits: "1019500000", contact }));
    expect(held).toMatchObject({ txid: "platform:contactPayment:cq:mayland", amount: -1_019_500, status: { kind: "unconfirmed" }, address: "yXcontact" });
    expect(isMayLandRow(held)).toBe(true);
    const gone = platformRow(act("cr", { kind: "contactPayment", state: "failed", mayLand: false, to: "yXcontact", contact }));
    expect([gone.status.kind, isMayLandRow(gone)]).toEqual(["notAccepted", false]);
  });

  it("maps the status", () => {
    expect(shieldedRow(shield("p", { status: "pending" })).status.kind).toBe("unconfirmed");
    expect(shieldedRow(shield("u", { status: "unknown" })).status.kind).toBe("unconfirmed");
    expect(shieldedRow(shield("f", { status: "failed" })).status.kind).toBe("notAccepted");
    expect(shieldedRow(shield("n", { createdAt: null })).timestamp).toBeNull();
  });

  it("shows a refused spend whose funds stay held as one that may still go through, never as not accepted", () => {
    const held = shieldedRow(shield("h", { kind: "withdrawal", direction: "out", credits: "10000000000", status: "pending", refusal: "held" }));
    expect(held).toMatchObject({ txid: "shielded:withdrawal:h:mayland", status: { kind: "unconfirmed" } });
    expect(isMayLandRow(held)).toBe(true);
    expect(held.amount).toBe(-creditsToDuffs("10000000000"));
    // A held refusal is never "not accepted", whatever status reaches the renderer.
    expect(shieldedRow(shield("h2", { status: "failed", refusal: "held" })).status.kind).toBe("unconfirmed");
    const released = shieldedRow(shield("r", { kind: "sent", direction: "out", status: "failed", refusal: "released" }));
    expect([released.txid, released.status.kind, isMayLandRow(released)]).toEqual(["shielded:sent:r", "notAccepted", false]);
    // Its details find the record and keep the state.
    const found = findSourceRecord("shielded:withdrawal:h:mayland", [], [shield("h", { kind: "withdrawal", direction: "out", status: "pending", refusal: "held" })]);
    expect(found?.row.txid).toBe("shielded:withdrawal:h:mayland");
  });

  it("shows a held payment as one that may still go through, never as not accepted", () => {
    const held = heldActivities({ heldSpends: [{ activityId: "h", transition: "00", credits: "1" }] } as ShieldedStatus);
    const sent = { kind: "sent", direction: "out", credits: "29980000000" } as const;
    for (const status of ["unknown", "pending", "failed"] as const) {
      const row = shieldedRow(shield("h", { ...sent, status }), held);
      expect(row).toMatchObject({ txid: "shielded:sent:h:mayland", status: { kind: "unconfirmed" }, amount: -29_980_000 });
      expect([isMayLandRow(row), sourceRowTitle(row)]).toEqual([true, "Sent from Shielded"]);
    }
    expect(SourceRowText.mayLand).toBe("May still go through");
    // Confirmed, or not held: as before.
    expect(isMayLandRow(shieldedRow(shield("h", { ...sent, status: "confirmed" }), held))).toBe(false);
    expect(shieldedRow(shield("x", { ...sent, status: "failed" }), held).status.kind).toBe("notAccepted");
    const failedSend = shield("x", { ...sent, status: "failed" });
    for (const unread of [null, undefined]) {
      const status = heldActivities(unread);
      expect(shieldedRow(failedSend, status)).toMatchObject({ txid: "shielded:sent:x:mayland", status: { kind: "unconfirmed" } });
      expect(findSourceRecord("shielded:sent:x:mayland", [], [failedSend], status)?.row.txid).toBe("shielded:sent:x:mayland");
      expect(shieldedRow(shield("r", { status: "failed", direction: "in" }), status).status.kind).toBe("notAccepted");
    }
    // The engine's refusal outranks the status's list, which may be older: a release is final, and a
    // held refusal stays held whatever the list says.
    const released = shieldedRow(shield("h", { ...sent, status: "failed", refusal: "released" }), held);
    expect([released.txid, released.status.kind, isMayLandRow(released)]).toEqual(["shielded:sent:h", "notAccepted", false]);
    const stillHeld = shieldedRow(shield("y", { ...sent, status: "pending", refusal: "held" }), held);
    expect([stillHeld.status.kind, isMayLandRow(stillHeld)]).toEqual(["unconfirmed", true]);
    // Its details find the record and keep the state.
    const found = findSourceRecord("shielded:sent:h:mayland", [], [shield("h", { ...sent, status: "unknown" })], held);
    expect(found?.row.txid).toBe("shielded:sent:h:mayland");
  });
});

describe("merging into Activity", () => {
  it("merges by date, newest first, the Core row first on a tie", () => {
    const extra = [platformRow(act("p2", { at: 2000 })), platformRow(act("p1", { at: 1000 })), shieldedRow(shield("s", { createdAt: 3500 }))];
    expect(ids(mergeActivity([core("c3", 3000), core("c1", 1000)], false, extra))).toEqual(["shielded:received:s", "c3", "platform:incoming:p2", "c1", "platform:incoming:p1"]);
  });

  it("holds back rows older than the loaded Core rows while more pages exist", () => {
    const extra = [platformRow(act("new", { at: 2500 })), platformRow(act("old", { at: 500 }))];
    expect(ids(mergeActivity([core("c3", 3000), core("c2", 2000)], true, extra))).toEqual(["c3", "platform:incoming:new", "c2"]);
    expect(ids(mergeActivity([core("c3", 3000), core("c2", 2000)], false, extra))).toContain("platform:incoming:old");
  });

  it("applies the date range (end exclusive) and the minimum amount", () => {
    const extra = [platformRow(act("a", { at: 100 })), platformRow(act("b", { at: 200 })), platformRow(act("c", { at: 300, credits: "1000000" }))];
    expect(ids(filterExtra(extra, { dateFrom: 150, dateTo: 300 }))).toEqual(["platform:incoming:b"]);
    expect(ids(filterExtra(extra, { minAmount: 1_000_000 }))).toEqual(["platform:incoming:a", "platform:incoming:b"]);
    expect(filterExtra(extra, {})).toHaveLength(3);
  });

  it("treats a row without a time as the newest, as the engine does", () => {
    const undated = { ...core("mempool", 0), timestamp: null };
    const sh = shieldedRow(shield("n", { createdAt: null }));
    // Stays on top among the Core rows, and a Shielded row without a time passes the page cut.
    expect(ids(mergeActivity([undated, core("c3", 3000), core("c2", 2000)], true, [platformRow(act("p", { at: 2500 })), sh]))).toEqual(["mempool", "shielded:received:n", "c3", "platform:incoming:p", "c2"]);
    // A date range drops what has no time, as it drops Core's.
    expect(filterExtra([sh], { dateFrom: 1 })).toEqual([]);
    expect(filterExtra([sh], {})).toEqual([sh]);
  });

  it("returns the Core rows as they are without extra rows", () => {
    const rows = [core("c1", 1)];
    expect(mergeActivity(rows, false, [])).toBe(rows);
  });

  it("collapses a confirmed synthetic Shielded withdrawal into the matching Core Unshield payout", () => {
    const coreUnshield: TxRow = { ...core("core-unshield", 2000), txType: "platformTransfer", category: "platform", amount: 99_999_810, address: "XunshieldAddr", label: "Unshield" };
    const synthetic = shieldedRow(shield("w1", { kind: "withdrawal", direction: "out", credits: "100000000000", counterparty: "XunshieldAddr", status: "confirmed", createdAt: 2000 }));
    expect(ids(mergeActivity([coreUnshield], false, [synthetic]))).toEqual(["core-unshield"]);
    // Still shows the synthetic row while the Core payout has not arrived yet.
    expect(ids(mergeActivity([], false, [synthetic]))).toEqual(["shielded:withdrawal:w1"]);
  });

  it("lists one row per unshield through each status: the move until its payout arrives, then the payout, pending and confirmed", () => {
    const out = (status: ShieldedActivity["status"], refusal?: ShieldedActivity["refusal"]) =>
      shield("u1", { kind: "withdrawal", direction: "out", credits: "10000000000", feeCredits: "190000", counterparty: "XunshieldAddr", status, createdAt: 2000, ...(refusal ? { refusal } : {}) });
    const payout = (status: "unconfirmed" | "confirmed"): TxRow => ({
      ...core("core-unshield", 2010),
      status: { kind: status, confirmations: status === "confirmed" ? 1 : 0, instantLocked: false, chainLocked: false, maturesIn: null },
      txType: "platformTransfer",
      category: "platform",
      // 0.10 sent; 0.0999981 lands in the Dash wallet after the withdrawal fee.
      amount: 9_999_810,
      address: "XunshieldAddr",
      label: "Unshield",
    });
    const rows = (status: ShieldedActivity["status"], core: TxRow[], held?: ReadonlySet<string>, refusal?: ShieldedActivity["refusal"]) => mergeActivity(core, false, [shieldedRow(out(status, refusal), held)]);
    // Platform confirmed, no payout yet: the move alone, pending.
    expect(rows("pending", []).map((r) => [r.txid, r.status.kind])).toEqual([["shielded:withdrawal:u1", "unconfirmed"]]);
    // Held ("may still go through") with its payout already in Core: the payout alone, pending.
    expect(rows("pending", [payout("unconfirmed")], new Set(["u1"])).map((r) => [r.txid, r.status.kind])).toEqual([["core-unshield", "unconfirmed"]]);
    expect(rows("failed", [payout("unconfirmed")], undefined, "held").map((r) => [r.txid, r.status.kind])).toEqual([["core-unshield", "unconfirmed"]]);
    // Pending or confirmed with the payout confirmed: the payout alone, at the amount that landed.
    for (const status of ["pending", "confirmed"] as const) {
      const shown = rows(status, [payout("confirmed")]);
      expect(shown.map((r) => [r.txid, r.status.kind, r.amount])).toEqual([["core-unshield", "confirmed", 9_999_810]]);
    }
    // A withdrawal Platform did not accept is no payout's, whatever Core lists at that address.
    expect(ids(rows("failed", [payout("confirmed")], new Set()))).toEqual(["core-unshield", "shielded:withdrawal:u1"]);
    // After a restart the rows come from the stored records again: one row still.
    const stored = JSON.parse(JSON.stringify({ move: out("pending"), core: payout("unconfirmed") })) as { move: ShieldedActivity; core: TxRow };
    expect(ids(mergeActivity([stored.core], false, [shieldedRow(stored.move)]))).toEqual(["core-unshield"]);
  });

  it("keeps a move whose outcome is unknown beside a payout that is not tight to it", () => {
    const payout = (txid: string, t: number, amount = 9_999_810): TxRow => ({ ...core(txid, t), txType: "platformTransfer", category: "platform", amount, address: "Xprobe", label: "Unshield" });
    const held = (id: string, createdAt: number) =>
      shieldedRow(shield(id, { kind: "withdrawal", direction: "out", credits: "10000000000", counterparty: "Xprobe", status: "failed", refusal: "held", createdAt }), new Set());
    const pending = (id: string, createdAt: number) =>
      shieldedRow(shield(id, { kind: "withdrawal", direction: "out", credits: "10000000000", counterparty: "Xprobe", status: "pending", createdAt }), new Set());
    // A held 0.10 next to an unrelated 0.095 payout at the same (next unused) address: both stay.
    expect(ids(mergeActivity([payout("foreign", 1030, 9_500_000)], false, [held("wu", 1000)]))).toEqual(["foreign", "shielded:withdrawal:wu:mayland"]);
    // Within the fee, alone at its address: one row.
    expect(ids(mergeActivity([payout("own", 1030)], false, [held("wu", 1000)]))).toEqual(["own"]);
    // Two such moves and one payout fitting both: neither folds.
    expect(ids(mergeActivity([payout("one", 1100)], false, [pending("a", 1000), pending("b", 1010)]))).toEqual(["one", "shielded:withdrawal:b", "shielded:withdrawal:a"]);
    // Two payouts fitting one move: it keeps its row.
    expect(ids(mergeActivity([payout("p2", 1100), payout("p1", 1050)], false, [pending("a", 1000)]))).toEqual(["p2", "p1", "shielded:withdrawal:a"]);
    // A confirmed move keeps the wider match it had.
    const done = shieldedRow(shield("c", { kind: "withdrawal", direction: "out", credits: "10000000000", counterparty: "Xprobe", status: "confirmed", createdAt: 1000 }));
    expect(ids(mergeActivity([payout("foreign", 1030, 9_500_000)], false, [done]))).toEqual(["foreign"]);
  });

  it("lets a move outside a filter or past the page cut still claim its own payout", () => {
    const payout: TxRow = { ...core("p", 1100), txType: "platformTransfer", category: "platform", amount: 9_999_810, address: "Xsame", label: "Unshield" };
    const move = (id: string, createdAt: number, status: ShieldedActivity["status"], refusal?: ShieldedActivity["refusal"]) =>
      shieldedRow(shield(id, { kind: "withdrawal", direction: "out", credits: "10000000000", counterparty: "Xsame", status, createdAt, ...(refusal ? { refusal } : {}) }), new Set());
    // A confirmed 0.10 before the range, a held 0.10 inside it, and the first one's payout inside it.
    const extra = [move("c", 1000, "confirmed"), move("h", 1010, "failed", "held")];
    expect(ids(pairedExtra([payout], extra, { dateFrom: 1005 }))).toEqual(["shielded:withdrawal:h:mayland"]);
    // The oldest loaded Core row falls between the two moves while more pages exist.
    const older: TxRow = core("other", 1005);
    expect(ids(mergeActivity([payout, older], true, extra))).toEqual(["p", "shielded:withdrawal:h:mayland", "other"]);
  });

  it("never folds a held move into a payout a confirmed move could take", () => {
    const payout = (txid: string, t: number, amount: number): TxRow => ({ ...core(txid, t), txType: "platformTransfer", category: "platform", amount, address: "Xabh", label: "Unshield" });
    const move = (id: string, credits: string, createdAt: number, status: ShieldedActivity["status"], refusal?: ShieldedActivity["refusal"]) =>
      shieldedRow(shield(id, { kind: "withdrawal", direction: "out", credits, counterparty: "Xabh", status, createdAt, ...(refusal ? { refusal } : {}) }), new Set());
    // A (0.095, t=0) pays out at t=101; B (0.10, t=100) pays out at t=300; H (0.10, t=250) is held.
    // B is closest to A's payout and takes it, freeing B's own payout, which H must not take.
    const rows = mergeActivity(
      [payout("pB", 300, 9_999_810), payout("pA", 101, 9_499_810)],
      false,
      [move("H", "10000000000", 250, "failed", "held"), move("B", "10000000000", 100, "confirmed"), move("A", "9500000000", 0, "confirmed")],
    );
    expect(ids(rows)).toContain("shielded:withdrawal:H:mayland");
  });

  it("over random sets, folds a not-confirmed move only into a payout no confirmed move lists, and leaves confirmed folds alone", () => {
    let seed = 1877;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const addresses = ["Xone", "Xtwo"];
    const amounts = [10_000_000, 9_500_000, 2_000_000];
    const statuses = ["confirmed", "pending", "held"] as const;
    const expectedOf = (r: TxRow) => Math.abs(r.amount);
    const confirmedLists = (r: TxRow, p: TxRow) => {
      const x = expectedOf(r);
      const min = Math.min(Math.floor(x * 0.9), Math.max(0, x - 20_000));
      return r.address === p.address && p.amount <= x && p.amount >= min && !(p.timestamp! < r.timestamp! - 600);
    };
    const tight = (r: TxRow, p: TxRow) => r.address === p.address && p.amount <= expectedOf(r) && p.amount >= expectedOf(r) - 1_000 && !(p.timestamp! < r.timestamp! - 60);
    let folded = 0;
    for (let round = 0; round < 3000; round++) {
      const moves: TxRow[] = [];
      const payouts: TxRow[] = [];
      for (let i = 0, n = 1 + Math.floor(rand() * 5); i < n; i++) {
        const status = pick(statuses);
        const credits = String(BigInt(pick(amounts)) * 1000n);
        const a = shield(`m${round}-${i}`, {
          kind: "withdrawal",
          direction: "out",
          credits,
          counterparty: pick(addresses),
          createdAt: Math.floor(rand() * 1000),
          status: status === "confirmed" ? "confirmed" : status === "pending" ? "pending" : "failed",
          ...(status === "held" ? { refusal: "held" as const } : {}),
        });
        moves.push(shieldedRow(a, new Set()));
      }
      for (let i = 0, n = Math.floor(rand() * 5); i < n; i++) {
        const amount = pick(amounts) - pick([0, 190, 900, 1_500, 300_000]);
        payouts.push({ ...core(`p${round}-${i}`, Math.floor(rand() * 1200)), txType: "platformTransfer", category: "platform", amount, address: pick(addresses), label: "Unshield" });
      }
      const kept = new Set(ids(dedupeCoreWithdrawals(payouts, moves)));
      const confirmed = moves.filter((m) => m.status.kind === "confirmed");
      for (const m of moves) {
        if (m.status.kind === "confirmed" || kept.has(m.txid)) continue;
        folded++;
        const own = payouts.filter((p) => tight(m, p));
        expect(own).toHaveLength(1);
        expect(confirmed.some((c) => confirmedLists(c, own[0]))).toBe(false);
        expect(moves.some((o) => o !== m && o.status.kind !== "confirmed" && tight(o, own[0]))).toBe(false);
      }
      // The confirmed moves fold as they do with no unconfirmed move beside them.
      const alone = new Set(ids(dedupeCoreWithdrawals(payouts, confirmed)));
      for (const c of confirmed) expect(kept.has(c.txid)).toBe(alone.has(c.txid));
    }
    // The sets exercise the fold, not only the refusals.
    expect(folded).toBeGreaterThan(5);
  });

  it("pairs a pending move only with a payout left over and not older than it", () => {
    const payout = (txid: string, timestamp: number): TxRow => ({ ...core(txid, timestamp), txType: "platformTransfer", category: "platform", amount: 9_999_810, address: "XreusedAddr", label: "Unshield" });
    const move = (id: string, status: ShieldedActivity["status"], createdAt: number) =>
      shieldedRow(shield(id, { kind: "withdrawal", direction: "out", credits: "10000000000", counterparty: "XreusedAddr", status, createdAt }), new Set());
    // Two moves to one address minutes apart, one payout so far (the first's): the confirmed move takes it, the pending one stays.
    expect(ids(mergeActivity([payout("p1", 1010)], false, [move("second", "pending", 1200), move("first", "confirmed", 1000)]))).toEqual(["shielded:withdrawal:second", "p1"]);
    // A payout from before the pending move is not its.
    expect(ids(mergeActivity([payout("old", 1000)], false, [move("late", "pending", 1300)]))).toEqual(["shielded:withdrawal:late", "old"]);
  });

  it("collapses confirmed Platform moveToCore and small Unshield withdrawals without letting an older payout hide a newer move", () => {
    const corePayout: TxRow = { ...core("core-move", 3000), txType: "platformTransfer", category: "platform", amount: 50_000_000, address: "XreuseAddr", label: null };
    const platformMove = platformRow(act("m1", { kind: "moveToCore", state: "done", to: "XreuseAddr", expectedDuffs: 50_000_000, credits: "50000000000", at: 2990 }));
    expect(ids(mergeActivity([corePayout], false, [platformMove]))).toEqual(["core-move"]);

    // Newer withdrawal to the same reused address whose payout hasn't arrived yet is NOT hidden by an older payout,
    // even when both moves occur within minutes of each other and extra is pre-deduped before mergeActivity.
    const newerMove = platformRow(act("m2", { kind: "moveToCore", state: "done", to: "XreuseAddr", expectedDuffs: 50_000_000, credits: "50000000000", at: 3200 }));
    expect(ids(mergeActivity([corePayout], false, [newerMove, platformMove]))).toEqual(["platform:moveToCore:m2", "core-move"]);
    const preDeduped = dedupeCoreWithdrawals([corePayout], [newerMove, platformMove]);
    expect(ids(preDeduped)).toEqual(["platform:moveToCore:m2"]);
    expect(ids(mergeActivity([corePayout], false, preDeduped, false))).toEqual(["platform:moveToCore:m2", "core-move"]);

    // Small Unshield where the carved fee exceeds 10% (1,190 -> 1,000 duffs) still collapses.
    const smallCore: TxRow = { ...core("core-small", 4000), txType: "platformTransfer", category: "platform", amount: 1_000, address: "XsmallAddr", label: "Unshield" };
    const smallSynth = shieldedRow(shield("w-small", { kind: "withdrawal", direction: "out", credits: "1190000", counterparty: "XsmallAddr", status: "confirmed", createdAt: 3995 }));
    expect(ids(mergeActivity([smallCore], false, [smallSynth]))).toEqual(["core-small"]);
  });

  it("lists a confirmed add from Core once, as its asset lock (#1718)", () => {
    const lock = (txid: string, timestamp: number, amount: number): TxRow => ({ ...core(txid, timestamp), txType: "assetLock", category: "platform", amount, purpose: { kind: "shield" } });
    const add = (id: string, credits: string, createdAt: number, status: ShieldedActivity["status"] = "confirmed") =>
      shieldedRow(shield(id, { kind: "shieldFromCore", direction: "selfTransfer", credits, status, createdAt }));
    // 2.00000263 locked; 1.9983586 added after the pool and Core fees.
    expect(ids(mergeActivity([lock("lock-2", 5000, -200_000_263)], false, [add("a2", "199835860000", 5010)]))).toEqual(["lock-2"]);
    // Two adds, each paired with its own lock by time.
    const twoLocks = [lock("lock-b", 9000, -30_000_263), lock("lock-a", 5000, -30_000_263)];
    expect(ids(mergeActivity(twoLocks, false, [add("b", "29835860000", 9005), add("a", "29835860000", 5005)]))).toEqual(["lock-b", "lock-a"]);
    // Not yet confirmed, an amount the lock can't hold, and a lock for a username stay as they are.
    expect(ids(mergeActivity([lock("lock-p", 5000, -200_000_263)], false, [add("p", "199835860000", 5010, "pending")]))).toEqual(["shielded:shieldFromCore:p", "lock-p"]);
    expect(ids(mergeActivity([lock("lock-s", 5000, -100_000_263)], false, [add("s", "199835860000", 5010)]))).toEqual(["shielded:shieldFromCore:s", "lock-s"]);
    // An add with no time (a restored wallet's first scan) pairs after the timed ones, so it can't take their locks.
    const untimed = shieldedRow(shield("n", { kind: "shieldFromCore", direction: "selfTransfer", credits: "29835860000", status: "confirmed", createdAt: null }));
    expect(ids(mergeActivity([lock("lock-t", 9000, -30_000_263)], false, [untimed, add("t", "29835860000", 9005)]))).toEqual(["shielded:shieldFromCore:n", "lock-t"]);
    const username: TxRow = { ...lock("lock-u", 5000, -200_000_263), purpose: { kind: "usernameRegistration", username: "a" } };
    expect(ids(mergeActivity([username], false, [add("u", "199835860000", 5010)]))).toEqual(["shielded:shieldFromCore:u", "lock-u"]);
  });
});

describe("findSourceRecord", () => {
  const platform = [act("pa-1"), act("pm-1", { kind: "moveToCore", state: "failed", mayLand: true, address: null, to: "yCore" })];
  const shielded = [shield("sh-1"), shield("sh-2", { kind: "sent", direction: "out", memo: null })];

  it("finds the record a row was made from, with that row", () => {
    const found = findSourceRecord(shieldedRow(shielded[0]).txid, platform, shielded);
    expect(found?.source).toBe("shielded");
    expect(found?.record).toBe(shielded[0]);
    expect(found?.row).toEqual(shieldedRow(shielded[0]));
    expect(findSourceRecord("platform:incoming:pa-1", platform, shielded)?.record).toBe(platform[0]);
  });

  it("keeps a move whose state changed while its details are open", () => {
    expect(findSourceRecord("platform:moveToCore:pm-1:mayland", platform, shielded)?.record).toBe(platform[1]);
    const replaced = [act("pm-1", { kind: "moveToCore", state: "replaced", address: null })];
    expect(findSourceRecord("platform:moveToCore:pm-1:mayland", replaced, shielded)?.record).toBe(replaced[0]);
  });

  it("keeps a refused Shielded spend whose hold ended while its details are open", () => {
    const held = [shield("sh-3", { kind: "sent", direction: "out", status: "pending", refusal: "held" })];
    const txid = shieldedRow(held[0]).txid;
    expect(txid).toBe("shielded:sent:sh-3:mayland");
    expect(findSourceRecord(txid, platform, held)?.record).toBe(held[0]);
    const released = [{ ...held[0], status: "failed" as const, refusal: "released" as const }];
    expect(findSourceRecord(txid, platform, released)?.record).toBe(released[0]);
  });

  it("finds nothing for a Core txid, another source, or a record the read no longer has", () => {
    expect(findSourceRecord("ab".repeat(32), platform, shielded)).toBeNull();
    expect(findSourceRecord("shielded:received:pa-1", platform, shielded)).toBeNull();
    expect(findSourceRecord("shielded:received:sh-9", platform, shielded)).toBeNull();
    expect(findSourceRecord("platform:incoming:pa-1", undefined, shielded)).toBeNull();
  });
});

describe("a rescanned Shielded round trip (issue 283)", () => {
  const lock: TxRow = { ...core("lock1", 900, -20_000_263), txType: "assetLock", category: "sent" };
  const unlock: TxRow = { ...core("unlock1", 1200, 19_609_190), txType: "platformTransfer", category: "received", address: "yUnshield" };
  const history = [
    shield("w1", { kind: "withdrawal", direction: "out", credits: "19609190000", feeCredits: "226670000", counterparty: "yUnshield", createdAt: 1200, coreTxid: "unlock1" }),
    shield("s1", { kind: "shieldFromCore", credits: "19835860000", createdAt: 900, coreTxid: "lock1" }),
  ];

  it("reads the Core legs as the device that made them did", () => {
    const [shown, unlocked, other] = withShieldedLegs([lock, unlock, core("pay1", 100)], history);
    expect(shown.purpose).toEqual({ kind: "shield" });
    expect(txTitle(shown)).toBe(TxTitle.shield);
    expect(decorateActivityRow(shown, new Map())).toEqual({ tag: "Shielded" });
    expect(txTitle(unlocked)).toBe(SourceRowText.unshield);
    expect(decorateActivityRow(unlocked, new Map())).toEqual({ tag: "Shielded" });
    expect(other).toEqual(core("pay1", 100));
  });

  it("keeps what the wallet already says of a row", () => {
    const labeled = { ...unlock, label: "Rent" };
    const named: TxRow = { ...lock, purpose: { kind: "usernameRegistration", username: "alice" } };
    expect(withShieldedLegs([labeled, named], history)).toEqual([labeled, named]);
  });

  it("leaves Core rows as they are without a rescanned leg", () => {
    const rows = [lock, unlock];
    expect(withShieldedLegs(rows, undefined)).toBe(rows);
    expect(withShieldedLegs(rows, history.map(({ coreTxid: _, ...a }) => a))).toBe(rows);
  });
});
