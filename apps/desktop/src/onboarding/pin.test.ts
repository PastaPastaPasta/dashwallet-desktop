// The app PIN (briefs/pin-unlock.md): the seam's marker, the lock model's PIN wording, the confirm
// sheet's refusal for a PIN, and onboarding's Set PIN and "Use Face ID?".

import { describe, expect, it } from "vitest";
import { isPinCredential, isPinWallet, isWellFormedPin, PIN_LENGTH, pinCredential } from "../app/pin";
import { authRefusal } from "../screens/pay/model";
import { BIOMETRIC_CREDENTIAL, devicePrompt, engineCredential } from "../app/deviceUnlock";
import { waitText } from "../components/PinPad";
import { t } from "../i18n";
import { LockModel } from "./lock";
import { OnboardingModel } from "./onboarding";
import { appError, FakeWorld, PHRASE, seeded, status, WALLET_A } from "./testWorld";

const PIN = "123456";
const WORDS = PHRASE.split(" ");

describe("the PIN's credential marker", () => {
  it("is six digits, and only the marker reads as one", () => {
    expect(PIN_LENGTH).toBe(6);
    const marker = pinCredential(PIN);
    expect(isPinCredential(marker)).toBe(true);
    expect(isPinCredential(PIN)).toBe(false);
    expect(isPinCredential(null)).toBe(false);
    expect(isWellFormedPin(PIN)).toBe(true);
    for (const bad of ["12345", "1234567", "12a456", ""]) expect(isWellFormedPin(bad)).toBe(false);
  });

  it("a PIN wallet is the status's `pin`", () => {
    const status = { available: true, reason: null, biometrics: true, protected: true, keyLost: false, biometricUnlock: true, pin: true, pinWaitSecs: null, pinAttemptsLeft: null };
    expect(isPinWallet(null)).toBe(false);
    expect(isPinWallet(status)).toBe(true);
    expect(isPinWallet({ ...status, pin: false })).toBe(false);
  });
});

function lockedWorld(): FakeWorld {
  const world = new FakeWorld();
  world.passphrase = pinCredential(PIN);
  world.status = status({ state: "locked", walletsWithSecrets: [WALLET_A] });
  return world;
}

async function lockModel(world: FakeWorld) {
  const model = new LockModel(world, world.now);
  await model.load();
  return model;
}

describe("the lock model with a PIN (docs/design/MOBILE-UNLOCK.md, App PIN error codes)", () => {
  it("a wrong PIN says nothing while attempts are many", async () => {
    const world = lockedWorld();
    const model = await lockModel(world);
    world.unlockErrors = [appError("app.pin_wrong", { kind: "pinWrong", attemptsLeft: null })];
    expect(await model.unlock(pinCredential("000000"), false)).toBe(false);
    expect(model.pin).toBe(true);
    expect(model.message).toBeNull();
  });

  it("counts the last three attempts", async () => {
    const world = lockedWorld();
    const model = await lockModel(world);
    world.unlockErrors = [appError("app.pin_wrong", { kind: "pinWrong", attemptsLeft: 2 })];
    expect(await model.unlock(pinCredential("000000"), false)).toBe(false);
    expect(model.message).toBe("2 attempts left, then only your recovery phrase opens this wallet");
  });

  it("a wait is no sentence: the screen counts it down", async () => {
    const world = lockedWorld();
    const model = await lockModel(world);
    world.unlockErrors = [appError("app.pin_wait", { kind: "retryAfter", secs: 60 })];
    expect(await model.unlock(pinCredential(PIN), false)).toBe(false);
    expect(model.retryAt).not.toBeNull();
    expect(model.blocked).toBe(true);
    expect(model.message).toBeNull();
  });

  it("a destroyed PIN leaves only the recovery phrase", async () => {
    const world = lockedWorld();
    const model = await lockModel(world);
    world.unlockErrors = [appError("app.pin_destroyed")];
    expect(await model.unlock(pinCredential("000000"), false)).toBe(false);
    expect(model.disabled).toBe(true);
    expect(model.message).toBeNull();
  });

  it("a PIN the phone dropped for good says so: not a wrong PIN, nothing counted", async () => {
    const world = lockedWorld();
    const model = await lockModel(world);
    world.unlockErrors = [appError("app.pin_invalidated")];
    expect(await model.unlock(pinCredential(PIN), false)).toBe(false);
    expect(model.code).toBe("app.pin_invalidated");
    expect(model.message).toBe("This phone's security changed, so the PIN no longer opens this wallet. Restore it with its recovery phrase.");
    expect(model.disabled).toBe(false);
    expect(model.retryAt).toBeNull();
  });

  it("the right PIN opens the vault", async () => {
    const world = lockedWorld();
    const model = await lockModel(world);
    expect(await model.unlock(pinCredential(PIN), false)).toBe(true);
  });

  it("a typed passphrase still reads as before", async () => {
    const world = lockedWorld();
    const model = await lockModel(world);
    expect(await model.unlock("wrong", false)).toBe(false);
    expect(model.pin).toBe(false);
    expect(model.message).toMatch(/^Wrong passphrase\./);
  });
});

