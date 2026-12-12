// Show Recovery Phrase (IOS-003, IOS-108, U-02 D13): a single-use `revealSecret` grant, then the
// phrase while the sheet shows it. Closing the sheet drops it. The passphrase goes through the
// lock screen's policy (`LockModel.attempt`): `authorize` counts a failure as `unlock` does.

import type { Backend } from "../api/backend";
import type { PhraseCheck } from "../api/generated/types";
import { walletDisplayName } from "../format/walletName";
import { t } from "../i18n";
import { LockModel } from "./lock";
import { failureText, Model, type WalletChoice } from "./model";
import { drawChallenge, systemRandom, type VerifyChip } from "./phraseCheck";
import { wordsOf } from "./words";

export type RecoveryStep = "loading" | "wallet" | "confirm" | "working" | "shown" | "verifyPhrase" | "verified" | "unavailable" | "failed";

export const RecoveryText = {
  get title() {
    return t("onboarding.recovery.title");
  },
  get warning() {
    return t("onboarding.recovery.warning");
  },
  get writeDown() {
    return t("onboarding.recovery.writeDown");
  },
  get noPhrase() {
    return t("onboarding.recovery.noPhrase");
  },
};

type Api = Pick<Backend, "lockStatus" | "unlock" | "unlockMixingOnly" | "listWallets" | "authorize" | "revealMnemonic" | "revokeGrant"> &
  Partial<Pick<Backend, "confirmPhraseBackup">>;

export class RecoveryPhraseModel extends Model {
  step: RecoveryStep = "loading";
  wallets: WalletChoice[] = [];
  walletId: string | null = null;
  /** A passphrase is needed (encrypted vault). */
  encrypted = true;
  /** The passphrase prompt's count, wait and copy. */
  readonly lock: LockModel;
  /** A failure outside the passphrase prompt (loading, an unencrypted vault's reveal). */
  error: string | null = null;
  /** The phrase while it shows; empty otherwise. */
  words: string[] = [];
  /** The wallet also has a BIP39 passphrase; the sheet says so but never shows it. */
  hasBip39 = false;
  /** The backup (Home's or Security's "Back up your wallet"): after the phrase, its check, which
   * marks the wallet backed up. */
  readonly backup: boolean;
  verifyChallenge: number[] = [];
  verifyChips: VerifyChip[] = [];
  verifiedWords: string[] = [];
  verifyMistake = false;
  verifyMistakes = 0;
  readonly busy = false;
  /** The phrase kept for its check while the chips show; dropped with the sheet or once checked. */
  #checking: string[] = [];
  /** dw-app's check from the reveal: the positions asked, and the ticket that records the answer. */
  #check: PhraseCheck | null = null;
  readonly #random: () => number;
  /** Bumped when the sheet closes: a reveal started before is dropped (StrictMode closes and
   * opens the same model again, so not a flag). */
  #epoch = 0;

  constructor(
    private readonly api: Api,
    opts: { backup?: boolean; random?: () => number } = {},
  ) {
    super();
    this.lock = new LockModel(api);
    this.backup = opts.backup ?? false;
    this.#random = opts.random ?? systemRandom;
  }

  get verifiedCount(): number {
    return this.verifiedWords.length;
  }

