import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ShieldedCheckName, ShieldedReadiness } from "../../api/generated/types";
import type { usePoolBalances } from "../../api/queries";
import type { PayWithInputs } from "../../dashpay/payWith";
import { READINESS_FAILED, type StatusInputs } from "../../dashpay/status";
import type { RegistrationWizard } from "../../dashpay/wizard";
import { GrantModel } from "../../tools/grant";
import { autoSource, WizardSteps } from "./Registration";

type PoolBalances = ReturnType<typeof usePoolBalances>;

const state = vi.hoisted(() => ({
  core: { availableDuffs: 10e8, totalDuffs: 3_002_260 } as PayWithInputs["core"],
  pools: { platform: 5e8, shielded: 2e8, shieldedHold: null } as unknown as PoolBalances,
  readiness: null as ShieldedReadiness | null,
  platform: undefined as PayWithInputs["platform"],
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
vi.mock("../../dashpay/queries", async (original) => ({
  ...(await original<typeof import("../../dashpay/queries")>()),
  useUsernameQuote: () => state.core,
  useUsernameQuoteRead: () => ({ data: state.core ?? undefined, isError: false }),
  useShieldedReadiness: () => state.readiness,
  usePlatformSource: () => state.platform,
}));

const CHECKS: ShieldedCheckName[] = ["poolActive", "featureOn", "denomination", "balance", "noUnsettledSpend", "synced", "rested", "poolSize"];
const readiness = (failed: ShieldedCheckName | null, readyAt: number | null = null): ShieldedReadiness => ({
  denomination: "3000000000",
  checks: CHECKS.map((check) => ({ check, ready: check !== failed })),
  readyAt,
  poolNotes: failed === "poolSize" ? 120 : null,
  poolRequired: 250,
  change: "7000000000",
});

const wiz = {
  step: "source",
  source: null,
  setSource: () => undefined,
  pickSource: () => undefined,
  close: () => undefined,
  withoutPrivacy: () => undefined,
  grants: new GrantModel({} as never),
} as unknown as RegistrationWizard;

const inputs = {
  amount: (duffs: number) => `${duffs / 1e8} DASH`,
  discreet: false,
  date: () => "",
} as unknown as StatusInputs;

function renderStep(r: ShieldedReadiness | null, shieldedDuffs: number | null = 2e8, network: "testnet" | "mainnet" = "testnet") {
  state.readiness = r;
  state.pools = { platform: 5e8, shielded: shieldedDuffs, shieldedHold: null } as unknown as PoolBalances;
  return renderToStaticMarkup(createElement(WizardSteps, {
    wiz,
    walletId: "w",
    inputs,
    network: { kind: network, dirName: network, unitName: network === "mainnet" ? "DASH" : "tDASH" },
    onCore: () => undefined,
  }));
}

describe("PrivacyStep heading and body", () => {
  it("omits Shielded on mainnet even when a cached readiness quote is ready", () => {
    const html = renderStep(readiness(null), 2e8, "mainnet");
    expect(html).toContain('data-testid="pay-with-core"');
    expect(html).not.toContain('data-testid="pay-with-shielded"');
    expect(html).not.toContain('data-testid="privacy-body"');
  });

  it("uses Pay for your username and omits the privacy body when Shielded is not offered", () => {
    for (const r of [READINESS_FAILED, readiness("poolActive"), readiness("featureOn"), readiness("denomination")]) {
      const html = renderStep(r);
      expect(html).toContain('data-testid="registration-pay-with"');
      expect(html).toContain("Pay for your username");
      expect(html).not.toContain("Make your username private");
      expect(html).not.toContain('data-testid="privacy-body"');
      expect(html).not.toContain("Paying from your Shielded balance keeps your payment activity private");
      expect(html).toContain('data-testid="pay-with-core"');
      expect(html).toContain("Funds will be traceable to your username");
      expect(html).not.toContain('data-testid="pay-with-shielded"');
      expect(html).not.toContain('data-testid="privacy-shield-first"');
    }
  });

  it("keeps the privacy title, and no body under it, when Shielded is offered and can pay", () => {
    const html = renderStep(readiness(null));
    expect(html).toContain("Make your username private");
    expect(html).not.toContain('data-testid="privacy-body"');
    expect(html).toContain('data-testid="pay-with-shielded"');
    expect(html).toContain('data-testid="pay-with-core"');
  });

  it("keeps the privacy title, and no body under it, when Shielded is offered with a tip card", () => {
    for (const [r, bal] of [
      [readiness("balance"), 0],
      [readiness("balance"), 1_000_000],
      [readiness("rested", 1_700_000_000), 2e8],
      [readiness("poolSize"), 2e8],
      [readiness("synced"), 2e8],
    ] as const) {
      const html = renderStep(r, bal);
      expect(html).toContain("Make your username private");
      expect(html).not.toContain('data-testid="privacy-body"');
      expect(html).toContain('data-testid="privacy-tip"');
    }
  });
});

describe("autoSource: a phone's choice of where a username is paid from", () => {
  const row = (source: "core" | "platform" | "shielded", reason: string | null = null) => ({ source, label: source, balance: "1 DASH", reason });
  const core = row("core");

  it("pays from Shielded when it can pay now", () => {
    expect(autoSource({ kind: "sources", rows: [row("shielded"), core], preselect: "shielded", platform: null }, core, "read")).toBe("shielded");
  });

  it("pays from the Dash wallet when Shielded cannot (or is not offered) and the Dash wallet can", () => {
    expect(autoSource({ kind: "sources", rows: [core], preselect: null, platform: null }, core, "read")).toBe("core");
    expect(autoSource({ kind: "tip", tip: { kind: "nothing", title: "", text: "" }, shieldFirst: true, platform: null }, core, "read")).toBe("core");
  });

  it("waits while a source is still being read", () => {
    expect(autoSource({ kind: "loading", platform: null }, core, "read")).toBe("wait");
    expect(autoSource({ kind: "sources", rows: [core], preselect: null, platform: null }, core, "reading")).toBe("wait");
  });

  it("keeps the step when neither can pay, or the Dash wallet's quote was refused", () => {
    const short = row("core", "Not enough here.");
    expect(autoSource({ kind: "sources", rows: [short], preselect: null, platform: null }, short, "read")).toBeNull();
    expect(autoSource({ kind: "tip", tip: { kind: "nothing", title: "", text: "" }, shieldFirst: true, platform: null }, short, "read")).toBeNull();
    expect(autoSource({ kind: "sources", rows: [core], preselect: null, platform: null }, core, "failed")).toBeNull();
  });
});
