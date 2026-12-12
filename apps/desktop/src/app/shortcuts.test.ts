import { describe, expect, it } from "vitest";
import { available, defaultShortcuts, moveShortcut, moveShortcutTo, placeShortcut, SHORTCUTS, shownShortcuts, withShortcuts, type ShortcutContext } from "./shortcuts";

const base: ShortcutContext = { compact: false, walletConnect: false, joined: false, canLock: false, shielded: false, mainnet: true };
const phone: ShortcutContext = { ...base, compact: true };
const everything: ShortcutContext = { compact: true, walletConnect: true, joined: true, canLock: true, shielded: true, mainnet: true };

describe("Home's shortcuts", () => {
  it("shows what the bar always showed to a wallet that chose nothing", () => {
    expect(shownShortcuts(undefined, base)).toEqual(["receive", "send", "transfer", "backup"]);
    expect(shownShortcuts(undefined, phone)).toEqual(["receive", "send", "scan", "transfer"]);
    expect(shownShortcuts([], phone)).toEqual(defaultShortcuts(true));
  });

  it("offers a destination only where this build and this wallet have it", () => {
    expect(available(base)).not.toContain("walletConnect");
    expect(available(base)).not.toContain("payContact");
    expect(available(base)).not.toContain("lock");
    expect(available(everything)).toEqual(SHORTCUTS.map((s) => s.id));
  });

  it("offers Swap on mainnet only, and a saved Swap on testnet gives its slot to the next one", () => {
    const testnet = { ...phone, mainnet: false };
    expect(available(testnet)).not.toContain("swap");
    expect(shownShortcuts(["swap", "receive", "send", "scan"], testnet)).toEqual(["receive", "send", "scan", "transfer"]);
  });

  it("keeps the saved order and fills a slot whose destination is gone from the defaults", () => {
    expect(shownShortcuts(["walletConnect", "activity", "lock", "coinJoin"], everything)).toEqual(["walletConnect", "activity", "lock", "coinJoin"]);
    // WalletConnect off, Lock unavailable (no passphrase): their slots take the next defaults.
    expect(shownShortcuts(["walletConnect", "activity", "lock", "coinJoin"], phone)).toEqual(["activity", "coinJoin", "receive", "send"]);
  });

  it("opens a saved Gift cards shortcut as Stores, where gift cards are, once", () => {
    expect(shownShortcuts(["explore", "activity"], base)).toEqual(["stores", "activity", "receive", "send"]);
    expect(shownShortcuts(["explore", "stores", "activity"], base)).toEqual(["stores", "activity", "receive", "send"]);
  });

  it("skips ids this build does not know (a newer build's, a removed one) and duplicates", () => {
    expect(shownShortcuts(["aNewerBuildsId", "activity", "activity", "toString", "__proto__"], base)).toEqual(["activity", "receive", "send", "transfer"]);
  });

  it("puts a destination in a slot, swapping it with the slot it was in", () => {
    const bar = ["receive", "send", "scan", "transfer"] as const;
    expect(placeShortcut(bar, 1, "coinJoin")).toEqual(["receive", "coinJoin", "scan", "transfer"]);
    expect(placeShortcut(bar, 0, "transfer")).toEqual(["transfer", "send", "scan", "receive"]);
    expect(placeShortcut(bar, 2, "scan")).toEqual([...bar]);
  });

  it("moves a slot one place, and not past either end", () => {
    const bar = ["receive", "send", "scan", "transfer"] as const;
    expect(moveShortcut(bar, 1, -1)).toEqual(["send", "receive", "scan", "transfer"]);
    expect(moveShortcut(bar, 3, 1)).toEqual([...bar]);
    expect(moveShortcut(bar, 0, -1)).toEqual([...bar]);
  });

  it("saves per wallet, and Reset removes only that wallet's entry", () => {
    const map = withShortcuts({ other: ["activity"] }, "w", ["lock", "send", "scan", "receive"]);
    expect(map).toEqual({ other: ["activity"], w: ["lock", "send", "scan", "receive"] });
    expect(withShortcuts(map, "w", null)).toEqual({ other: ["activity"] });
  });

  it("drops removed wallets' bars only when the map would hold more than the settings keep", () => {
    const full = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`gone${i}`, ["send"]]));
    expect(Object.keys(withShortcuts(full, "gone0", ["scan"], ["w"]))).toHaveLength(256);
    const pruned = withShortcuts(full, "w", ["scan"], ["w", "gone7"]);
    expect(pruned).toEqual({ w: ["scan"], gone7: ["send"] });
  });
});

describe("moveShortcutTo", () => {
  it("takes a shortcut to another slot, the ones between moving over", () => {
    const bar = ["receive", "send", "scan", "transfer"] as const;
    expect(moveShortcutTo(bar, 0, 2)).toEqual(["send", "scan", "receive", "transfer"]);
    expect(moveShortcutTo(bar, 3, 0)).toEqual(["transfer", "receive", "send", "scan"]);
    expect(moveShortcutTo(bar, 1, 1)).toEqual([...bar]);
    expect(moveShortcutTo(bar, 1, 9)).toEqual([...bar]);
  });
});