  /** The phrase was written down: it hides, and four of its words are asked. */
  confirmWrittenDown() {
    if (this.step !== "shown" || !this.backup || this.words.length === 0) return;
    const { challenge, chips } = drawChallenge(this.words, this.#random, this.#check?.positions);
    this.#checking = this.words;
    this.words = [];
    this.verifyChallenge = challenge;
    this.verifyChips = chips;
    this.verifiedWords = [];
    this.verifyMistake = false;
    this.#go("verifyPhrase");
  }

  /** Picks a chip for the next asked word; the last right one has dw-app record the wallet as
   * backed up (its check's ticket), then the sheet says so. */
  select(chipId: number) {
    if (this.step !== "verifyPhrase" || !this.walletId) return;
    const chip = this.verifyChips.find((c) => c.id === chipId && !c.used);
    if (!chip) return;
    const position = this.verifyChallenge[this.verifiedCount];
    if (this.#checking[position] !== chip.word) {
      this.verifyMistake = true;
      this.verifyMistakes++;
      return this.changed();
    }
    this.verifyChips = this.verifyChips.map((c) => (c === chip ? { ...c, used: true } : c));
    this.verifiedWords = [...this.verifiedWords, chip.word];
    this.verifyMistake = false;
    if (this.verifiedCount < this.verifyChallenge.length) return this.changed();
    void this.#record(this.verifiedWords);
  }

  async #record(words: string[]) {
    const check = this.#check;
    const epoch = this.#epoch;
    this.#check = null;
    this.#dropCheck();
    this.#go("working");
    try {
      if (!check || !this.api.confirmPhraseBackup) throw new Error("no check to answer");
      await this.api.confirmPhraseBackup(check.ticket, words);
      if (epoch !== this.#epoch) return;
      this.#go("verified");
    } catch (e) {
      if (epoch !== this.#epoch) return;
      // The check went unrecorded (it expired): the phrase is shown again from a new reveal.
      this.error = failureText(e);
      this.#go("confirm");
    }
  }

  /** Back from the check to the phrase. */
  showAgain() {
    if (this.step !== "verifyPhrase") return;
    this.words = this.#checking;
    this.#dropCheck();
    this.#go("shown");
  }

  #dropCheck() {
    this.#checking = [];
    this.verifyChallenge = [];
    this.verifyChips = [];
    this.verifiedWords = [];
    this.verifyMistake = false;
  }

  /** `preferred` is chosen when it has a phrase (the window's wallet). */
  async load(preferred: string | null = null) {
    try {
      const [status, summaries] = await Promise.all([this.api.lockStatus(), this.api.listWallets()]);
      const secrets = new Set(status.walletsWithSecrets);
      this.encrypted = status.encrypted;
      this.wallets = summaries
        .filter((s) => s.hasMnemonic && !s.watchOnly && secrets.has(s.walletId))
        .map((s) => ({ walletId: s.walletId, name: walletDisplayName(s) }));
    } catch (e) {
      this.error = failureText(e);
      return this.#go("failed");
    }
    if (this.encrypted) await this.lock.load();
    if (this.wallets.length === 0) this.#go("unavailable");
    else if (preferred && this.wallets.some((w) => w.walletId === preferred)) this.choose(preferred);
    // The backup checks the wallet it was opened for, never another one in its place.
    else if (this.backup) this.#go("unavailable");
    else if (this.wallets.length === 1) this.choose(this.wallets[0].walletId);
    else this.#go("wallet");
  }

  choose(walletId: string) {
    this.walletId = walletId;
    this.error = null;
    this.#go("confirm");
  }

  /** Checks the passphrase (ignored on an unencrypted vault) and shows the phrase. */
  async reveal(passphrase: string) {
    const walletId = this.walletId;
    if (this.step !== "confirm" || !walletId || this.lock.working) return;
    const epoch = this.#epoch;
    this.error = null;
    let grant: string | null = null;
    const authorize = async (p: string) => {
      const credential = this.encrypted ? ({ kind: "passphrase", passphrase: p } as const) : ({ kind: "unencrypted" } as const);
      grant = (await this.api.authorize({ kind: "revealSecret" }, walletId, credential)).id;
    };
    let authorized: boolean;
    if (this.encrypted) authorized = await this.lock.attempt(passphrase, authorize);
    else {
      // Out of `confirm` at once: the button takes no second click.
      this.#go("working");
      authorized = await authorize("").then(
        () => true,
        (e) => {
          this.error = failureText(e);
          return false;
        },
      );
      if (!authorized) this.#go("confirm");
    }
    if (!authorized || !grant) return this.changed();
    if (epoch !== this.#epoch) return this.#revoke(grant);
    this.#go("working");
    try {
      const revealed = await this.api.revealMnemonic(walletId, grant);
      // The sheet closed meanwhile: the phrase is not kept.
      if (epoch !== this.#epoch) return;
      this.words = wordsOf(revealed.phrase);
      this.#check = revealed.check ?? null;
      this.hasBip39 = revealed.bip39Passphrase !== "";
      this.#go("shown");
    } catch (e) {
      // An issued grant that did not reach the reveal is revoked, not left to expire.
      this.#revoke(grant);
      this.error = failureText(e);
      this.#go("confirm");
    }
  }

  /** Hides the phrase (the sheet closed); a reveal still in flight is dropped. */
  dispose() {
    this.#epoch++;
    this.words = [];
    this.hasBip39 = false;
    this.#check = null;
    this.#dropCheck();
  }

  #revoke(grant: string) {
    this.api.revokeGrant(grant).catch(() => {});
  }

  #go(step: RecoveryStep) {
    this.step = step;
    this.changed();
  }
}
