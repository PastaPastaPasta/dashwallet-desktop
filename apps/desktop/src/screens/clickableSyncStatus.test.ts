import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NameAvailability } from "../api/generated/NameAvailability";
import type { RegistrationQuote } from "../api/generated/RegistrationQuote";
import type { SyncStatus } from "../api/generated/SyncStatus";
import type { UsernameCheck } from "../api/generated/UsernameCheck";
import { ui } from "../app/ui";
import { StatusBar } from "../components/shell";
import { homeCard, type StatusInputs } from "../dashpay/status";
import { RegistrationWizard } from "../dashpay/wizard";
import { DashPayCard, defaultCardAction } from "./dashpay/DashPayCard";
import { WizardSteps } from "./dashpay/Registration";

const mockState = vi.hoisted(() => ({
  check: {
    valid: true,
    normalized: "a11ce-77",
    contested: false,
    rules: [
      { rule: "minLength", passed: true },
      { rule: "maxLength", passed: true },
      { rule: "allowedCharacters", passed: true },
      { rule: "noEdgeHyphen", passed: true },
      { rule: "noDoubleHyphen", passed: true },
    ],
  } as UsernameCheck | undefined,
  availability: { kind: "available", contested: false } as NameAvailability | undefined,
  pending: false,
  quote: {
    contested: false,
    lockDuffs: 3_000_000,
    feeDuffs: 2_260,
    totalDuffs: 3_002_260,
    remainingCredits: "1000000000",
    availableDuffs: 10e8,
    grant: { maxDuffs: 3_002_261, maxCredits: "2000000000" },
    readiness: null,
    platform: null,
  } as RegistrationQuote,
}));

vi.mock("../api/queries", async (original) => ({
  ...(await original<typeof import("../api/queries")>()),
  useBackend: () => ({ locale: "en-US" }),
  usePoolBalances: () => ({ platform: 0, shielded: 0, shieldedHold: null }),
}));

vi.mock("../onboarding/model", async (original) => ({
  ...(await original<typeof import("../onboarding/model")>()),
  useModel: (model: unknown) => model,
}));

vi.mock("../dashpay/queries", async (original) => ({
  ...(await original<typeof import("../dashpay/queries")>()),
  useNameChecks: () => ({ check: mockState.check, availability: mockState.availability, pending: mockState.pending }),
  useUsernameCheck: () => ({ data: mockState.check }),
  useLabelQuote: () => ({ data: mockState.quote, dataUpdatedAt: Date.now(), isError: false, error: null, refetch: vi.fn() }),
  useNameCredits: () => ({ data: undefined, isError: false, error: null }),
  useShieldedReadiness: () => null,
  usePlatformSource: () => undefined,
  useUsernameQuote: () => mockState.quote,
}));

function captureTree<P extends object>(Component: (props: P) => ReactNode, props: P): { tree: ReactNode; html: string } {
  let tree: ReactNode = null;
  function Capture() {
    tree = Component(props);
    return tree;
  }
  const html = renderToStaticMarkup(createElement(Capture));
  return { tree, html };
}

function findByTestId(node: ReactNode, testId: string): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByTestId(child, testId);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props["data-testid"] === testId) return el;
  return findByTestId(el.props.children as ReactNode, testId);
}

function findByType(node: ReactNode, type: string): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByType(child, type);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === type) return el;
  return findByType(el.props.children as ReactNode, type);
}

const SYNCING: SyncStatus = {
  running: true,
  caughtUp: false,
  activePhase: "filters",
  phases: [
    { phase: "headers", currentHeight: 1000, targetHeight: 1000, done: true },
    { phase: "filterHeaders", currentHeight: 1000, targetHeight: 1000, done: true },
    { phase: "filters", currentHeight: 600, targetHeight: 1000, done: false },
    { phase: "masternodes", currentHeight: 0, targetHeight: 1000, done: false },
  ],
  tipHeight: 1000,
  tipTime: 1_700_000_000,
  chainlockHeight: 1000,
  connectedPeers: 8,
  secondsSinceProgress: 0,
};

const UNLOCKED = {
  state: "unlocked" as const,
  encrypted: true,
  quickUnlockEnrolled: false,
  failedAttempts: 0,
  retryAfterSecs: null,
  walletsWithSecrets: ["w1"],
};

function waitingInputs(reason: "waitingForSync" | null = "waitingForSync"): StatusInputs {
  return {
    status: { kind: "noIdentity", reason },
    statusError: false,
    main: undefined,
    registration: undefined,
    lock: "unlocked",
    syncPercent: reason === "waitingForSync" ? 65.0 : null,
    date: String,
    amount: (duffs) => `${duffs / 1e8} tDASH`,
    discreet: false,
  };
}

function makeWizard() {
  const api = {
    startRegistration: vi.fn(),
    registerName: vi.fn(),
    authorize: vi.fn(),
    lockStatus: vi.fn(),
    paymentAuthentication: vi.fn(),
  };
  const wiz = new RegistrationWizard(api as never, "w1");
  return { wiz, api };
}

afterEach(() => {
  ui.set({ dialog: null, route: "home" });
});

