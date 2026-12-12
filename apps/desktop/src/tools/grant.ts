// The grant a tool asks for before the engine spends, signs or reveals (U-05 D7, D15, D17, D12):
// the vault's own credential when no passphrase is needed, else a passphrase prompt that goes
// through `LockModel.attempt`, so every try counts and waits as on the lock screen (U-02 D12).
// One request at a time; the screen shows the prompt while `pending` is set.

import { hasCode, type Backend } from "../api/backend";
import type { AuthGrant, CredentialSpec, GrantPurposeSpec, LockStatus } from "../api/generated/types";
import { LockModel } from "../onboarding/lock";
import { Model } from "../onboarding/model";

/** `authorizePlatformSend` only where a tool asks for a `platformSend` grant (Pay from Platform). */
type Api = Pick<Backend, "authorize" | "revokeGrant" | "lockStatus" | "paymentAuthentication" | "unlock" | "unlockMixingOnly"> & Partial<Pick<Backend, "authorizePlatformSend" | "authorizeSet">>;

/** What a grant is asked for: a vault purpose, or the quoted Platform send `operation`, whose
 * `platformOp` grant the engine sizes from the quote and binds to it: the only grant that send takes. */
type IssuedGrant = AuthGrant & { spendGrant?: AuthGrant };
export type GrantAsk = (GrantPurposeSpec & { spendDuffs?: number }) | { kind: "platformSend"; operation: string; credits?: string };

export function grantPurposes(ask: GrantPurposeSpec & { spendDuffs?: number }): [GrantPurposeSpec] | [GrantPurposeSpec, GrantPurposeSpec] {
  if (ask.kind !== "platformOp" || ask.spendDuffs === undefined) return [ask];
  const { spendDuffs, ...move } = ask;
  return [move, { kind: "spend", maxDuffs: spendDuffs }];
}

/** Payments and Platform spends follow "Require authentication for every payment" (E0-13 D11);
 * an App Connect sign-in takes the passphrase every time, never the unlock in memory; the rest
 * need the passphrase only while the vault is not fully unlocked. */
export function needsPassphrase(purpose: GrantAsk, lock: LockStatus, paymentAuth: boolean): boolean {
  if (!lock.encrypted) return false;
  if (purpose.kind === "appConnect" || purpose.kind === "appDisconnect") return true;
  if (purpose.kind === "spend" || purpose.kind === "platformOp" || purpose.kind === "platformSend" || purpose.kind === "shieldPayment") return paymentAuth || lock.state !== "unlocked";
  return lock.state !== "unlocked";
}

/** What the passphrase prompt says for a grant that moves money (a shield, a Shielded or Platform
 * move, a withdrawal, a top-up): what a user thinks they are doing (DEC-1058 #8). */
export const PAYMENT_PROMPT = "Enter your passphrase to authorize this payment.";

export interface GrantRequest {
  purpose: GrantAsk;
  walletId: string | null;
}

export class GrantModel extends Model {
  /** The request waiting for the passphrase; `null` while none is. */
  pending: GrantRequest | null = null;
  /** What the prompt says instead of its purpose's own words. */
  prompt: string | null = null;
  readonly lock: LockModel;
  #answer: ((grant: IssuedGrant | null) => void) | null = null;
  /** Set from the first moment of `obtain` to its end, so two requests never overlap. */
  #asking = false;
  /** Moves on every `cancel`: a request cancelled before its prompt showed ends there. */
  #epoch = 0;

  /** Taken when a tool's action begins and passed to `obtain` as `since`: a cancel after the
   * action began (a tab or wallet switch) then ends a request it makes later. */
  get epoch(): number {
    return this.#epoch;
  }

  constructor(private readonly api: Api) {
    super();
    this.lock = new LockModel(api);
    this.lock.subscribe(() => this.changed());
  }

