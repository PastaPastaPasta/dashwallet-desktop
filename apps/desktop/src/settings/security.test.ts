// Settings ▸ Security's view models (QT-111, IOS-009, IOS-015, IOS-016, IOS-108, IOS-109): the
// Swift `SecurityViewModel` and `AskPassphraseDialog` tests, ported by parity ID, over the
// fixture backend (the engine's rules as src/fixture models them).

import { clearMocks } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import { IpcBackend } from "../api/tauri";
import { installFixture, type FixtureHandle } from "../fixture";
import { FIXTURE_PASSPHRASE as PASS, SECOND_WALLET_ID, type ScenarioName } from "../fixture/scenarios";
import { LockText } from "../onboarding/lock";
import { WRONG_PASSPHRASE } from "../onboarding/model";
import { PassphraseText } from "../onboarding/passphrase";
import { DEFAULT_PREFS, ui } from "../app/ui";
import { noteFunded } from "../app/backupReminder";
import { legacyNote } from "../history/notes";
import { AUTO_LOCK_CHOICES, ChangePassphraseModel, EncryptModel, PaymentAuthModel, SecurityText, SpendLimitModel, WipeModel } from "./security";

let fixture: FixtureHandle;
let b: IpcBackend;
function install(scenario: ScenarioName) {
  fixture = installFixture({ scenario });
  b = new IpcBackend("fixture", () => fixture.now, fixture.locale);
}
beforeEach(() => {
  vi.stubGlobal("window", globalThis);
  install("funded");
});
afterEach(() => {
  clearMocks();
  vi.unstubAllGlobals();
});

describe("encrypt wallet", () => {
  it("QT111_encryptWallet", async () => {
    install("unencrypted");
    const model = new EncryptModel(b);
    await model.encrypt("new-pass", "other");
    expect(model.error).toBe(PassphraseText.mismatch);
    await model.encrypt("", "");
    expect(model.error).toBe(PassphraseText.empty);
    await model.encrypt("new-pass", "new-pass");
    expect(model.step).toBe("done");
    // The engine leaves the vault locked; the new passphrase unlocks it.
    expect(await b.lockStatus()).toMatchObject({ state: "locked", encrypted: true });
    expect((await b.unlock("new-pass")).state).toBe("unlocked");
  });

  it("QT111_alreadyEncryptedIsRefused", async () => {
    const model = new EncryptModel(b);
    await model.encrypt("x", "x");
    expect(model.step).toBe("form");
    // An encrypted vault does not issue changeCredential without the passphrase, so Encrypt
    // never reaches the "already encrypted" refusal.
    expect(model.error).toBe("Enter your wallet passphrase.");
    expect(fixture.world.passphrase).toBe(PASS);
  });
});

describe("change passphrase", () => {
  it("QT111_changePassphrase", async () => {
    const model = new ChangePassphraseModel(b);
    await model.load();
    await model.change(PASS, "next", "nxet");
    expect(model.message).toBe(PassphraseText.mismatch);
    // The new passphrase is checked first: no vault attempt is counted for it.
    expect(fixture.world.lock.failedAttempts).toBe(0);
    await model.change(PASS, PASS, PASS);
    expect(model.message).toBe(SecurityText.sameAsOld);
    await model.change(PASS, "next", "next");
    expect(model.done).toBe(true);
    expect(fixture.world.passphrase).toBe("next");
  });

  it("QT111_aWrongCurrentPassphraseCountsAsAnAttempt", async () => {
    const model = new ChangePassphraseModel(b);
    await model.load();
    await model.change("wrong", "next", "next");
    expect(model.done).toBe(false);
    expect(model.message).toBe(`${WRONG_PASSPHRASE} ${LockText.attemptsRemaining(7)}`);
    expect(fixture.world.passphrase).toBe(PASS);
    model.edited();
    expect(model.message).toBe(`${WRONG_PASSPHRASE} ${LockText.attemptsRemaining(7)}`);
  });
});

