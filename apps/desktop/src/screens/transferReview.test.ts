import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import type { MixedCoinsSweepPlan } from "../api/generated/MixedCoinsSweepPlan";
import type { MixedShieldQuote } from "../api/generated/MixedShieldQuote";
import type { PlatformFundQuote } from "../api/generated/PlatformFundQuote";
import type { MoveToCoreQuote } from "../api/generated/MoveToCoreQuote";
import type { ShieldQuote } from "../api/generated/ShieldQuote";
import type { ShieldedSpendQuote } from "../api/generated/ShieldedSpendQuote";
import { creditsToDuffs, fundAmount } from "../api/pending";
import { keys } from "../api/queries";
import * as copyModule from "../components/copy";
import { copyWithToast } from "../components/toast";
import { MoveMixedFlow, planFee, planReceives, ReturnToCoreFlow, type MoveMixedApi, type ReturnToCoreApi } from "../coinjoin/move";
import { compact, full } from "../format/amount";
import { PlatformFundFlow } from "../platform/fund";
import { PlatformMoveFlow } from "../platform/move";
import { MoveMixedSheet } from "./coinjoin/MoveMixedSheet";
import { ReturnToCoreSheet } from "./coinjoin/ReturnToCoreSheet";
import { FundBody } from "./PlatformFundSheet";
import { MoveBody } from "./PlatformMoveSheet";
import { ShieldedReview } from "./ShieldedSheet";
import { renderWith } from "./testMarkup";

const walletId = "fixture";
const network = { kind: "testnet", dirName: "testnet", unitName: "tDASH" } as const;
const to = "tdash1zq0k8yv6m2e3x9n4c5w7a8s0d2f4g6h8j0k2l4m6n8p0q2r4s6t8u0v2w4x6y8z0a2c4e6g8j0m2";
const never = () => new Promise<never>(() => undefined);
const b = new Proxy({}, { get: () => never }) as Backend;
const duffs = (value: number) => `${full(value, false)} tDASH`;
const credits = (value: string) => duffs(creditsToDuffs(value));
const fmt = { duffs, credits };

function value(html: string, id: string, expected: string) {
  expect(html).toContain(`data-testid="${id}">${expected}</bdi>`);
}

function feesLabelled(html: string, id: string, label: string, expected: string) {
  expect(html).toMatch(new RegExp(`<details[^>]*data-testid="${id}-fees"[^>]*><summary>${label} <bdi dir="ltr">${expected.replace(".", "\\.")}</bdi>`));
}

const fees = (html: string, id: string, expected: string) => feesLabelled(html, id, "Fees", expected);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reads the Dash wallet to Platform review from the live quote", () => {
  const flow = new PlatformFundFlow(b, walletId);
  flow.next(5_000_000);
  const q: PlatformFundQuote = {
    duffs: 5_000_000, feeDuffs: 1_044, totalDuffs: 5_001_044,
    feeCredits: "13970000", credits: "4986030000", to, max: null,
    grant: { maxDuffs: 5_001_044, maxCredits: "0" },
  };
  const html = renderWith(b, createElement(FundBody, { flow, walletId, network }), (c) =>
    c.setQueryData(keys.platformFundQuote(walletId, { kind: "duffs", duffs: q.duffs }), q));
  value(html, "platform-fund-confirm-receive", credits(q.credits));
  value(html, "platform-fund-confirm-total", duffs(q.totalDuffs));
  value(html, "platform-fund-confirm-amount", duffs(q.duffs));
  value(html, "platform-fund-confirm-fee", duffs(q.feeDuffs));
  value(html, "platform-fund-confirm-platform-fee", credits(q.feeCredits));
  feesLabelled(html, "platform-fund-confirm", "Fees, at most", duffs(q.feeDuffs + creditsToDuffs(q.feeCredits)));
  expect(html).toContain("You’ll receive at least <bdi");
  expect(html).toContain("Platform fee, at most, taken from the amount");
  expect(html).not.toContain("Network fee, taken from the amount");
});

