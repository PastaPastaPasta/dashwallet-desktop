import { describe, expect, it, vi } from "vitest";
import type { PendingPlatformFund, PendingShield, PlatformFundOutcome, ShieldOutcome } from "../api/generated/types";
import type { QuietFinish } from "../shielded/flow";
import { LATE_MS, MAX_TRIES, PendingFinisher, RETRY_MS, type PendingInputs, type QuietFinisher } from "./pendingFinish";

const appError = (code: string) => Object.assign(new Error(code), { code, data: null, __appError: true });

function fakeFlow<T>(answer: (txid: string) => QuietFinish<T>) {
  const flow = {
    running: false,
    calls: [] as string[],
    finishQuietly: vi.fn(async (txid: string) => {
      flow.calls.push(txid);
      return answer(txid);
    }),
  };
  return flow satisfies QuietFinisher<T>;
}

const applied: QuietFinish<ShieldOutcome> = { kind: "ran", outcome: { txid: "a", state: { kind: "applied", balance: "1" } } };
const fundApplied: QuietFinish<PlatformFundOutcome> = { kind: "ran", outcome: { txid: "f", state: { kind: "applied", credits: "1" } } as PlatformFundOutcome };
const shield = (o: Partial<PendingShield> = {}): PendingShield => ({ txid: "a", duffs: 100_000_000, proved: true, consumptionUnknown: false, ...o });
const fund = (o: Partial<PendingPlatformFund> = {}): PendingPlatformFund => ({ txid: "f", duffs: 50_000_000, proved: true, consumptionUnknown: false, state: "ready", ...o });

function setup(shieldAnswer: (txid: string) => QuietFinish<ShieldOutcome> = () => applied, fundAnswer: (txid: string) => QuietFinish<PlatformFundOutcome> = () => fundApplied) {
  let now = 1_000_000;
  const shielded = fakeFlow(shieldAnswer);
  const platform = fakeFlow(fundAnswer);
  const finisher = new PendingFinisher({ shielded, platform }, () => now);
  const update = async (i: Partial<PendingInputs>) => {
    finisher.update({ shields: [], funds: [], shieldReady: true, ...i });
    await vi.waitFor(() => undefined);
    await new Promise((r) => setTimeout(r, 0));
  };
  return { finisher, shielded, platform, update, advance: (ms: number) => (now += ms) };
}

describe("a pending transfer finishes by itself", () => {
  it("finishes a proved shield once Shielded is ready, with no button", async () => {
    const { shielded, update } = setup();
    await update({ shields: [shield()] });
    expect(shielded.calls).toEqual(["a"]);
  });

  it("waits for the lock's proof, then finishes when a later read has it", async () => {
    const { shielded, update, finisher } = setup();
    await update({ shields: [shield({ proved: false })] });
    expect(shielded.calls).toEqual([]);
    expect(finisher.transfers.map((t) => t.state)).toEqual(["pending"]);
    await update({ shields: [shield()] });
    expect(shielded.calls).toEqual(["a"]);
  });

  it("waits while Shielded syncs, then finishes", async () => {
    const { shielded, update } = setup();
    await update({ shields: [shield()], shieldReady: false });
    expect(shielded.calls).toEqual([]);
    await update({ shields: [shield()], shieldReady: true });
    expect(shielded.calls).toEqual(["a"]);
  });

  it("finishes a proved add to Platform, never one still confirming", async () => {
    const { platform, update } = setup();
    await update({ funds: [fund({ txid: "c", proved: false, state: "confirming" })] });
    expect(platform.calls).toEqual([]);
    await update({ funds: [fund()] });
    expect(platform.calls).toEqual(["f"]);
  });

  it("resumes after a relaunch: a fresh finisher finishes what the engine still lists", async () => {
    const first = setup(() => ({ kind: "needsUser" }));
    await first.update({ shields: [shield()] });
    const relaunched = setup();
    await relaunched.update({ shields: [shield()] });
    expect(relaunched.shielded.calls).toEqual(["a"]);
  });
});