describe("the spending limit", () => {
  it("saves one of the options with the passphrase", async () => {
    const model = new SpendLimitModel(b);
    await model.load();
    expect(model.limit).toBe(50_000_000);
    model.ask(10_000_000);
    expect(model.pending).toBe(10_000_000);
    await model.confirm(PASS);
    expect(model.limit).toBe(10_000_000);
    expect(model.pending).toBeNull();
    expect((await b.quickUnlockPolicy()).spendLimitDuffs).toBe(10_000_000);
  });

  it("#173 item 10: a limit the engine can't read shows as such, and the same value can be set again", async () => {
    fixture.world.spendLimitUnreadable = true;
    const model = new SpendLimitModel(b);
    await model.load();
    // Not the old 0.5 DASH as current: the limit in force is 0, and the engine says why.
    expect(model.unreadable).toBe(true);
    expect(model.limit).toBe(0);
    // The value shown before can be set again (a readable limit ignores asking for itself).
    model.ask(50_000_000);
    expect(model.pending).toBe(50_000_000);
    await model.confirm(PASS);
    expect(model.unreadable).toBe(false);
    expect(model.limit).toBe(50_000_000);
    const policy = await b.quickUnlockPolicy();
    expect([policy.spendLimitDuffs, policy.spendLimitUnreadable]).toEqual([50_000_000, false]);
    // Readable again: asking for the current value is no change.
    model.ask(50_000_000);
    expect(model.pending).toBeNull();
  });

  it("an unreadable limit can be set to 0, the value it shows, which keeps every payment asking", async () => {
    fixture.world.spendLimitUnreadable = true;
    const model = new SpendLimitModel(b);
    await model.load();
    expect([model.limit, model.unreadable]).toEqual([0, true]);
    model.ask(0);
    expect(model.pending).toBe(0);
    await model.confirm(PASS);
    const policy = await b.quickUnlockPolicy();
    expect([policy.spendLimitDuffs, policy.spendLimitUnreadable]).toEqual([0, false]);
    expect([model.limit, model.unreadable]).toEqual([0, false]);
  });

  it("an unreadable limit is reported in a mixing-only unlock too, and quick unlock pays nothing", async () => {
    fixture.world.spendLimitUnreadable = true;
    fixture.world.lock = { ...fixture.world.lock, state: "unlockedMixingOnly", quickUnlockEnrolled: true };
    const policy = await b.quickUnlockPolicy();
    expect([policy.spendLimitDuffs, policy.spendLimitUnreadable]).toEqual([0, true]);
    await expect(b.authorize({ kind: "spend", maxDuffs: 1 }, fixture.world.wallets[0].summary.walletId, { kind: "quickUnlock", wrapKey: "00".repeat(32) })).rejects.toMatchObject({
      code: "vault.credential_required",
    });
  });
});

describe("payment authentication", () => {
  it("IOS016_requireAuthenticationAndAutohideBalance", async () => {
    const model = new PaymentAuthModel(b);
    await model.load();
    expect(model.on).toBe(true);
    model.ask(false);
    expect(model.pending).toBe(false);
    await model.confirm("wrong");
    expect(model.on).toBe(true);
    expect(model.lock.message).toContain(WRONG_PASSPHRASE);
    await model.confirm(PASS);
    expect(model.on).toBe(false);
    expect(model.pending).toBeNull();
    expect(await b.paymentAuthentication()).toBe(false);
    // Asking for the value it has asks nothing.
    model.ask(false);
    expect(model.pending).toBeNull();
  });

  it("IOS016_theQuestionStaysWhileThePassphraseIsChecked", async () => {
    const model = new PaymentAuthModel(b);
    await model.load();
    model.ask(false);
    const release = fixture.hold("authorize");
    const confirming = model.confirm(PASS);
    await vi.waitFor(() => expect(fixture.calls).toContain("authorize"));
    // The sheet's close is refused while busy (D31).
    expect(model.busy).toBe(true);
    model.cancel();
    expect(model.pending).toBe(false);
    // The card unmounted anyway: the late grant changes nothing and is revoked.
    model.dispose();
    release();
    await confirming;
    expect(fixture.calls).not.toContain("set_payment_authentication");
    expect(fixture.calls).toContain("revoke_grant");
    expect(await b.paymentAuthentication()).toBe(true);
  });
});

