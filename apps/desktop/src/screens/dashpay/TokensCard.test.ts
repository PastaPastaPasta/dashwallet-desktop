// My Profile's Tokens card (TokensCard.tsx) for each state of the balance read: loading, failed,
// an empty list, and a list with a user-added token, an unproved balance and Discreet Mode.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TokenBalance } from "../../api/generated/TokenBalance";
import type { TokenInfo } from "../../api/generated/TokenInfo";
import { TokensCard } from "./TokensCard";

type Read = { data?: TokenBalance[]; isPending: boolean; isError: boolean; isSuccess: boolean };
const read = vi.hoisted(() => ({ current: { isPending: true, isError: false, isSuccess: false } as Read }));
vi.mock("../../dashpay/tokens", async (original) => ({
  ...(await original<typeof import("../../dashpay/tokens")>()),
  useTokenBalances: () => ({ ...read.current, refetch: () => undefined }),
  useTokenHistory: () => ({ isPending: true }),
  useAddToken: () => ({}),
  useRemoveToken: () => ({}),
}));

const info = (tokenId: string, over: Partial<TokenInfo> = {}): TokenInfo => ({
  tokenId,
  contractId: "C" + tokenId,
  position: 0,
  name: "Gem",
  pluralName: "Gems",
  decimals: 8,
  keepsTransferHistory: true,
  source: "default",
  ...over,
});

const bal = (token: TokenInfo, balance: string | null): TokenBalance => ({ tokenId: token.tokenId, source: token.source, token, unreadable: null, balance });

const render = (current: Read, discreet = false) => {
  read.current = current;
  return renderToStaticMarkup(createElement(TokensCard, { walletId: "w", identity: "me", show: { discreet, masked: "•••", date: () => "Nov 1" } }));
};
const ok = (data: TokenBalance[]): Read => ({ data, isPending: false, isError: false, isSuccess: true });

describe("Tokens card", () => {
  it("says it is checking while the read runs, and offers no add yet", () => {
    const html = render({ isPending: true, isError: false, isSuccess: false });
    expect(html).toContain('data-state="loading"');
    expect(html).toContain("Checking token balances");
    expect(html).toMatch(/data-testid="tokens-add"[^>]*disabled/);
  });

  it("offers a retry when Platform does not answer", () => {
    const html = render({ isPending: false, isError: true, isSuccess: false });
    expect(html).toContain('data-state="error"');
    expect(html).toContain('data-testid="tokens-retry"');
  });

  it("explains an empty list and why the wallet keeps one", () => {
    const html = render(ok([]));
    expect(html).toContain('data-testid="tokens-empty"');
    expect(html).toContain("No tokens on the list yet");
    expect(html).toContain("can&#x27;t list every token an identity holds");
    expect(html).not.toMatch(/data-testid="tokens-add"[^>]*disabled/);
  });

  it("lists each token with its balance by its decimals, marks the user's and the unproved", () => {
    const html = render(
      ok([
        bal(info("G"), "1250000000000"),
        bal(info("L", { name: "Loyalty point", decimals: 2, source: "added" }), "4250"),
        bal(info("T", { name: "Ticket", decimals: 0 }), null),
        { tokenId: "X", source: "added", token: null, unreadable: "notFound", balance: null },
      ]),
    );
    expect(html.match(/data-testid="tokens-row"/g)).toHaveLength(4);
    expect(html).toMatch(/data-token="X" data-unreadable="true"[^>]*><span class="tokens-row-name"><bdi>Unknown token<\/bdi>/);
    expect(html).toContain("Can&#x27;t read");
    expect(html).toMatch(/12,500|12\.500|12 500/);
    expect(html).toMatch(/42[.,]5/);
    expect(html.match(/identity-badge">Added</g)).toHaveLength(2);
    expect(html).toMatch(/data-unproved="true"[^>]*><bdi dir="ltr">Not checked/);
    expect(html.replace(/<[^>]*>/g, " ")).not.toMatch(/credit/i);
  });

  it("masks every balance in Discreet Mode", () => {
    const html = render(ok([bal(info("G"), "1250000000000")]), true);
    expect(html).toContain("•••");
    expect(html).not.toMatch(/12[,.\s]500/);
  });
});
