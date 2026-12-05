import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import type { PlatformFundQuote } from "../api/generated/PlatformFundQuote";
import type { MoveToCoreQuote } from "../api/generated/MoveToCoreQuote";
import type { ShieldQuote } from "../api/generated/ShieldQuote";
import type { ShieldedSpendQuote } from "../api/generated/ShieldedSpendQuote";
import { creditsToDuffs } from "../api/pending";
import { keys } from "../api/queries";
import * as copyModule from "../components/copy";
import { copyWithToast } from "../components/toast";
import { full } from "../format/amount";
import { PlatformFundFlow } from "../platform/fund";
import { PlatformMoveFlow } from "../platform/move";
import { FundBody } from "./PlatformFundSheet";
import { MoveBody } from "./PlatformMoveSheet";
import { ShieldedReview } from "./ShieldedSheet";
import { renderWith } from "./testMarkup";

const walletId = "fixture";
const network = { kind: "testnet", dirName: "testnet", unitName: "tDASH" } as const;
const to = "tdash1zq0k8yv6m2e3x9n4c5w7a8s0d2f4g6h8j0k2l4m6n8p0q2r4s6t8u0v2w4x6y8z0a2c4e6g8j0m2";
const b = {} as Backend;
const duffs = (value: number) => `${full(value, false)} tDASH`;
const credits = (value: string) => duffs(creditsToDuffs(value));
const fmt = { duffs, credits };

function value(html: string, id: string, expected: string) {
  expect(html).toContain(`data-testid="${id}">${expected}</bdi>`);
}

function fees(html: string, id: string, expected: string) {
  expect(html).toMatch(new RegExp(`<details[^>]*data-testid="${id}-fees"[^>]*><summary>Fees <bdi dir="ltr">${expected.replace(".", "\\.")}</bdi>`));
}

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
  const html = renderWith(b, <FundBody flow={flow} walletId={walletId} network={network} />, (c) =>
    c.setQueryData(keys.platformFundQuote(walletId, { kind: "duffs", duffs: q.duffs }), q));
  value(html, "platform-fund-confirm-receive", credits(q.credits));
  value(html, "platform-fund-confirm-total", duffs(q.totalDuffs));
  value(html, "platform-fund-confirm-amount", duffs(q.duffs));
  value(html, "platform-fund-confirm-fee", duffs(q.feeDuffs));
  value(html, "platform-fund-confirm-platform-fee", credits(q.feeCredits));
  fees(html, "platform-fund-confirm", duffs(q.feeDuffs + creditsToDuffs(q.feeCredits)));
  expect(html).toContain("Platform fee, taken from the amount");
});

it("shows the Platform debit and Core payout from the withdrawal quote", () => {
  const flow = new PlatformMoveFlow(b, walletId);
  flow.begin();
  const q: MoveToCoreQuote = {
    credits: "40000000000", expectedDuffs: 39_998_000, feeCredits: "2000000",
    to, exitOf: null, grant: { maxDuffs: 0, maxCredits: "40000000000" },
  };
  const html = renderWith(b, <MoveBody flow={flow} walletId={walletId} network={network} block={null} />, (c) =>
    c.setQueryData(keys.platformMoveQuote(walletId), q));
  value(html, "platform-move-quote-duffs", duffs(q.expectedDuffs));
  value(html, "platform-move-quote-total", credits(q.credits));
  value(html, "platform-move-quote-fee", credits(q.feeCredits));
  value(html, "platform-move-quote-credits", credits(String(BigInt(q.credits) - BigInt(q.feeCredits))));
  fees(html, "platform-move-quote", credits(q.feeCredits));
  expect(html).toContain("Platform fee, taken from the amount");
});

it("shows the Dash wallet to Shielded receive, debit, lock and both fees from the quote", () => {
  const q: ShieldQuote = {
    duffs: 100_000, feeDuffs: 1_044, totalDuffs: 101_044, poolFeeCredits: "10000000",
    credits: "90000000", grant: { maxDuffs: 101_044, maxCredits: "0" }, max: null,
  };
  const html = renderToStaticMarkup(<ShieldedReview quote={{ kind: "add", quote: q }} request={{ kind: "add", duffs: q.duffs }} fmt={fmt} />);
  value(html, "shielded-quote-gain", credits(q.credits));
  value(html, "shielded-quote-total", duffs(q.totalDuffs));
  value(html, "shielded-quote-amount", duffs(q.duffs));
  value(html, "shielded-quote-fee", duffs(q.feeDuffs));
  value(html, "shielded-quote-pool-fee", credits(q.poolFeeCredits));
  fees(html, "shielded-quote", duffs(q.feeDuffs + creditsToDuffs(q.poolFeeCredits)));
  expect(html).toContain("taken from the amount");
});

it.each(["out", "toPlatform", "send"] as const)("reads the Shielded %s receive, debit and fee from the quote", (kind) => {
  const q: ShieldedSpendQuote = {
    credits: "500000000", feeCredits: "21234567", totalCredits: "521234567",
    expectedDuffs: kind === "out" ? 498_000 : null,
    grant: { maxDuffs: 0, maxCredits: "521234567" },
  };
  const request = kind === "send" ? { kind, to, memo: "Lunch", credits: q.credits } : { kind, credits: q.credits };
  const html = renderToStaticMarkup(<ShieldedReview quote={{ kind: "spend", quote: q }} request={request} fmt={fmt} />);
  if (q.expectedDuffs !== null) value(html, "shielded-quote-receive", duffs(q.expectedDuffs));
  value(html, "shielded-quote-amount", credits(q.credits));
  value(html, "shielded-quote-total", credits(q.totalCredits));
  value(html, "shielded-quote-fee", credits(q.feeCredits));
  fees(html, "shielded-quote", credits(q.feeCredits));
  expect(html).not.toContain("taken from the amount");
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
  const html = renderToStaticMarkup(<ShieldedReview quote={{ kind: "spend", quote: q }} request={{ kind: "send", to, credits: q.credits, memo: null }} fmt={fmt} />);
  expect(html).toContain(`<span aria-hidden="true">${to.slice(0, 8)}…${to.slice(-7)}</span>`);
  expect(rendered).toHaveBeenCalledOnce();
  expect(await copyWithToast(rendered.mock.calls[0][0].text)).toBe(true);
  expect(writeText).toHaveBeenCalledExactlyOnceWith(to);
});
