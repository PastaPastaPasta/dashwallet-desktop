import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Balances } from "../api/generated/Balances";
import type { ListDisplay, ListSource } from "../components/emptyStates";
import { OnboardingModel } from "../onboarding/onboarding";
import { FakeWorld, NEXT_WALLET, PHRASE, seeded, status, WALLET_A } from "../onboarding/testWorld";
import { forgetBip39Restore, noteBip39Restore, restoredWithBip39, showsBip39EmptyHint, type EmptyWalletReading } from "./bip39Restore";

class MemoryStorage {
  items = new Map<string, string>();
  getItem = (key: string) => this.items.get(key) ?? null;
  setItem = (key: string, value: string) => void this.items.set(key, value);
  removeItem = (key: string) => void this.items.delete(key);
}

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal("localStorage", storage);
});

afterEach(() => vi.unstubAllGlobals());

const OTHER = "d4".repeat(32);

function unlockedWorld(): FakeWorld {
  const world = new FakeWorld();
  world.status = status({ walletsWithSecrets: [WALLET_A] });
  return world;
}

const make = (world: FakeWorld) => new OnboardingModel(world, "testnet", { random: seeded(42n), now: () => new Date(world.clock) });

async function restore(bip39: string) {
  const world = unlockedWorld();
  const model = make(world);
  await model.startRestore();
  await model.updateRestoreText(PHRASE);
  model.continueRestore();
  model.setBip39Passphrase(bip39);
  await model.finishRestore();
  expect(model.step).toBe("done");
  return model;
}

describe("the BIP39 restore mark", () => {
  it("is kept per wallet, once", () => {
    expect(restoredWithBip39(NEXT_WALLET)).toBe(false);
    noteBip39Restore(NEXT_WALLET);
    noteBip39Restore(NEXT_WALLET);
    expect(restoredWithBip39(NEXT_WALLET)).toBe(true);
    expect(restoredWithBip39(OTHER)).toBe(false);
    expect(JSON.parse(storage.items.get("dashwallet.bip39-restores")!)).toEqual([NEXT_WALLET]);
    noteBip39Restore(OTHER);
    forgetBip39Restore(NEXT_WALLET);
    expect(restoredWithBip39(NEXT_WALLET)).toBe(false);
    expect(restoredWithBip39(OTHER)).toBe(true);
    forgetBip39Restore(OTHER);
    expect(storage.items.has("dashwallet.bip39-restores")).toBe(false);
  });

  it("reads an unreadable or missing store as no mark, and a store that refuses writes loses only the mark", () => {
    storage.items.set("dashwallet.bip39-restores", "{not json");
    expect(restoredWithBip39(NEXT_WALLET)).toBe(false);
    storage.items.set("dashwallet.bip39-restores", JSON.stringify({ [NEXT_WALLET]: true }));
    expect(restoredWithBip39(NEXT_WALLET)).toBe(false);
    storage.setItem = () => {
      throw new Error("quota");
    };
    expect(() => noteBip39Restore(NEXT_WALLET)).not.toThrow();
    vi.unstubAllGlobals();
    vi.stubGlobal("localStorage", undefined);
    expect(restoredWithBip39(NEXT_WALLET)).toBe(false);
    expect(() => noteBip39Restore(NEXT_WALLET)).not.toThrow();
  });

  it("is noted by a restore with a BIP39 passphrase", async () => {
    await restore("25th word");
    expect(restoredWithBip39(NEXT_WALLET)).toBe(true);
  });

  it("is noted for an import that lands after the flow closed", async () => {
    const world = unlockedWorld();
    let release!: () => void;
    world.importGate = new Promise<void>((r) => (release = r));
    const model = make(world);
    await model.startRestore();
    await model.updateRestoreText(PHRASE);
    model.continueRestore();
    model.setBip39Passphrase("25th word");
    const finishing = model.finishRestore();
    await Promise.resolve();
    model.dispose();
    release();
    await finishing;
    expect(world.imports).toHaveLength(1);
    expect(restoredWithBip39(NEXT_WALLET)).toBe(true);
  });

  it("is not noted by a restore without one", async () => {
    await restore("");
    expect(restoredWithBip39(NEXT_WALLET)).toBe(false);
  });

  it("is not noted by a create with a BIP39 passphrase: a new wallet is empty anyway", async () => {
    const world = unlockedWorld();
    const model = make(world);
    await model.startCreate();
    model.setBip39Passphrase("25th word");
    model.confirmWrittenDown();
    for (const position of model.verifyChallenge) {
      const chip = model.verifyChips.find((c) => c.word === PHRASE.split(" ")[position] && !c.used)!;
      await model.select(chip.id);
    }
    expect(world.imports.map((i) => i.bip39Passphrase)).toEqual(["25th word"]);
    expect(restoredWithBip39(NEXT_WALLET)).toBe(false);
  });
});

describe("the empty-wallet BIP39 hint", () => {
  const core = (over: Partial<Balances> = {}): Balances => ({
    confirmed: 0,
    unconfirmed: 0,
    restoreHeld: 0,
    immature: 0,
    locked: 0,
    total: 0,
    coinjoin: 0,
    withheld: 0,
    catchingUp: false,
    heldUnfinished: 0,
    heldUnvalued: 0,
    heldAwaiting: false,
    ...over,
  });
  const answered: ListSource = { pending: false, failed: false, hasSnapshot: true, rowCount: 0, refreshing: false };
  const empty: EmptyWalletReading = { history: { kind: "empty" }, core: core(), pools: [0, 0], extras: [answered, answered] };

  it("shows for a BIP39 restore caught up with nothing anywhere, Shielded and Platform answered empty or not on this network", () => {
    expect(showsBip39EmptyHint(true, empty)).toBe(true);
    expect(showsBip39EmptyHint(true, { ...empty, pools: ["absent", "absent"], extras: [null, null] })).toBe(true);
    expect(showsBip39EmptyHint(false, empty)).toBe(false);
  });

  const histories: ListDisplay[] = [
    { kind: "arriving", why: "syncing" },
    { kind: "arriving", why: "starting" },
    { kind: "arriving", why: "pending" },
    { kind: "arriving", why: "stopped" },
    { kind: "arriving", why: "unreadable" },
    { kind: "failed" },
    { kind: "rows", incomplete: false },
    { kind: "rows", incomplete: true },
  ];
  it.each(histories)("not while Home's history is %o", (history) => {
    expect(showsBip39EmptyHint(true, { ...empty, history })).toBe(false);
  });

  const notEmpty: [string, Partial<EmptyWalletReading>][] = [
    ["Core's balance unread", { core: undefined }],
    ["Core's balance unreadable", { core: null }],
    ["Core still catching up", { core: core({ catchingUp: true }) }],
    ["a Core balance", { core: core({ total: 1 }) }],
    ["Shielded loading", { pools: ["loading", 0] }],
    ["Platform unreadable", { pools: [0, "failed"] }],
    ["a Platform balance", { pools: [0, 5] }],
    ["Platform activity not answered", { extras: [{ ...answered, hasSnapshot: false, pending: true }, answered] }],
    ["Shielded history failed", { extras: [answered, { ...answered, failed: true }] }],
    ["Platform activity read again", { extras: [{ ...answered, refreshing: true }, answered] }],
    ["Shielded history with rows", { extras: [answered, { ...answered, rowCount: 1 }] }],
  ];
  it.each(notEmpty)("not with %s", (_, over) => {
    expect(showsBip39EmptyHint(true, { ...empty, ...over })).toBe(false);
  });
});