it("shows the Platform debit and Core payout from the withdrawal quote", () => {
  const flow = new PlatformMoveFlow(b, walletId);
  flow.begin();
  const q: MoveToCoreQuote = {
    credits: "40000000000", expectedDuffs: 39_997_800, feeCredits: "2000000",
    to, exitOf: null, grant: { maxDuffs: 0, maxCredits: "40000000000" },
  };
  const html = renderWith(b, createElement(MoveBody, { flow, walletId, network, block: null }), (c) =>
    c.setQueryData(keys.platformMoveQuote(walletId), q));
  value(html, "platform-move-quote-duffs", duffs(q.expectedDuffs));
  value(html, "platform-move-quote-total", credits(q.credits));
  value(html, "platform-move-quote-fee", credits(q.feeCredits));
  const amount = BigInt(q.credits) - BigInt(q.feeCredits);
  value(html, "platform-move-quote-credits", credits(String(amount)));
  value(html, "platform-move-quote-core-fee", credits(String(amount - BigInt(q.expectedDuffs) * 1000n)));
  feesLabelled(html, "platform-move-quote", "Fees, about", credits(String(BigInt(q.credits) - BigInt(q.expectedDuffs) * 1000n)));
  expect(creditsToDuffs(q.credits) - creditsToDuffs(q.feeCredits) - q.expectedDuffs).toBe(200);
  expect(html).toContain("Platform fee, about</dt>");
  expect(html).toContain("Network fee, about, taken from the amount");
});

it("shows the Dash wallet to Shielded receive, debit, lock and both fees from the quote", () => {
  const q: ShieldQuote = {
    duffs: 100_000, feeDuffs: 1_044, totalDuffs: 101_044, poolFeeCredits: "10000000",
    credits: "90000000", grant: { maxDuffs: 101_044, maxCredits: "0" }, max: null,
  };
  const html = renderToStaticMarkup(createElement(ShieldedReview, { quote: { kind: "add", quote: q }, request: { kind: "add", duffs: q.duffs }, fmt }));
  value(html, "shielded-quote-gain", credits(q.credits));
  value(html, "shielded-quote-total", duffs(q.totalDuffs));
  value(html, "shielded-quote-amount", duffs(q.duffs));
  value(html, "shielded-quote-fee", duffs(q.feeDuffs));
  value(html, "shielded-quote-pool-fee", credits(q.poolFeeCredits));
  fees(html, "shielded-quote", duffs(q.feeDuffs + creditsToDuffs(q.poolFeeCredits)));
  expect(html).toContain("Platform pool fee, taken from the amount</dt>");
  expect(html).not.toContain("taken from the amount, taken from the amount");
  expect(html).toContain('data-testid="shielded-pool-fee-note"');
});

it.each(["out", "toPlatform", "send"] as const)("reads the Shielded %s receive, debit and fee from the quote", (kind) => {
  const q: ShieldedSpendQuote = {
    credits: "500000000", feeCredits: "21234567", totalCredits: "521234567",
    expectedDuffs: kind === "out" ? 498_000 : null,
    grant: { maxDuffs: 0, maxCredits: "521234567" },
  };
  const request = kind === "send" ? { kind, to, memo: "Lunch", credits: q.credits } : { kind, credits: q.credits };
  const html = renderToStaticMarkup(createElement(ShieldedReview, { quote: { kind: "spend", quote: q }, request, fmt }));
  value(html, "shielded-quote-amount", credits(q.credits));
  value(html, "shielded-quote-total", credits(q.totalCredits));
  value(html, "shielded-quote-fee", credits(q.feeCredits));
  if (q.expectedDuffs !== null) {
    const payout = BigInt(q.credits) - BigInt(q.expectedDuffs) * 1000n;
    value(html, "shielded-quote-receive", duffs(q.expectedDuffs));
    value(html, "shielded-quote-core-fee", credits(String(payout)));
    feesLabelled(html, "shielded-quote", "Fees, about", credits(String(BigInt(q.feeCredits) + payout)));
    expect(html).toContain("Network fee, about, taken from the amount");
  } else {
    fees(html, "shielded-quote", credits(q.feeCredits));
    expect(html).not.toContain("taken from the amount");
  }
  if (kind === "send") value(html, "shielded-quote-memo", "Lunch");
});

it("copies the full recipient address displayed with a middle ellipsis", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const button = copyModule.CopyIconButton;
  const rendered = vi.spyOn(copyModule, "CopyIconButton").mockImplementation(button);
  const q: ShieldedSpendQuote = {
    credits: "1000", feeCredits: "2000", totalCredits: "3000", expectedDuffs: null,
    grant: { maxDuffs: 0, maxCredits: "3000" },
  };
  const html = renderToStaticMarkup(createElement(ShieldedReview, { quote: { kind: "spend", quote: q }, request: { kind: "send", to, credits: q.credits, memo: null }, fmt }));
  expect(html).toContain(`<span aria-hidden="true">${to.slice(0, 8)}…${to.slice(-7)}</span>`);
  expect(rendered).toHaveBeenCalledOnce();
  expect(await copyWithToast(rendered.mock.calls[0][0].text)).toBe(true);
  expect(writeText).toHaveBeenCalledExactlyOnceWith(to);
});

