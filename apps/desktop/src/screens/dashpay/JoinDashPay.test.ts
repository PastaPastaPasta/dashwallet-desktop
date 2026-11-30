import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DashPayStatus } from "../../api/generated/DashPayStatus";
import type { NetworkKind } from "../../api/generated/NetworkKind";
import type { ShieldedReadiness } from "../../api/generated/ShieldedReadiness";
import type { usePoolBalances } from "../../api/queries";
import { ui } from "../../app/ui";
import { JOIN_COPY, type StatusInputs } from "../../dashpay/status";
import { resetWizards } from "../../dashpay/wizard";
import { JoinDashPayPage } from "./JoinDashPay";

type PoolBalances = ReturnType<typeof usePoolBalances>;

const state = vi.hoisted(() => ({
  inputs: null as unknown as StatusInputs,
  quote: { totalDuffs: 3_002_260, availableDuffs: 1_000_000 } as { totalDuffs: number; availableDuffs: number } | undefined,
  readiness: null as ShieldedReadiness | null,
  pools: { platform: 0, shielded: 0, shieldedHold: null } as unknown as PoolBalances,
}));

vi.mock("../../onboarding/model", async (original) => ({
  ...(await original<typeof import("../../onboarding/model")>()),
  useModel: (model: unknown) => model,
}));
vi.mock("../../api/queries", async (original) => ({
  ...(await original<typeof import("../../api/queries")>()),
  useBackend: () => ({ locale: "en-US" }),
  usePoolBalances: () => state.pools,
}));
vi.mock("../../coinjoin/queries", async (original) => ({
  ...(await original<typeof import("../../coinjoin/queries")>()),
  useCoinJoinStatus: () => ({ isSuccess: false, data: undefined }),
}));
vi.mock("../../dashpay/queries", async (original) => ({
  ...(await original<typeof import("../../dashpay/queries")>()),
  useStatusInputs: () => ({ inputs: state.inputs, retry: () => undefined }),
  useUsernameQuote: () => state.quote,
  useShieldedReadiness: (_walletId: string, enabled = true) => (enabled ? state.readiness : null),
  useRegistrations: () => ({ data: [], isSuccess: true, isError: false, refetch: async () => ({ isSuccess: true, data: [] }) }),
  useNamesRead: () => undefined,
}));

function renderPage(opts: {
  network?: NetworkKind;
  status?: DashPayStatus;
  availableDuffs?: number;
  discreet?: boolean;
  readiness?: ShieldedReadiness | null;
} = {}) {
  const kind = opts.network ?? "mainnet";
  const unitName = kind === "mainnet" ? "DASH" : "tDASH";
  state.inputs = {
    status: opts.status ?? { kind: "noIdentity", reason: null },
    statusError: false,
    main: undefined,
    registration: undefined,
    lock: "unlocked",
    syncPercent: null,
    date: (secs) => `day ${secs}`,
    amount: (duffs) => `${duffs / 1e8} ${unitName}`,
    discreet: opts.discreet ?? false,
  };
  state.quote = { totalDuffs: 3_002_260, availableDuffs: opts.availableDuffs ?? 1_000_000 };
  state.readiness = opts.readiness ?? null;
  state.pools = { platform: 0, shielded: 0, shieldedHold: null } as unknown as PoolBalances;
  return renderToStaticMarkup(
    createElement(JoinDashPayPage, {
      walletId: "w",
      network: { kind, dirName: kind, unitName },
    }),
  );
}

describe("JoinDashPayPage shortfall on mainnet", () => {
  beforeEach(() => {
    resetWizards();
    ui.set({ route: "joinDashPay", invitation: null });
  });

  it("shows the plain shortfall on mainnet when Shielded readiness is unread and balance is short", () => {
    const html = renderPage({ network: "mainnet", availableDuffs: 1_000_000, readiness: null });
    expect(html).toContain('data-testid="join-shortfall"');
    expect(html).toContain(JOIN_COPY.shortfall("0.031 DASH"));
    expect(html).not.toContain('data-testid="join-shielded-readiness"');
  });

  it("hides the shortfall on mainnet while syncing and shows it once synced", () => {
    const syncing = renderPage({ network: "mainnet", status: { kind: "noIdentity", reason: "waitingForSync" }, availableDuffs: 0 });
    expect(syncing).not.toContain('data-testid="join-shortfall"');

    const synced = renderPage({ network: "mainnet", status: { kind: "noIdentity", reason: null }, availableDuffs: 0 });
    expect(synced).toContain('data-testid="join-shortfall"');
    expect(synced).toContain(JOIN_COPY.shortfall("0.031 DASH"));
  });

  it("shows the plain shortfall on mainnet in discreet mode without revealing balances", () => {
    const html = renderPage({ network: "mainnet", availableDuffs: 1_000_000, discreet: true });
    expect(html).toContain('data-testid="join-shortfall"');
    expect(html).toContain(JOIN_COPY.shortfall("0.031 DASH"));
    expect(html).not.toContain("0.01 DASH");
  });

  it("keeps null meaning unread off mainnet while Shielded readiness has not loaded", () => {
    const html = renderPage({ network: "testnet", availableDuffs: 1_000_000, readiness: null });
    expect(html).not.toContain('data-testid="join-shortfall"');
  });
});
