import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import type { MixedCoinsSweepPlan, MixedShieldQuote, PlatformFundQuote, MoveToCoreQuote, ShieldQuote, ShieldedSpendQuote } from "../api/generated/types";
import { creditsToDuffs, fundAmount } from "../api/pending";
import { keys } from "../api/queries";
import * as copyModule from "../components/copy";
import { payoutFeeCredits, reviewDuffs } from "../components/ReviewSummary";
import { copyWithToast } from "../components/toast";
import { MoveMixedFlow, planFee, planReceives, ReturnToCoreFlow, type MoveMixedApi, type ReturnToCoreApi } from "../coinjoin/move";
import { full } from "../format/amount";
import { PlatformFundFlow } from "../platform/fund";
import { PlatformMoveFlow } from "../platform/move";
import { MoveMixedSheet } from "./coinjoin/MoveMixedSheet";
import { ReturnToCoreSheet } from "./coinjoin/ReturnToCoreSheet";
import { FundBody } from "./PlatformFundSheet";
import { MoveBody } from "./PlatformMoveSheet";
import { ShieldedReview } from "./ShieldedSheet";
import { PlatformShieldFlow } from "../platform/shield";
import { PlatformShieldBody } from "./PlatformShieldBody";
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

/** The review with its fee breakdown read in place: the popover's rows follow the fees line as rows of their own. */
const flat = (html: string) => html.replace(/<div[^>]*class="review-fee-popover"[^>]*><dl class="review-fee-parts">(.*?)<\/dl><\/div><\/dd><\/div>/g, "</dd></div>$1");

/** The review's rows, label and value, in order. */
function rows(html: string, id: string): [string, string][] {
  const list = flat(html).match(new RegExp(`<dl[^>]*data-testid="${id}-rows"[^>]*>(.*?)</dl>`))?.[1] ?? "";
  const text = (h: string) => h.replace(/<[^>]+>/g, "");
  return [...list.matchAll(/<dt class="detail-label">(.*?)<\/dt><dd class="detail-value">(.*?)<\/dd>/g)].map((m) => [text(m[1]), text(m[2])]);
}

/** As shown: the one headline (what arrives) and the fees line add up to the Total that leaves, and
 * the fees' breakdown adds up to the fees line. Nothing under the rows repeats a figure. */
function addsUp(html: string, id: string, parse: (shown: string) => number) {
  const text = (h: string) => h.replace(/<[^>]+>/g, "");
  const section = flat(html).match(new RegExp(`<section class="review-summary" data-testid="${id}">(.*?)</section>`))?.[1] ?? "";
  const headlines = [...section.matchAll(/class="review-summary-amount"><bdi[^>]*>(.*?)<\/bdi>/g)].map((m) => m[1]);
  expect(headlines).toHaveLength(1);
  const fees = section.match(/class="detail-row review-summary-fees"[^>]*><dt class="detail-label">.*?<\/dt><dd class="detail-value">(.*?)<\/dd>/)?.[1];
  const parts = [...section.matchAll(/class="detail-row review-fee-part"[^>]*><dt class="detail-label">.*?<\/dt><dd class="detail-value">(.*?)<\/dd>/g)].map((m) => parse(text(m[1])));
  const total = section.match(/class="detail-row review-summary-total"><dt class="detail-label">.*?<\/dt><dd class="detail-value">(.*?)<\/dd>/)?.[1] ?? "";
  expect(fees, id).toBeDefined();
  expect(parse(headlines[0]) + parse(text(fees!))).toBe(parse(text(total)));
  if (parts.length > 0) expect(parts.reduce((a, v) => a + v, 0)).toBe(parse(text(fees!)));
  expect(section).toMatch(/<\/dl>$/);
}

const shownDuffs = (shown: string) => Math.round(Number(shown.replace(/[^\d.]/g, "")) * 1e8);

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
  value(html, "platform-fund-confirm-fee", duffs(q.feeDuffs));
  value(html, "platform-fund-confirm-platform-fee", credits(q.feeCredits));
  addsUp(html, "platform-fund-confirm", shownDuffs);
  expect(html).toContain("You’ll receive at least</p>");
  expect(rows(html, "platform-fund-confirm").map(([label]) => label)).toEqual(["From", "To", "Fees, up to", "Network fee, up to", "Platform fee, up to", "Total, up to"]);
  expect(html).not.toContain("review-summary-note");
});