it("reads a Dash wallet to Platform Max review, with both fees taken from the amount", () => {
  const flow = new PlatformFundFlow(b, walletId);
  flow.next(0, true);
  const q: PlatformFundQuote = {
    duffs: 30_196_983, feeDuffs: 1_304, totalDuffs: 30_198_287,
    feeCredits: "56000000", credits: "30140983000", to,
    max: { inputs: 3, leftDuffs: 0, arrivingDuffs: 0, coinSet: "set" },
    grant: { maxDuffs: 30_198_287, maxCredits: "0" },
  };
  const html = renderWith(b, createElement(FundBody, { flow, walletId, network }), (c) =>
    c.setQueryData(keys.platformFundQuote(walletId, fundAmount({ duffs: 0, all: true })), q));
  value(html, "platform-fund-confirm-receive", credits(q.credits));
  value(html, "platform-fund-confirm-total", duffs(q.totalDuffs));
  value(html, "platform-fund-confirm-fee", duffs(q.feeDuffs));
  value(html, "platform-fund-confirm-platform-fee", credits(q.feeCredits));
  feesLabelled(html, "platform-fund-confirm", "Fees, at most", duffs(q.feeDuffs + creditsToDuffs(q.feeCredits)));
  expect(html).toContain("Network fee, taken from the amount");
  expect(html).toContain("Platform fee, at most, taken from the amount");
});

const mixed = (duffsValue: number) => `${compact(duffsValue, false)} tDASH`;

it("reads the mixed coins to Dash wallet review from the sweep plan", () => {
  const flow = new MoveMixedFlow(b as unknown as MoveMixedApi, walletId);
  flow.open = true;
  flow.step = "confirm";
  const plan = { destination: "wallet", total: 30_000_300, chunks: [{ inputs: 2, amount: 20_000_000, fee: 400 }, { inputs: 1, amount: 10_000_300, fee: 226 }], fullyMixed: 20_000_200, notFullyMixed: 10_000_100, unconfirmed: 0, quoteId: "q" } as MixedCoinsSweepPlan;
  flow.plan = plan;
  const html = renderWith(b, createElement(MoveMixedSheet, { flow, network }));
  value(html, "move-mixed-receive", mixed(planReceives(plan)));
  expect(planReceives(plan)).toBe(plan.total - 626);
  value(html, "move-mixed-total", mixed(plan.total));
  expect(html).toContain("leaves your CoinJoin balance");
  value(html, "move-mixed-fee", mixed(planFee(plan)));
  fees(html, "move-mixed-plan", mixed(planFee(plan)));
  expect(html).toContain("taken from the amount");
});

it("reads the mixed coins to Shielded review from the quote", () => {
  const flow = new MoveMixedFlow(b as unknown as MoveMixedApi, walletId);
  flow.open = true;
  flow.step = "confirm";
  flow.destination = "shielded";
  const q: MixedShieldQuote = { inputs: 3, totalDuffs: 30_000_300, feeDuffs: 1_044, duffs: 29_999_256, poolFeeCredits: "10000000", credits: "29989256000", fullyMixedDuffs: 20_000_200, notFullyMixedDuffs: 10_000_100 };
  flow.shieldQuote = q;
  const html = renderWith(b, createElement(MoveMixedSheet, { flow, network }));
  value(html, "move-mixed-receive", mixed(creditsToDuffs(q.credits)));
  expect(html).toContain("You’ll receive at least <bdi");
  value(html, "move-mixed-total", mixed(q.totalDuffs));
  value(html, "move-mixed-fee", mixed(q.feeDuffs));
  value(html, "move-mixed-pool-fee", mixed(creditsToDuffs(q.poolFeeCredits)));
  fees(html, "move-mixed-plan", mixed(q.feeDuffs + creditsToDuffs(q.poolFeeCredits)));
});

it("reads the Return to Core review from the sweep plan", () => {
  const flow = new ReturnToCoreFlow(b as unknown as ReturnToCoreApi, walletId);
  flow.open = true;
  flow.step = "confirm";
  const plan = { destination: "wallet", total: 12_345_678, chunks: [{ inputs: 4, amount: 12_345_678, fee: 712 }], fullyMixed: 0, notFullyMixed: 12_345_678, unconfirmed: 0, quoteId: "q" } as MixedCoinsSweepPlan;
  flow.plan = plan;
  const html = renderWith(b, createElement(ReturnToCoreSheet, { flow, network }));
  value(html, "return-to-core-receive", mixed(plan.total - 712));
  value(html, "return-to-core-amount", mixed(plan.total));
  value(html, "return-to-core-fee", mixed(712));
  fees(html, "return-to-core-plan", mixed(712));
});