describe("a sheet's refusal of a PIN", () => {
  it("is silent while many attempts are left, then counts the last three", () => {
    expect(authRefusal(appError("app.pin_wrong", { kind: "pinWrong", attemptsLeft: null }))).toEqual({ kind: "wrongPassphrase", text: "", waitSecs: 0 });
    expect(authRefusal(appError("app.pin_wrong", { kind: "pinWrong", attemptsLeft: 1 }))).toEqual({ kind: "wrongPassphrase", text: "1 attempt left, then only your recovery phrase opens this wallet", waitSecs: 0 });
  });

  it("a wait is its seconds, not a sentence", () => {
    expect(authRefusal(appError("app.pin_wait", { kind: "retryAfter", secs: 360 }))).toEqual({ kind: "wrongPassphrase", text: "", waitSecs: 360 });
  });

  it("a biometric the operation cannot take leaves the pad, silent", () => {
    for (const code of ["app.pin_required", "app.pin_biometric_changed", "app.pin_biometric_unavailable"] as const)
      expect(authRefusal(appError(code))).toEqual({ kind: "wrongPassphrase", text: "", waitSecs: 0 });
  });

  it("a passphrase's refusal reads as before", () => {
    expect(authRefusal(appError("vault.wrong_passphrase", { kind: "wrongPassphrase", failedAttempts: 1, retryAfterSecs: null }))).toMatchObject({ text: expect.stringMatching(/passphrase/i) });
  });
});

/** A phone with no vault yet, whose backend turns a PIN wallet's biometric on (`setPinBiometric`). */
function phoneWorld() {
  const world = new FakeWorld();
  const enrolled: string[] = [];
  const api = Object.assign(world, {
    setPinBiometric: async (pin: string, on: boolean) => {
      if (on) enrolled.push(pin);
      return { available: true, reason: null, biometrics: true, protected: true, keyLost: false, biometricUnlock: on, pin: true, pinWaitSecs: null, pinAttemptsLeft: null };
    },
  });
  return { world, api, enrolled };
}

async function solve(model: OnboardingModel) {
  for (const position of model.verifyChallenge.slice(model.verifiedCount)) {
    const chip = model.verifyChips.find((c) => c.word === WORDS[position] && !c.used)!;
    await model.select(chip.id);
  }
}