  /** A grant for `purpose`: at once when the vault's credential will do, else once the user
   * entered the passphrase; `null` when they cancelled, or when a cancel came after `since`
   * (the action's `epoch`). Other refusals throw. */
  async obtain(purpose: GrantAsk, walletId: string | null, since = this.#epoch): Promise<IssuedGrant | null> {
    if (since !== this.#epoch) return null;
    if (this.#asking) throw new Error("a grant is already being asked for");
    this.#asking = true;
    const epoch = since;
    try {
      const [lock, paymentAuth] = await Promise.all([this.api.lockStatus(), this.api.paymentAuthentication().catch(() => true)]);
      if (epoch !== this.#epoch) return null;
      if (!needsPassphrase(purpose, lock, paymentAuth)) {
        try {
          const grant = await this.#issue(purpose, walletId, { kind: "unencrypted" });
          if (epoch === this.#epoch) return grant;
          this.revoke(grant);
          return null;
        } catch (e) {
          // The vault locked meanwhile, or the policy says otherwise: ask after all.
          if (!hasCode(e, "vault.credential_required") && !hasCode(e, "vault.locked") && !hasCode(e, "vault.mixing_only")) throw e;
        }
        if (epoch !== this.#epoch) return null;
      }
      const answer = new Promise<IssuedGrant | null>((resolve) => (this.#answer = resolve));
      this.pending = { purpose, walletId };
      this.changed();
      void this.lock.load();
      return await answer;
    } finally {
      this.#asking = false;
    }
  }

  /** A grant for `purpose` only where the vault's policy issues one with no credential (the same
   * grant `obtain` would issue without a prompt); `null` where it would ask, or while another
   * request is being asked for. Never prompts. Other refusals throw. */
  async obtainQuietly(purpose: GrantAsk, walletId: string | null): Promise<AuthGrant | null> {
    if (this.#asking) return null;
    this.#asking = true;
    const epoch = this.#epoch;
    try {
      const [lock, paymentAuth] = await Promise.all([this.api.lockStatus(), this.api.paymentAuthentication().catch(() => true)]);
      if (epoch !== this.#epoch || needsPassphrase(purpose, lock, paymentAuth)) return null;
      try {
        const grant = await this.#issue(purpose, walletId, { kind: "unencrypted" });
        if (epoch === this.#epoch) return grant;
        this.revoke(grant);
        return null;
      } catch (e) {
        if (hasCode(e, "vault.credential_required") || hasCode(e, "vault.locked") || hasCode(e, "vault.mixing_only")) return null;
        throw e;
      }
    } finally {
      this.#asking = false;
    }
  }

  /** One passphrase attempt for the pending request, or with `null` one device approval (Touch ID,
   * Windows Hello); `true` once it was granted. */
  async submit(passphrase: string | null): Promise<boolean> {
    const request = this.pending;
    if (!request) return false;
    let grant: IssuedGrant | null = null;
    const issue = async (credential: CredentialSpec) => {
      grant = await this.#issue(request.purpose, request.walletId, credential);
    };
    const ok = passphrase === null
      ? await this.lock.device(() => issue({ kind: "quickUnlock" }))
      : await this.lock.attempt(passphrase, (typed) => issue({ kind: "passphrase", passphrase: typed }));
    if (!grant) return ok;
    // Cancelled (or another request began) while the passphrase was checked: this grant has
    // no taker, so it is dropped, never handed to the next request.
    if (this.pending !== request) {
      this.revoke(grant);
      return false;
    }
    if (ok) this.#finish(grant);
    return ok;
  }

  cancel() {
    this.#epoch++;
    if (this.pending) this.#finish(null);
  }

  /** `run` under a grant for `purpose`; a grant `run` did not use (it threw) is revoked. `null`
   * when the request was cancelled (`since` as for `obtain`); a refusal throws. */
  async withGrant<T>(
    purpose: GrantAsk,
    walletId: string | null,
    run: (grant: IssuedGrant) => Promise<T>,
    since = this.#epoch,
  ): Promise<{ value: T } | null> {
    const grant = await this.obtain(purpose, walletId, since);
    if (grant === null) return null;
    try {
      return { value: await run(grant) };
    } catch (e) {
      this.revoke(grant);
      throw e;
    }
  }

  async #issue(ask: GrantAsk, walletId: string | null, credential: CredentialSpec): Promise<IssuedGrant> {
    if (ask.kind === "platformSend") {
      if (walletId === null || !this.api.authorizePlatformSend) throw new Error("no send grant here");
      return this.api.authorizePlatformSend(walletId, ask.operation, credential);
    }
    const purposes = grantPurposes(ask);
    if (purposes.length === 1) return this.api.authorize(purposes[0], walletId, credential);
    if (!this.api.authorizeSet || walletId === null) throw new Error("payment authorization unavailable");
    const [grant, spendGrant] = await this.api.authorizeSet(purposes, walletId, credential);
    return { ...grant, spendGrant };
  }

  /** Drops a grant the call did not use (unknown or spent ids are ignored). */
  revoke(grant: IssuedGrant) {
    if (grant.spendGrant) this.revoke(grant.spendGrant);
    void this.api.revokeGrant(grant.id).catch(() => null);
  }

  #finish(grant: IssuedGrant | null) {
    const answer = this.#answer;
    this.#answer = null;
    this.pending = null;
    this.lock.message = null;
    this.changed();
    answer?.(grant);
  }
}