it("keeps the wallet's own address short under its pool name", () => {
  const flow = new PlatformMoveFlow(b, walletId);
  flow.begin();
  const q: MoveToCoreQuote = { credits: "40000000000", expectedDuffs: 39_997_800, feeCredits: "2000000", withdrawalCredits: "39998000000", to, exitOf: null, grant: { maxDuffs: 0, maxCredits: "40000000000" } };
  const html = renderWith(b, createElement(MoveBody, { flow, walletId, network, block: null }), (c) => c.setQueryData(keys.platformMoveQuote(walletId), q));
  expect(html).toContain(`<span aria-hidden="true">${to.slice(0, 8)}…${to.slice(-7)}</span>`);
});

it("shows the Platform debit and Core payout from the withdrawal quote", () => {
  const flow = new PlatformMoveFlow(b, walletId);
  flow.begin();
  const q: MoveToCoreQuote = {
    credits: "40000000000", expectedDuffs: 39_997_800, feeCredits: "2000000", withdrawalCredits: "39998000000",
    to, exitOf: null, grant: { maxDuffs: 0, maxCredits: "40000000000" },
  };
  const html = renderWith(b, createElement(MoveBody, { flow, walletId, network, block: null }), (c) =>
    c.setQueryData(keys.platformMoveQuote(walletId), q));
  value(html, "platform-move-quote-duffs", duffs(q.expectedDuffs));
  value(html, "platform-move-quote-total", credits(q.credits));
  value(html, "platform-move-quote-fee", credits(q.feeCredits));
  const amount = BigInt(q.credits) - BigInt(q.feeCredits);
  value(html, "platform-move-quote-core-fee", credits(String(amount - BigInt(q.expectedDuffs) * 1000n)));
  addsUp(html, "platform-move-quote", shownDuffs);
  expect(creditsToDuffs(q.credits) - creditsToDuffs(q.feeCredits) - q.expectedDuffs).toBe(200);
  expect(rows(html, "platform-move-quote").map(([label]) => label)).toEqual(["From", "To", "Fees, about", "Platform fee, about", "Network fee, about", "Total, about"]);
});

it("takes a payout's network fee from the withdrawal and the payout alone", () => {
  expect(payoutFeeCredits("50000000999", 50_000_000)).toBe(999n);
  expect(payoutFeeCredits("50000000999", 49_999_810)).toBe(190_999n);
});

it("adds a withdrawal's rows up to its total when the withdrawal holds part of a duff", () => {
  const taken = 40_000_000_000n;
  const withdrawal = "39997999500";
  const expected = 39_997_809;
  const d = reviewDuffs(taken, [taken - BigInt(withdrawal), payoutFeeCredits(withdrawal, expected)], BigInt(expected) * 1000n);
  expect(d.received + d.fees.reduce((a, f) => a + f, 0n)).toBe(d.taken);
  expect(d).toEqual({ taken: 40_000_000n, fees: [2_000n, 191n], feesTotal: 2_191n, received: 39_997_809n });
});

it("keeps the Platform fee reserve out of the network fee", () => {
  const flow = new PlatformMoveFlow(b, walletId);
  flow.begin();
  const q: MoveToCoreQuote = {
    credits: "40000000000", feeCredits: "2000000", withdrawalCredits: "39990000000",
    expectedDuffs: 39_989_810, to, exitOf: null, grant: { maxDuffs: 0, maxCredits: "40000000000" },
  };
  const html = renderWith(b, createElement(MoveBody, { flow, walletId, network, block: null }), (c) =>
    c.setQueryData(keys.platformMoveQuote(walletId), q));
  value(html, "platform-move-quote-core-fee", duffs(190));
  value(html, "platform-move-quote-fee", duffs(10_000));
  expect(rows(html, "platform-move-quote").map(([label]) => label)).toEqual(["From", "To", "Fees, about", "Platform fee, up to", "Network fee, about", "Total, up to"]);
  addsUp(html, "platform-move-quote", shownDuffs);
});

it("shows the Dash wallet to Shielded receive, debit and both fees from the quote", () => {
  const q: ShieldQuote = {
    duffs: 100_000, feeDuffs: 1_044, totalDuffs: 101_044, poolFeeCredits: "10000000",
    credits: "90000000", grant: { maxDuffs: 101_044, maxCredits: "0" }, max: null,
  };
  const html = renderToStaticMarkup(createElement(ShieldedReview, { quote: { kind: "add", quote: q }, request: { kind: "add", duffs: q.duffs }, fmt }));
  value(html, "shielded-quote-gain", credits(q.credits));
  value(html, "shielded-quote-total", duffs(q.totalDuffs));
  value(html, "shielded-quote-fee", duffs(q.feeDuffs));
  value(html, "shielded-quote-pool-fee", credits(q.poolFeeCredits));
  addsUp(html, "shielded-quote", shownDuffs);
  expect(rows(html, "shielded-quote").map(([label]) => label)).toEqual(["From", "To", "Fees, up to", "Network fee, up to", "Platform pool fee", "Total, up to"]);
  expect(html).not.toContain("review-summary-note");
});