describe("clickable sync status controls", () => {
  it("Home DashPay waiting pill is a button with an accessible name that opens Sync progress", () => {
    const card = homeCard(waitingInputs("waitingForSync"))!;
    expect(card.state).toBe("joinWaiting");
    expect(card.action).toMatchObject({ kind: "join", disabled: false });

    const { tree, html } = captureTree(DashPayCard, {
      card,
      onAction: (kind) => defaultCardAction(kind, () => {}, () => {}),
    });
    expect(html).toContain('<button type="button" class="dashpay-card-note" data-testid="dashpay-card-note"');
    expect(html).toContain('aria-label="Available after sync finishes · 65.0% — Show sync progress"');

    const pill = findByTestId(tree, "dashpay-card-note");
    expect(pill).not.toBeNull();
    expect(pill!.type).toBe("button");
    expect(pill!.props.type).toBe("button");

    expect(ui.get().dialog).toBeNull();
    (pill!.props.onClick as () => void)();
    expect(ui.get().dialog).toBe("sync");
  });

  it("bottom status bar sync indicator is a button with an accessible name that opens Sync progress", () => {
    const openSync = () => ui.set({ dialog: "sync" });
    const { tree, html } = captureTree(StatusBar, {
      sync: SYNCING,
      lock: UNLOCKED,
      unitName: "tDASH",
      hd: true,
      onUnlock: () => {},
      onSync: openSync,
    });
    const trigger = findByTestId(tree, "status-sync-trigger");
    expect(trigger).not.toBeNull();
    expect(trigger!.type).toBe("button");
    expect(trigger!.props.type).toBe("button");
    expect(trigger!.props["aria-label"]).toBe("Synchronizing with network… 65.0% — Show sync progress");

    expect(ui.get().dialog).toBeNull();
    (trigger!.props.onClick as () => void)();
    expect(ui.get().dialog).toBe("sync");

    expect(html).toContain('data-testid="status-sync-trigger"');
    expect(html).toContain('data-testid="status-state"');
    expect(html).toContain("Synchronizing with network…");
    expect(html).toContain("65.0%");
  });
});

describe("username flow mid-sync", () => {
  it("shows read-only DPNS availability while keeping registration disabled with a reason and way back", () => {
    const { wiz, api } = makeWizard();
    wiz.begin({ kind: "core" }, "name");
    wiz.setLabel("alice-77");
    const nextSpy = vi.spyOn(wiz, "next");

    const { html: syncingHtml } = captureTree(WizardSteps, { wiz, walletId: "w1", inputs: waitingInputs("waitingForSync"), network: "testnet" });
    expect(syncingHtml).toContain('data-testid="registration-name"');
    expect(syncingHtml).toContain("Username available");
    expect(syncingHtml).toContain('data-testid="registration-sync-wait"');
    expect(syncingHtml).toContain("You can check username availability now. Creating and paying for a username is available after sync finishes.");
    expect(syncingHtml).toMatch(/data-testid="registration-next"[^>]*disabled=""/);
    expect(syncingHtml).toContain('data-testid="registration-cancel"');
    expect(api.startRegistration).not.toHaveBeenCalled();

    // Render NameStep's element directly from WizardSteps' child to verify form submit stays blocked and Cancel returns.
    const { tree: wizardTree } = captureTree(WizardSteps, { wiz, walletId: "w1", inputs: waitingInputs("waitingForSync"), network: "testnet" });
    const nameChild = (wizardTree as ReactElement<{ children: ReactNode[] }>).props.children.find((c) => isValidElement(c)) as ReactElement<Record<string, unknown>>;
    const { tree: nameTree } = captureTree(nameChild.type as (p: Record<string, unknown>) => ReactNode, nameChild.props);
    const form = findByType(nameTree, "form");
    expect(form).not.toBeNull();
    (form!.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
    expect(nextSpy).not.toHaveBeenCalled();
    expect(wiz.step).toBe("name");

    const cancel = findByTestId(nameTree, "registration-cancel");
    expect(cancel).not.toBeNull();
    (cancel!.props.onClick as () => void)();
    expect(wiz.step).toBeNull();

    // Once sync finishes, the sync-wait notice clears and Continue becomes enabled.
    wiz.begin({ kind: "core" }, "name");
    wiz.setLabel("alice-77");
    const { html: syncedHtml } = captureTree(WizardSteps, { wiz, walletId: "w1", inputs: waitingInputs(null), network: "testnet" });
    expect(syncedHtml).not.toContain('data-testid="registration-sync-wait"');
    expect(syncedHtml).not.toMatch(/data-testid="registration-next"[^>]*disabled=""/);
  });

  it("defensively disables Confirm & pay if waitingForSync is active on step 2", () => {
    const { wiz, api } = makeWizard();
    wiz.begin({ kind: "core" }, "name");
    wiz.setLabel("alice-77");
    wiz.next(false);
    expect(wiz.step).toBe("confirm");

    const html = renderToStaticMarkup(
      createElement(WizardSteps, { wiz, walletId: "w1", inputs: waitingInputs("waitingForSync"), network: "testnet" }),
    );
    expect(html).toContain('data-testid="registration-sync-wait"');
    expect(html).toMatch(/data-testid="registration-pay"[^>]*disabled=""/);
    expect(api.startRegistration).not.toHaveBeenCalled();
    expect(api.registerName).not.toHaveBeenCalled();
  });
});