describe("onboarding with a PIN", () => {
  it("Set PIN, then Use Face ID?, then the phrase; the vault is the PIN's, with the biometric on", async () => {
    const { world, api, enrolled } = phoneWorld();
    const model = new OnboardingModel(api, "testnet", { random: seeded(42n), now: () => new Date(world.clock) });
    await model.startCreate();
    expect(model.step).toBe("choosePassphrase");
    await model.choosePin(PIN, true);
    expect(model.step).toBe("biometricOffer");
    expect(world.creates).toEqual([]);
    world.passphrase = pinCredential(PIN);
    await model.answerBiometric(true);
    expect(model.step).toBe("showPhrase");
    model.confirmWrittenDown();
    await solve(model);
    expect(model.step).toBe("done");
    expect(world.creates).toEqual([pinCredential(PIN)]);
    expect(enrolled).toEqual([pinCredential(PIN)]);
    expect(model.keepsVaultChoice).toBe(false);
  });

  it("a Face ID asked for is turned on after the wallet is added, and also when adding it fails", async () => {
    for (const fails of [false, true]) {
      const { world, api, enrolled } = phoneWorld();
      const model = new OnboardingModel(api, "testnet", { random: seeded(42n), now: () => new Date(world.clock) });
      await model.startCreate();
      await model.choosePin(PIN, true);
      world.passphrase = pinCredential(PIN);
      await model.answerBiometric(true);
      model.confirmWrittenDown();
      if (fails) world.importErrors = [appError("storage", null, "disk full")];
      await solve(model);
      expect(model.step).toBe(fails ? "failed" : "done");
      await new Promise((r) => setTimeout(r, 0));
      expect(enrolled).toEqual([pinCredential(PIN)]);
    }
  });

  it("Not now makes the wallet with the PIN alone", async () => {
    const { world, api, enrolled } = phoneWorld();
    const model = new OnboardingModel(api, "testnet", { random: seeded(42n), now: () => new Date(world.clock) });
    await model.startCreate();
    await model.choosePin(PIN, true);
    await model.answerBiometric(false);
    model.confirmWrittenDown();
    await solve(model);
    expect(model.step).toBe("done");
    expect(enrolled).toEqual([]);
  });

  it("a phone without a biometric goes straight to the phrase", async () => {
    const { world, api } = phoneWorld();
    const model = new OnboardingModel(api, "testnet", { random: seeded(42n), now: () => new Date(world.clock) });
    await model.startCreate();
    await model.choosePin(PIN, false);
    expect(model.step).toBe("showPhrase");
  });

  it("a biometric that fails to turn on leaves the PIN wallet made", async () => {
    const { world, api } = phoneWorld();
    api.setPinBiometric = async () => {
      throw appError("app.device_unlock_cancelled");
    };
    world.passphrase = pinCredential(PIN);
    const model = new OnboardingModel(api, "testnet", { random: seeded(42n), now: () => new Date(world.clock) });
    await model.startCreate();
    await model.choosePin(PIN, true);
    await model.answerBiometric(true);
    model.confirmWrittenDown();
    await solve(model);
    expect(model.step).toBe("done");
  });

  it("Back from Use Face ID? drops the PIN and asks for it again", async () => {
    const { api, world } = phoneWorld();
    const model = new OnboardingModel(api, "testnet", { random: seeded(42n), now: () => new Date(world.clock) });
    await model.startCreate();
    await model.choosePin(PIN, true);
    expect(model.keepsVaultChoice).toBe(true);
    model.back();
    expect(model.step).toBe("choosePassphrase");
    expect(model.keepsVaultChoice).toBe(false);
  });
});