it("shows a pool fee with part of a duff only in its row", () => {
  const q: ShieldQuote = {
    duffs: 1_000_000, feeDuffs: 1_044, totalDuffs: 1_001_044, poolFeeCredits: "212851200",
    credits: "787148800", grant: { maxDuffs: 1_001_044, maxCredits: "0" }, max: null,
  };
  const html = renderToStaticMarkup(createElement(ShieldedReview, { quote: { kind: "add", quote: q }, request: { kind: "add", duffs: q.duffs }, fmt }));
  addsUp(html, "shielded-quote", shownDuffs);
  value(html, "shielded-quote-pool-fee", duffs(212_852));
  expect(html.split(duffs(212_852))).toHaveLength(2);
});

it.each(["out", "toPlatform", "send"] as const)("reads the Shielded %s receive, debit and fee from the quote", (kind) => {
  const q: ShieldedSpendQuote = {
    credits: "500000000", feeCredits: "21234567", totalCredits: "521234567",
    expectedDuffs: kind === "out" ? 498_000 : null,
    grant: { maxDuffs: 0, maxCredits: "521234567" },
  };
  const request = kind === "send" ? { kind, to, memo: "Lunch", credits: q.credits } : { kind, credits: q.credits };
  const html = renderToStaticMarkup(createElement(ShieldedReview, { quote: { kind: "spend", quote: q }, request, fmt }));
  value(html, "shielded-quote-total", credits(q.totalCredits));
  value(html, "shielded-quote-fee", credits(q.feeCredits));
  addsUp(html, "shielded-quote", shownDuffs);
  if (q.expectedDuffs !== null) {
    const payout = BigInt(q.credits) - BigInt(q.expectedDuffs) * 1000n;
    value(html, "shielded-quote-receive", duffs(q.expectedDuffs));
    value(html, "shielded-quote-core-fee", credits(String(payout)));
    expect(html).toContain("Network fee, about</dt>");
    expect(html).toContain("Fees, about</dt>");
  } else {
    value(html, "shielded-quote-amount", credits(q.credits));
    expect(html).not.toContain("Network fee");
    expect(html).toContain(">Platform fee</dt>");
  }
  if (kind === "send") {
    value(html, "shielded-quote-memo", "Lunch");
    // The memo sits with To, above the figures; To is the address alone.
    expect(rows(html, "shielded-quote").map(([label]) => label).slice(0, 3)).toEqual(["From", "To", "Memo"]);
    expect(html).not.toContain(">Recipient<");
  }
});

it("shows a send's outside address in full, never cut, and copies it", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const button = copyModule.CopyIconButton;
  const rendered = vi.spyOn(copyModule, "CopyIconButton").mockImplementation(button);
  const q: ShieldedSpendQuote = {
    credits: "1000", feeCredits: "2000", totalCredits: "3000", expectedDuffs: null,
    grant: { maxDuffs: 0, maxCredits: "3000" },
  };
  const html = renderToStaticMarkup(createElement(ShieldedReview, { quote: { kind: "spend", quote: q }, request: { kind: "send", to, credits: q.credits, memo: null }, fmt }));
  expect(html).toMatch(new RegExp(`data-testid="shielded-quote-to"><span class="copy-value"><span class="mono">${to}</span>`));
  expect(html).not.toContain(`${to.slice(0, 8)}…`);
  expect(rendered).toHaveBeenCalledOnce();
  expect(await copyWithToast(rendered.mock.calls[0][0].text)).toBe(true);
  expect(writeText).toHaveBeenCalledExactlyOnceWith(to);
});

it("labels a Platform to Shielded fee and total as estimates", () => {
  const flow = new PlatformShieldFlow(b as never, walletId);
  flow.step = "confirm";
  flow.quote = { credits: "100000000", poolFeeCredits: "2000000", feeReserveCredits: "4000000", debitCredits: "106000000", inputs: [], grant: { maxDuffs: 0, maxCredits: "106000000" } };
  const html = renderWith(b, createElement(PlatformShieldBody, { flow, walletId, network }));
  addsUp(html, "platform-shield-quote", shownDuffs);
  expect(rows(html, "platform-shield-quote").map(([label]) => label)).toEqual(["From", "To", "Platform fee, about", "Total, about"]);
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
  addsUp(html, "platform-fund-confirm", shownDuffs);
  expect(rows(html, "platform-fund-confirm").map(([label]) => label)).toEqual(["From", "To", "Fees, up to", "Network fee, up to", "Platform fee, up to", "Total, up to"]);
});

