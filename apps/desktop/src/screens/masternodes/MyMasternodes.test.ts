import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { Backend } from "../../api/backend";
import type { MasternodeDetail } from "../../api/generated/MasternodeDetail";
import type { MasternodeRow } from "../../api/generated/MasternodeRow";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import type { WalletSummary } from "../../api/generated/WalletSummary";
import { BackendContext } from "../../api/queries";
import { HOME, newMasternodesWorld } from "../../fixture/masternodes";
import { display } from "../../format/display";
import { t } from "../../i18n";
import { MasternodePane } from "./MyMasternodes";

const detail = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("../../masternodes/queries", async (original) => ({
  ...(await original<typeof import("../../masternodes/queries")>()),
  useMasternode: () => ({ data: detail.current, isPending: false, isLoading: false, isError: false }),
  useMasternodePayouts: () => ({ data: [], isPending: false, isLoading: false, isError: false }),
  useMasternodesRefresh: () => () => undefined,
}));

const TESTNET: NetworkInfo = { kind: "testnet", dirName: "testnet", unitName: "tDASH" };
const world = newMasternodesWorld();
const home = () => world.rows.find((r) => r.proTxHash === HOME)!;
const LISTED = world.listed.find((l) => l.proTxHash === HOME)!.facts;

const render = (row: MasternodeRow, registrar: MasternodeDetail["registrar"] = { kind: "available", signer: "keychain" }, watchOnly = false, list: MasternodeDetail["list"] = LISTED) => {
  detail.current = { row, registrar, list, registration: null, payoutCheckedHeight: null, trackedAt: null } satisfies MasternodeDetail;
  const pane = createElement(MasternodePane, {
    row,
    rows: [row],
    wallet: { walletId: "w", watchOnly } as WalletSummary,
    network: TESTNET,
    shown: display({ unit: "dash", decimalDigits: 2 }, TESTNET),
    onVote: () => undefined,
    onAddKey: () => undefined,
    onOpenSession: () => undefined,
  });
  const backend = { now: () => new Date(1_760_000_000_000) } as unknown as Backend;
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(BackendContext.Provider, { value: backend }, pane)));
};

const changeKeys = (html: string) => {
  const tag = /<button[^>]*data-testid="mn-change-keys"[^>]*>/.exec(html)?.[0];
  return tag === undefined ? null : { disabled: /\sdisabled=""/.test(tag) };
};

const REASON = "You can change keys or payout once its registration confirms";

describe("Change keys or payout on a masternode's pane", () => {
  it("is shown off with its reason while the registration is not in a block", () => {
    const html = render({ ...home(), status: "unconfirmed" }, undefined, false, null);
    expect(html).toContain(t("masternodes.myMasternodes.chip.unconfirmed"));
    const button = changeKeys(html);
    expect(button).not.toBeNull();
    expect(button!.disabled).toBe(true);
    expect(html).toContain(REASON);
    expect(t("masternodes.myMasternodes.changeKeys.registering")).toBe(REASON);
  });

  it("is shown off while the list doesn't have it yet, as after the registration's first block", () => {
    const html = render({ ...home(), status: "unknown" }, undefined, false, null);
    expect(changeKeys(html)?.disabled).toBe(true);
    expect(html).toContain("You can change keys or payout once the masternode list includes it");
    expect(html).not.toContain(REASON);
  });

  it("stays on for a listed masternode, banned or active", () => {
    for (const status of ["enabled", "pose_banned"] as const) {
      const html = render({ ...home(), status });
      const button = changeKeys(html);
      expect(button, status).not.toBeNull();
      expect(button!.disabled, status).toBe(false);
      expect(html, status).not.toContain(REASON);
    }
  });

  it("is not offered for a retired masternode, a watch-only wallet or without the owner key", () => {
    expect(changeKeys(render({ ...home(), status: "removed" }))).toBeNull();
    expect(changeKeys(render({ ...home(), status: "unconfirmed" }, undefined, true))).toBeNull();
    expect(changeKeys(render({ ...home(), status: "unconfirmed" }, { kind: "no_owner_key" }))).toBeNull();
  });
});