describe("safety", () => {
  it("never tries a lock whose apply may already have run (Checking): it asks for attention", async () => {
    const { shielded, update, finisher } = setup();
    await update({ shields: [shield({ consumptionUnknown: true })], funds: [fund({ consumptionUnknown: true, state: "checking" })] });
    expect(shielded.calls).toEqual([]);
    expect(finisher.transfers.map((t) => t.state)).toEqual(["checking", "checking"]);
  });

  it("never tries a lock again after a Checking outcome", async () => {
    const { shielded, update, advance } = setup(() => ({ kind: "ran", outcome: { txid: "a", state: { kind: "consumptionUnknown" } } }));
    await update({ shields: [shield()] });
    advance(RETRY_MS * 10);
    await update({ shields: [shield()] });
    expect(shielded.calls).toEqual(["a"]);
  });

  it("never asks for a credential: where the vault would ask, the transfer waits for the user", async () => {
    const { shielded, update, advance, finisher } = setup(() => ({ kind: "needsUser" }));
    await update({ shields: [shield()] });
    advance(RETRY_MS * 10);
    await update({ shields: [shield()] });
    expect(shielded.calls).toEqual(["a"]);
    expect(finisher.transfers[0].state).toBe("needsUser");
  });

  it("shows a refusal as failed and never retries it by itself", async () => {
    const { shielded, update, advance, finisher } = setup(() => ({ kind: "ran", outcome: { txid: "a", state: { kind: "notApplied", error: "platform.trust_mismatch" } } }));
    await update({ shields: [shield()] });
    advance(RETRY_MS * 10);
    await update({ shields: [shield()] });
    expect(shielded.calls).toEqual(["a"]);
    expect(finisher.transfers[0]).toMatchObject({ state: "failed", error: "platform.trust_mismatch" });
  });

  it("never retries an unknown broadcast outcome", async () => {
    const { platform, update, advance, finisher } = setup(undefined, () => ({ kind: "refused", error: appError("platform.broadcast_unknown"), ran: true }));
    await update({ funds: [fund()] });
    advance(RETRY_MS * 10);
    await update({ funds: [fund()] });
    expect(platform.calls).toEqual(["f"]);
    expect(finisher.transfers[0].state).toBe("failed");
  });

  it("tries a lock still waiting for its proof again only after a pause, and at most a few times", async () => {
    const { shielded, update, advance } = setup(() => ({ kind: "ran", outcome: { txid: "a", state: { kind: "proofWaiting" } } }));
    await update({ shields: [shield()] });
    await update({ shields: [shield()] });
    expect(shielded.calls).toHaveLength(1);
    for (let i = 0; i < MAX_TRIES + 2; i++) {
      advance(RETRY_MS);
      await update({ shields: [shield()] });
    }
    expect(shielded.calls).toHaveLength(MAX_TRIES);
  });

  it("never runs while the flow runs another call (one lock is never applied twice at once)", async () => {
    const { shielded, update } = setup();
    shielded.running = true;
    await update({ shields: [shield()] });
    expect(shielded.calls).toEqual([]);
  });

  it("runs one finish at a time", async () => {
    let release: () => void = () => undefined;
    const { shielded, platform, finisher } = setup();
    shielded.finishQuietly.mockImplementationOnce(() => new Promise((r) => (release = () => r(applied))));
    finisher.update({ shields: [shield()], funds: [fund()], shieldReady: true });
    finisher.update({ shields: [shield()], funds: [fund()], shieldReady: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(shielded.finishQuietly).toHaveBeenCalledTimes(1);
    expect(platform.calls).toEqual([]);
    release();
    await vi.waitFor(() => expect(platform.calls).toEqual(["f"]));
  });

  it("never hides a transfer as pending forever: past its time it asks for attention", async () => {
    const { update, advance, finisher } = setup();
    await update({ shields: [shield({ proved: false })] });
    advance(LATE_MS);
    expect(finisher.transfers[0].state).toBe("late");
  });

  it("keeps a failed manual try as failed, and never tries again by itself", async () => {
    const { shielded, update, advance, finisher } = setup(() => ({ kind: "needsUser" }));
    await update({ shields: [shield()] });
    await finisher.byUser("shielded", "a", async () => ({ kind: "refused", error: appError("platform.trust_mismatch"), ran: true }));
    expect(finisher.transfers[0].state).toBe("failed");
    advance(RETRY_MS * 10);
    await update({ shields: [shield()] });
    expect(shielded.calls).toEqual(["a"]);
  });

  it("keeps the tries when a list read fails (no reset into a retry loop)", async () => {
    const { shielded, update, advance } = setup(() => ({ kind: "ran", outcome: { txid: "a", state: { kind: "notApplied", error: "x" } } }));
    await update({ shields: [shield()] });
    await update({ shields: null });
    advance(RETRY_MS);
    await update({ shields: [shield()] });
    expect(shielded.calls).toEqual(["a"]);
  });

  it("shows no add this version can't finish as pending", async () => {
    const { update, finisher, platform } = setup();
    await update({ funds: [fund({ state: "tooSmall" }), fund({ txid: "u", state: "unsupported" })] });
    expect(finisher.transfers).toEqual([]);
    expect(platform.calls).toEqual([]);
  });
});
