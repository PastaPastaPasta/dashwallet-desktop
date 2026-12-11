// A transfer in flight (Dash → Shielded, Add to Platform) is pending until its second step lands.
// The wallet finishes that step by itself (`finishQuietly`) once the lock has its proof: only a lock
// this install signed, only with a grant the vault issues without a credential, never one whose
// apply may already have run (Checking), and at most `MAX_TRIES` times a session. What it can't
// finish says why: `needsUser` (the vault asks for a credential: the pending line's Finish asks),
// `failed` (a refusal or an unknown outcome), `checking` (Check again), `late` (still pending past
// `LATE_MS`).

import { isAppError } from "../api/backend";
import type { PendingPlatformFund, PendingShield, PlatformFundOutcome, ShieldOutcome } from "../api/generated/types";
import { SHIELDED_CODES } from "../api/pending";
import { Model } from "../onboarding/model";
import type { QuietFinish } from "../shielded/flow";

export type PendingKind = "shielded" | "platform";

export type PendingState = "pending" | "needsUser" | "checking" | "failed" | "late";

export interface PendingTransfer {
  kind: PendingKind;
  txid: string;
  duffs: number;
  state: PendingState;
  /** A `failed` transfer's refusal: an app error, or the engine's code of a `notApplied`. */
  error: unknown;
}

/** The two flows' quiet finish, as the finisher calls it. */
export interface QuietFinisher<T> {
  readonly running: boolean;
  finishQuietly(txid: string): Promise<QuietFinish<T>>;
}

/** Between two automatic tries of one lock. */
export const RETRY_MS = 30_000;
/** Automatic tries of one lock in a session. */
export const MAX_TRIES = 3;
/** A transfer still pending this long after it was first seen asks for attention. */
export const LATE_MS = 20 * 60_000;

/** Refusals before anything was signed that a later try may pass: Shielded still syncing, the engine
 * not ready to read its journal. */
const TRANSIENT = new Set<string>([SHIELDED_CODES.notSynced, "platform.unavailable", "platform.context_unavailable"]);

type Stop = { kind: "needsUser" } | { kind: "failed"; error: unknown } | { kind: "done" };

interface Entry {
  firstSeen: number;
  tries: number;
  lastTry: number;
  stop: Stop | null;
}

export interface PendingInputs {
  /** `null` while not read. */
  shields: readonly PendingShield[] | null;
  funds: readonly PendingPlatformFund[] | null;
  /** Shielded is established and not syncing: a resume would not be refused for sync. */
  shieldReady: boolean;
}

const key = (kind: PendingKind, txid: string) => `${kind}:${txid}`;

type Outcome = ShieldOutcome | PlatformFundOutcome;

/** What a finish the user ran came to. */
export type UserFinish = Exclude<QuietFinish<Outcome>, { kind: "busy" | "needsUser" }>;

export class PendingFinisher extends Model {
  readonly #entries = new Map<string, Entry>();
  #inputs: PendingInputs = { shields: null, funds: null, shieldReady: false };
  #busy = false;

  constructor(
    private readonly flows: { shielded: QuietFinisher<ShieldOutcome>; platform: QuietFinisher<PlatformFundOutcome> },
    private readonly now: () => number = Date.now,
  ) {
    super();
  }

