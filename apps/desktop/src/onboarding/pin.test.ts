// The app PIN (briefs/pin-unlock.md): the seam's marker, the lock model's PIN wording, the confirm
// sheet's refusal for a PIN, and onboarding's Set PIN and "Use Face ID?".

import { describe, expect, it } from "vitest";
import { isPinCredential, isPinWallet, PIN_LENGTH, pinCredential } from "../app/pin";
import { authRefusal } from "../screens/pay/model";
import { LockModel } from "./lock";
import { OnboardingModel } from "./onboarding";
import { appError, FakeWorld, PHRASE, seeded, status, WALLET_A } from "./testWorld";

const PIN = "123456";
const WORDS = PHRASE.split(" ");

describe("the PIN's credential marker", () => {
  it("is six digits, and only a marker made from six digits reads as one", () => {
    expect(PIN_LENGTH).toBe(6);
    const marker = pinCredential(PIN);
    expect(isPinCredential(marker)).toBe(true);
    expect(isPinCredential(PIN)).toBe(false);
    expect(isPinCredential(null)).toBe(false);
    expect(isPinCredential(`${marker}7`)).toBe(false);
    for (const bad of ["12345", "1234567", "12a456", ""]) expect(() => pinCredential(bad)).toThrow();
  });

  it("a PIN wallet is the status's `pin`", () => {
    expect(isPinWallet(null)).toBe(false);
    expect(isPinWallet({ available: true, reason: null, biometrics: true, protected: true, keyLost: false, biometricUnlock: true, pin: true } as never)).toBe(true);
    expect(isPinWallet({ available: true, reason: null, biometrics: true, protected: true, keyLost: false, biometricUnlock: false })).toBe(false);
  });
});

function lockedWorld(failedAttempts = 0): FakeWorld {
  const world = new FakeWorld();
  world.passphrase = pinCredential(PIN);
  world.status = status({ state: "locked", failedAttempts, walletsWithSecrets: [WALLET_A] });
  if (failedAttempts > 0) world.lastFailureAt = world.clock;
  return world;
}

describe("the lock model with a PIN", () => {
  it("a wrong PIN says nothing while attempts are many, and counts only the last three", async () => {
    const world = lockedWorld();
    const model = new LockModel(world, world.now);
    await model.load();
    expect(await model.unlock(pinCredential("000000"), false)).toBe(false);
    expect(model.pin).toBe(true);
    expect(model.message).toBeNull();
    expect(model.failedAttempts).toBe(1);
  });

  it("a wait after a wrong PIN is no sentence: the screen counts it down", async () => {
    const world = lockedWorld(2);
    const model = new LockModel(world, world.now);
    await model.load();
    expect(await model.unlock(pinCredential("000000"), false)).toBe(false);
    expect(model.retryAt).not.toBeNull();
    expect(model.message).toBeNull();
  });

  it("the right PIN opens the vault", async () => {
    const world = lockedWorld();
    const model = new LockModel(world, world.now);
    await model.load();
    expect(await model.unlock(pinCredential(PIN), false)).toBe(true);
  });

  it("a typed passphrase still reads as before", async () => {
    const world = lockedWorld();
    const model = new LockModel(world, world.now);
    await model.load();
    expect(await model.unlock("wrong", false)).toBe(false);
    expect(model.pin).toBe(false);
    expect(model.message).toMatch(/^Wrong passphrase\./);
  });
});

describe("the confirm sheet's refusal of a PIN", () => {
  const wrong = (failedAttempts: number, retryAfterSecs = 0) => appError("vault.wrong_passphrase", { kind: "wrongPassphrase", failedAttempts, retryAfterSecs });

  it("is silent while many attempts are left, then counts the last three", () => {
    expect(authRefusal(wrong(1), true)).toEqual({ kind: "wrongPassphrase", text: "", waitSecs: 0 });
    expect(authRefusal(wrong(6), true)).toEqual({ kind: "wrongPassphrase", text: "2 attempts left", waitSecs: 0 });
    expect(authRefusal(wrong(7), true)).toMatchObject({ text: "1 attempt left" });
  });

  it("a wait is its seconds, not a sentence", () => {
    expect(authRefusal(wrong(3, 60), true)).toEqual({ kind: "wrongPassphrase", text: "", waitSecs: 60 });
  });

  it("a passphrase's refusal reads as before", () => {
    expect(authRefusal(wrong(1), false)).toMatchObject({ text: expect.stringMatching(/passphrase/i) });
  });
});

/** A phone with no vault yet, whose backend can turn on the biometric unlock. */
function phoneWorld() {
  const world = new FakeWorld();
  const enrolled: string[] = [];
  const api = Object.assign(world, {
    enrollBiometricUnlock: async (grantId: string) => {
      enrolled.push(grantId);
      return { available: true, reason: null, biometrics: true, protected: true, keyLost: false, biometricUnlock: true };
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
    expect(enrolled).toHaveLength(1);
    expect(model.keepsVaultChoice).toBe(false);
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

  it("a biometric that fails to turn on leaves the PIN wallet made, and revokes its grant", async () => {
    const { world, api } = phoneWorld();
    api.enrollBiometricUnlock = async () => {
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
    expect(world.revoked).toHaveLength(1);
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