it("reads a Dash wallet to Shielded Max review with its fee and total as bounds", () => {
  const q: ShieldQuote = {
    duffs: 100_000, feeDuffs: 1_044, totalDuffs: 101_044, poolFeeCredits: "10000000",
    credits: "90000000", grant: { maxDuffs: 101_044, maxCredits: "0" },
    max: { inputs: 2, leftDuffs: 0, arrivingDuffs: 0, coinSet: "set" },
  };
  const html = renderToStaticMarkup(createElement(ShieldedReview, { quote: { kind: "add", quote: q }, request: { kind: "add", duffs: q.duffs, all: true }, fmt }));
  addsUp(html, "shielded-quote", shownDuffs);
  expect(rows(html, "shielded-quote").map(([label]) => label)).toEqual(["From", "To", "Fees, up to", "Network fee, up to", "Platform pool fee", "Total, up to"]);
});

it("reads the mixed coins to Dash wallet review from the sweep plan", () => {
  const flow = new MoveMixedFlow(b as unknown as MoveMixedApi, walletId);
  flow.open = true;
  flow.step = "confirm";
  const plan = { destination: "wallet", total: 30_000_300, chunks: [{ inputs: 2, amount: 20_000_000, fee: 400 }, { inputs: 1, amount: 10_000_300, fee: 226 }], fullyMixed: 20_000_200, notFullyMixed: 10_000_100, unconfirmed: 0, quoteId: "q" } as MixedCoinsSweepPlan;
  flow.plan = plan;
  const html = renderWith(b, createElement(MoveMixedSheet, { flow, network }));
  value(html, "move-mixed-receive", duffs(planReceives(plan)));
  expect(planReceives(plan)).toBe(plan.total - 626);
  value(html, "move-mixed-total", duffs(plan.total));
  expect(rows(html, "move-mixed-plan")[0]).toEqual(["From", "CoinJoin balance"]);
  value(html, "move-mixed-fee", duffs(planFee(plan)));
  addsUp(html, "move-mixed-plan", shownDuffs);
});

it("reads the mixed coins to Shielded review from the quote", () => {
  const flow = new MoveMixedFlow(b as unknown as MoveMixedApi, walletId);
  flow.open = true;
  flow.step = "confirm";
  flow.destination = "shielded";
  const q: MixedShieldQuote = { inputs: 3, totalDuffs: 30_000_300, feeDuffs: 1_044, duffs: 29_999_256, poolFeeCredits: "10000000", credits: "29989256000", fullyMixedDuffs: 20_000_200, notFullyMixedDuffs: 10_000_100 };
  flow.shieldQuote = q;
  const html = renderWith(b, createElement(MoveMixedSheet, { flow, network }));
  value(html, "move-mixed-receive", duffs(creditsToDuffs(q.credits)));
  expect(html).toContain("You’ll receive at least</p>");
  value(html, "move-mixed-total", duffs(q.totalDuffs));
  value(html, "move-mixed-fee", duffs(q.feeDuffs));
  value(html, "move-mixed-pool-fee", duffs(creditsToDuffs(q.poolFeeCredits)));
  addsUp(html, "move-mixed-plan", shownDuffs);
});

it("reads the Return to Core review from the sweep plan", () => {
  const flow = new ReturnToCoreFlow(b as unknown as ReturnToCoreApi, walletId);
  flow.open = true;
  flow.step = "confirm";
  const plan = { destination: "wallet", total: 12_345_678, chunks: [{ inputs: 4, amount: 12_345_678, fee: 712 }], fullyMixed: 0, notFullyMixed: 12_345_678, unconfirmed: 0, quoteId: "q" } as MixedCoinsSweepPlan;
  flow.plan = plan;
  const html = renderWith(b, createElement(ReturnToCoreSheet, { flow, network }));
  value(html, "return-to-core-receive", duffs(plan.total - 712));
  value(html, "return-to-core-amount", duffs(plan.total));
  value(html, "return-to-core-fee", duffs(712));
  addsUp(html, "return-to-core-plan", shownDuffs);
});

it("rounds the review's figures so what arrives and the fees add up to what leaves", () => {
  // 0.00001999 + 0.00000999 of fees in credits: rounded down alone they lose a duff.
  expect(reviewDuffs(100_000_000n, [19_990n, 9_990n], 99_970_020n)).toEqual({ taken: 100_000n, fees: [19n, 11n], feesTotal: 30n, received: 99_970n });
  expect(reviewDuffs(5_000_000n, [], 5_000_000n)).toEqual({ taken: 5_000n, fees: [], feesTotal: 0n, received: 5_000n });
  // Fees that do not make up the difference are shown as they are, never bent to fit; the fees line is
  // still what leaves less what arrives.
  expect(reviewDuffs(100_000_000n, [19_990n], 99_000_000n)).toEqual({ taken: 100_000n, fees: [19n], feesTotal: 1_000n, received: 99_000n });
});