  /** Every pending transfer of this install, finishable or not, in the lists' order. */
  get transfers(): PendingTransfer[] {
    const now = this.now();
    const out: PendingTransfer[] = [];
    for (const s of this.#inputs.shields ?? []) out.push(this.#view("shielded", s.txid, s.duffs, s.consumptionUnknown, now));
    for (const f of finishableFunds(this.#inputs.funds)) out.push(this.#view("platform", f.txid, f.duffs, f.consumptionUnknown, now));
    return out;
  }

  /** The lists as read now: forgets what left them, and starts the next automatic finish. */
  update(inputs: PendingInputs) {
    this.#inputs = inputs;
    const now = this.now();
    const live = new Set<string>();
    for (const s of inputs.shields ?? []) live.add(key("shielded", s.txid));
    for (const f of finishableFunds(inputs.funds)) live.add(key("platform", f.txid));
    for (const k of live) if (!this.#entries.has(k)) this.#entries.set(k, { firstSeen: now, tries: 0, lastTry: 0, stop: null });
    // A list not read yet keeps its entries: an error or a refetch must not reset the tries.
    for (const k of this.#entries.keys()) {
      const kind = k.startsWith("shielded:") ? "shielded" : "platform";
      if ((kind === "shielded" ? inputs.shields : inputs.funds) !== null && !live.has(k)) this.#entries.delete(k);
    }
    this.changed();
    void this.#next();
  }

  /** The user chose Finish, Try again or Check again: `run` is the visible flow's call (its sheet,
   * its prompt), `null` when the user cancelled. The finisher never tries this lock again by itself
   * this session, and keeps what the user's try came to. */
  async byUser(kind: PendingKind, txid: string, run: () => Promise<UserFinish | null>): Promise<void> {
    const e = this.#entries.get(key(kind, txid));
    if (e) e.tries = MAX_TRIES;
    const got = await run();
    if (e && got) e.stop = stopFor(got);
    this.changed();
  }

  /** The next lock whose automatic finish may run now, if any. */
  #due(): { kind: PendingKind; txid: string } | null {
    const now = this.now();
    const ready = (kind: PendingKind, txid: string) => {
      const e = this.#entries.get(key(kind, txid));
      return !!e && e.stop === null && e.tries < MAX_TRIES && (e.tries === 0 || now - e.lastTry >= RETRY_MS);
    };
    if (this.#inputs.shieldReady) {
      for (const s of this.#inputs.shields ?? []) if (s.proved && !s.consumptionUnknown && ready("shielded", s.txid)) return { kind: "shielded", txid: s.txid };
    }
    for (const f of this.#inputs.funds ?? []) if (f.state === "ready" && f.proved && !f.consumptionUnknown && ready("platform", f.txid)) return { kind: "platform", txid: f.txid };
    return null;
  }

  async #next(): Promise<void> {
    if (this.#busy) return;
    const due = this.#due();
    if (!due) return;
    const flow = this.flows[due.kind];
    if (flow.running) return;
    const e = this.#entries.get(key(due.kind, due.txid))!;
    this.#busy = true;
    try {
      const got = await (flow as QuietFinisher<Outcome>).finishQuietly(due.txid);
      if (got.kind === "busy") return;
      e.tries += 1;
      e.lastTry = this.now();
      e.stop = stopFor(got);
    } finally {
      this.#busy = false;
      this.changed();
    }
    void this.#next();
  }

  #view(kind: PendingKind, txid: string, duffs: number, consumptionUnknown: boolean, now: number): PendingTransfer {
    const e = this.#entries.get(key(kind, txid));
    const base = { kind, txid, duffs, error: null };
    if (consumptionUnknown) return { ...base, state: "checking" };
    if (e?.stop?.kind === "failed") return { ...base, state: "failed", error: e.stop.error };
    if (e && now - e.firstSeen >= LATE_MS) return { ...base, state: "late" };
    if (e?.stop?.kind === "needsUser") return { ...base, state: "needsUser" };
    return { ...base, state: "pending" };
  }
}

/** The adds to Platform a finish applies to: one this version can't finish (`tooSmall`,
 * `unsupported`) is named by Transfer's Add to Platform, never shown as pending. */
export function finishableFunds(funds: readonly PendingPlatformFund[] | null): PendingPlatformFund[] {
  return (funds ?? []).filter((f) => f.state !== "tooSmall" && f.state !== "unsupported");
}

/** What a quiet finish leaves for the user: nothing while the lock may still pend (a proof not in,
 * a refusal before signing a later try may pass), Finish where the vault asks, else the refusal.
 * A Checking outcome is no stop: the list marks the lock `consumptionUnknown`, never tried again. */
export function stopFor(got: Exclude<QuietFinish<Outcome>, { kind: "busy" }>): Stop | null {
  if (got.kind === "needsUser") return { kind: "needsUser" };
  if (got.kind === "refused") {
    const code = isAppError(got.error) ? got.error.code : null;
    return code !== null && TRANSIENT.has(code) ? null : { kind: "failed", error: got.error };
  }
  const state = got.outcome.state;
  if (state.kind === "proofWaiting") return null;
  if (state.kind === "notApplied") return { kind: "failed", error: state.error };
  return { kind: "done" };
}

const finishers = new Map<string, PendingFinisher>();

/** The wallet's finisher, created on first use and kept while the app runs. */
export function pendingFinisherFor(walletId: string, flows: ConstructorParameters<typeof PendingFinisher>[0]): PendingFinisher {
  let f = finishers.get(walletId);
  if (!f) {
    f = new PendingFinisher(flows);
    finishers.set(walletId, f);
  }
  return f;
}

/** Tests: forget every finisher (a fresh app). */
export function resetPendingFinishers() {
  finishers.clear();
}