describe("a phone's backup can wait (create's Later)", () => {
  const phone = () => {
    const { world, api, enrolled } = phoneWorld();
    world.passphrase = pinCredential(PIN);
    const model = new OnboardingModel(api, "testnet", { random: seeded(42n), now: () => new Date(world.clock) });
    model.phone = true;
    return { world, model, enrolled };
  };

  it("after the PIN and Face ID: Back up now or Later; Later makes the wallet with its backup pending", async () => {
    const { world, model, enrolled } = phone();
    await model.startCreate();
    await model.choosePin(PIN, true);
    await model.answerBiometric(true);
    expect(model.step).toBe("backupOffer");
    expect(model.phraseWords).toEqual([]);
    await model.backUpLater();
    expect(model.step).toBe("done");
    expect(world.imports).toHaveLength(1);
    expect(enrolled).toEqual([pinCredential(PIN)]);
    expect(world.backups.get(model.walletId!)).toBe("pending");
    expect(model.keepsVaultChoice).toBe(false);
  });

  it("Back up now shows the phrase; Back from it is the offer again; the checked wallet is backed up", async () => {
    const { world, model } = phone();
    await model.startCreate();
    await model.choosePin(PIN, false);
    expect(model.step).toBe("backupOffer");
    model.backUpNow();
    expect(model.step).toBe("showPhrase");
    expect(model.phraseWords).toHaveLength(12);
    model.back();
    expect(model.step).toBe("backupOffer");
    model.backUpNow();
    model.confirmWrittenDown();
    await solve(model);
    expect(model.step).toBe("done");
    expect(world.backups.get(model.walletId!)).toBe("verified");
  });

  it("a vault that refuses the PIN after Later asks for the PIN again, then makes the wallet without the offer", async () => {
    const { world, model } = phone();
    world.createErrors = [appError("vault.passphrase_rejected")];
    await model.startCreate();
    await model.choosePin(PIN, false);
    await model.backUpLater();
    expect(model.step).toBe("choosePassphrase");
    await model.choosePin(PIN, false);
    expect(model.step).toBe("done");
    expect(world.backups.get(model.walletId!)).toBe("pending");
  });

  it("the desktop has no offer: the phrase comes straight after the passphrase", async () => {
    const { model } = phone();
    model.phone = false;
    await model.startCreate();
    await model.choosePin(PIN, false);
    expect(model.step).toBe("showPhrase");
  });

  it("restore on a phone: no Use Face ID? question; the system prompt asks as the wallet is made", async () => {
    const { world, model, enrolled } = phone();
    await model.startRestore();
    await model.updateRestoreText(PHRASE);
    model.continueRestore();
    await model.finishRestore();
    expect(model.step).toBe("choosePassphrase");
    await model.choosePin(PIN, true);
    expect(model.step).toBe("done");
    expect(enrolled).toEqual([pinCredential(PIN)]);
    expect(world.backups.get(model.walletId!)).toBe("verified");
  });
});

describe("a PIN wallet's system prompts say PIN, never passphrase", () => {
  it("its unlock, confirmation and enrolment prompts go back to the pad", () => {
    for (const kind of ["pinUnlock", "pinConfirm", "pinEnroll"] as const) {
      const p = devicePrompt(kind);
      expect(`${p.title} ${p.subtitle} ${p.cancel}`).not.toMatch(/passphrase/i);
    }
    expect(devicePrompt("pinUnlock").cancel).toBe("Use PIN");
    expect(devicePrompt("pinConfirm").cancel).toBe("Use PIN");
    expect(devicePrompt("pinConfirm").title).not.toMatch(/unlock/i);
    // A passphrase wallet's biometric still goes back to its passphrase.
    expect(devicePrompt("biometricUnlock").cancel).toBe("Use passphrase");
  });

  it("a grant's biometric marker asks to confirm, not to unlock", () => {
    const spec = engineCredential({ kind: "passphrase", passphrase: BIOMETRIC_CREDENTIAL });
    expect(spec).toMatchObject({ kind: "biometric", prompt: devicePrompt("pinConfirm") });
  });
});

describe("a wait as a person reads it", () => {
  it("minutes and seconds below an hour; hours and minutes above", () => {
    expect(waitText(t, 59)).toBe("0:59");
    expect(waitText(t, 359)).toBe("5:59");
    expect(waitText(t, 3599)).toBe("59:59");
    expect(waitText(t, 21 * 3600 + 35 * 60 + 48)).toBe("21 h 35 min");
  });
});