describe("auto lock", () => {
  it("IOS015_autoLockDefaultsToNeverAndIsSet", () => {
    expect(AUTO_LOCK_CHOICES[0]).toEqual({ secs: null, label: "Never" });
    // iOS's "Immediately" has no desktop meaning (D12).
    expect(AUTO_LOCK_CHOICES.map((c) => c.secs)).toEqual([null, 60, 300, 3600, 86_400]);
  });
});

const choose = (language: string | null) => ui.set({ prefs: { ...DEFAULT_PREFS, language } });

/** A wipe at its passphrase step, on `api` (the backend, or one with a call replaced). */
async function wipeReady(api: Backend = b) {
  const model = new WipeModel(api);
  await model.load();
  model.accept(SecurityText.wipeAcceptPhrase);
  return model;
}

describe("wipe", () => {
  it("IOS009_existingDataPromptAndDeleteAllWithTypedSentence", async () => {
    install("two-wallets");
    const model = new WipeModel(b);
    await model.load();
    model.accept("I accept");
    expect(model.error).toBe(SecurityText.acceptPhraseMismatch);
    expect(model.step).toBe("sentence");
    model.accept(`  ${SecurityText.wipeAcceptPhrase} `);
    expect(model.step).toBe("passphrase");
    await model.wipe("wrong");
    expect(model.step).toBe("passphrase");
    expect(fixture.world.wallets).toHaveLength(2);
    await model.wipe(PASS);
    expect(model.step).toBe("done");
    expect(fixture.world.wallets).toEqual([]);
    expect(fixture.world.lock.state).toBe("noVault");
  });

  it("the typed sentence is the app language's, read at check time; English always works", async () => {
    install("two-wallets");
    const model = new WipeModel(b);
    await model.load();
    const english = SecurityText.wipeAcceptPhrase;
    try {
      choose("ar-XB");
      const rtl = SecurityText.wipeAcceptPhrase;
      expect(rtl).not.toBe(english);
      model.accept(`\t${rtl.normalize("NFD")}  `);
      expect(model.step).toBe("passphrase");
      const other = new WipeModel(b);
      await other.load();
      model.cancel();
      choose("en-XA");
      other.accept(rtl);
      expect(other.error).toBe(SecurityText.acceptPhraseMismatch);
      other.accept(SecurityText.wipeAcceptPhrase);
      expect(other.step).toBe("passphrase");
      const third = new WipeModel(b);
      await third.load();
      choose("ar-XB");
      third.accept(english);
      expect(third.step).toBe("passphrase");
    } finally {
      choose(null);
    }
  });

  it("case and inner spacing must match the sentence", async () => {
    install("two-wallets");
    const model = new WipeModel(b);
    await model.load();
    model.accept(SecurityText.wipeAcceptPhrase.toUpperCase());
    expect(model.step).toBe("sentence");
    model.accept(SecurityText.wipeAcceptPhrase.replace(" ", "  "));
    expect(model.step).toBe("sentence");
    expect(model.error).toBe(SecurityText.acceptPhraseMismatch);
  });

  it("IOS109_wipeRemovesClosedWalletsToo", async () => {
    install("two-wallets");
    await b.unloadWallet(SECOND_WALLET_ID);
    const model = new WipeModel(b);
    await model.load();
    model.accept(SecurityText.wipeAcceptPhrase);
    await model.wipe(PASS);
    expect(model.step).toBe("done");
    expect(fixture.world.wallets).toEqual([]);
  });

  it("IOS109_aFailedRemovalStopsBeforeTheVaultIsDestroyed", async () => {
    install("two-wallets");
    fixture.fail("remove_wallet", "none");
    const model = new WipeModel(b);
    await model.load();
    model.accept(SecurityText.wipeAcceptPhrase);
    await model.wipe(PASS);
    expect(model.step).toBe("stopped");
    expect(model.error).toMatch(/^Main could not be removed: .* Nothing was deleted\.$/);
    expect(fixture.calls).not.toContain("destroy_vault");
    expect(fixture.world.lock.state).toBe("unlocked");
  });

  it("IOS109_aClosedWalletThatCannotOpenStopsTheWipeBeforeAnyRemoval", async () => {
    install("two-wallets");
    await b.unloadWallet(SECOND_WALLET_ID);
    fixture.fail("load_wallet", "none");
    const model = new WipeModel(b);
    await model.load();
    model.accept(SecurityText.wipeAcceptPhrase);
    await model.wipe(PASS);
    expect(model.step).toBe("stopped");
    expect(model.error).toMatch(/Nothing was deleted\.$/);
    expect(fixture.calls).not.toContain("remove_wallet");
    expect(fixture.world.wallets).toHaveLength(2);
  });

  it("IOS109_aWipeNeedsTheListOfEveryWallet", async () => {
    install("two-wallets");
    await b.unloadWallet(SECOND_WALLET_ID);
    fixture.fail("wallet_load_states", "call");
    const model = await wipeReady();
    await model.wipe(PASS);
    // listWallets holds only the open wallet: a wipe built on it would delete Main, keep the
    // closed one and fail at the vault (D32).
    expect(model.step).toBe("stopped");
    expect(model.error).toMatch(/^The list of every wallet could not be read: .* Nothing was deleted\.$/);
    expect(fixture.calls).not.toContain("remove_wallet");
    expect(fixture.world.wallets).toHaveLength(2);
  });

  it("IOS109_aVaultThatCannotBeDeletedStopsTheWipeAndATryAgainFinishesIt", async () => {
    const model = await wipeReady();
    fixture.fail("destroy_vault", "call");
    await model.wipe(PASS);
    expect(model.step).toBe("stopped");
    expect(model.error).toMatch(/^Every wallet was removed, but the vault could not be fully deleted: .* Try again\. If you close this instead, part of it may stay on this computer/);
    expect(fixture.world.wallets).toEqual([]);
    expect(fixture.world.lock.state).not.toBe("noVault");
    fixture.fail("destroy_vault", null);
    model.retry();
    expect(model.step).toBe("passphrase");
    await model.wipe(PASS);
    expect(model.step).toBe("done");
    expect(fixture.world.lock.state).toBe("noVault");
  });

  it("IOS109_theWipeIsDoneOnlyWhenTheDeletionAnswersNoVault", async () => {
    // The engine answers the deletion with a vault still there: the wipe is not done (D33).
    const api: Backend = Object.create(b);
    api.destroyVault = async (c) => ({ ...(await b.destroyVault(c)), state: "unlocked" });
    const model = await wipeReady(api);
    await model.wipe(PASS);
    expect(model.step).toBe("stopped");
    expect(model.error).toMatch(/^Every wallet was removed, but the vault could not be fully deleted\. Try again\./);
  });

  it("IOS109_aFailedStatusReadAfterTheDeletionStillEndsTheWipe", async () => {
    const model = await wipeReady();
    // The deletion's own answer says noVault; a later read of the status would fail (D43).
    fixture.fail("lock_status", "call");
    await model.wipe(PASS);
    expect(model.step).toBe("done");
    expect(fixture.world.lock.state).toBe("noVault");
  });

  it("IOS109_aSecondFailedDeletionStopsAgainAndSaysWhy", async () => {
    const model = await wipeReady();
    fixture.fail("destroy_vault", "call");
    await model.wipe(PASS);
    model.retry();
    // No wallet is left: the retry's passphrase check is the deletion itself, and its failure
    // is the vault's, not the passphrase's (D44).
    await model.wipe(PASS);
    expect(model.step).toBe("stopped");
    expect(model.error).toMatch(/^Every wallet was removed, but the vault could not be fully deleted: /);
    expect(model.lock.message).toBeNull();
    // A wrong passphrase still stays on the passphrase step.
    fixture.fail("destroy_vault", null);
    model.retry();
    await model.wipe("wrong");
    expect(model.step).toBe("passphrase");
    expect(model.lock.message).toContain(WRONG_PASSPHRASE);
  });

  it("IOS109_aClosedSheetDuringThePassphraseDeletesNothing", async () => {
    const model = await wipeReady();
    const release = fixture.hold("authorize");
    const wiping = model.wipe(PASS);
    await vi.waitFor(() => expect(fixture.calls).toContain("authorize"));
    model.cancel();
    release();
    await wiping;
    expect(fixture.calls).not.toContain("remove_wallet");
    expect(fixture.calls).toContain("revoke_grant");
    expect(fixture.world.wallets).toHaveLength(1);
  });

  it("IOS109_aSheetMountedAgainStillWipes", async () => {
    const model = await wipeReady();
    // StrictMode runs the sheet's cleanup once and mounts the same model again (D37).
    model.cancel();
    await model.wipe(PASS);
    expect(model.step).toBe("done");
    expect(fixture.world.lock.state).toBe("noVault");
  });

  it("IOS109_aSecondClickStartsNoSecondWipe", async () => {
    install("unencrypted");
    const model = await wipeReady();
    const release = fixture.hold("wallet_load_states");
    const before = model.version();
    const first = model.wipe("");
    await vi.waitFor(() => expect(fixture.calls).toContain("wallet_load_states"));
    // The list is still being read: the sheet, told so, stays open and a second click does
    // nothing (D41).
    expect(model.busy).toBe(true);
    expect(model.version()).toBeGreaterThan(before);
    const second = model.wipe("");
    release();
    await Promise.all([first, second]);
    expect(fixture.calls.filter((c) => c === "wallet_load_states")).toHaveLength(1);
    expect(model.step).toBe("done");
    expect(model.busy).toBe(false);
  });

  it("IOS109_theWarningSaysHowEachKindOfWalletComesBack", () => {
    expect(SecurityText.wipeMessage).toMatch(/recovery phrase, or from a backup or export you kept/);
    expect(SecurityText.wipeMessage).toMatch(/watch-only wallet comes back with its extended public key/);
    // MG-06 D23: a paid proposal outlives the removal.
    expect(SecurityText.wipeMessage).toMatch(/proposal you paid for is kept/);
    expect(SecurityText.wipeMessage).not.toMatch(/only your recovery phrase/);
  });

  it("IOS109_aStoppedWipeSaysWhatItAlreadyRemoved", () => {
    expect(SecurityText.wipeStopped("Main", "Busy.", 0)).toBe("Main could not be removed: Busy. Nothing was deleted.");
    expect(SecurityText.wipeStopped("C", "Busy.", 1)).toBe("C could not be removed: Busy. The wallet before it was removed; the others and the vault were kept.");
    expect(SecurityText.wipeStopped("D", "Busy.", 2)).toMatch(/The 2 wallets before it were removed;/);
  });

  it("IOS109_anUnencryptedVaultNeedsNoPassphrase", async () => {
    install("unencrypted");
    const model = new WipeModel(b);
    await model.load();
    expect(model.encrypted).toBe(false);
    model.accept(SecurityText.wipeAcceptPhrase);
    await model.wipe("");
    expect(model.step).toBe("done");
    expect(fixture.world.lock.state).toBe("noVault");
  });

  it("IOS109_wipePurgesLocalWalletNotesAndMetadata", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return store.size;
      },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    const wid = fixture.world.wallets[0].summary.walletId;
    localStorage.setItem(`dashpay.tx-note.${wid}.tx-1`, "Sensitive note");
    noteFunded(wid, 1000);
    localStorage.setItem(`dashpay.coinjoin.explainer.seen:${wid}`, "1");
    localStorage.setItem("dashpay.last-wallet:testnet", wid);

    const model = await wipeReady();
    await model.wipe(PASS);
    expect(model.step).toBe("done");
    expect(legacyNote(wid, "tx-1")).toBeNull();
    expect(store.has("dashwallet.backup-reminders")).toBe(false);
    expect(store.has(`dashpay.coinjoin.explainer.seen:${wid}`)).toBe(false);
    expect(store.has("dashpay.last-wallet:testnet")).toBe(false);
  });
});
