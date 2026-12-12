// Create and restore (IOS-002, IOS-004, IOS-007, IOS-010, QT-102…105, QT-111): the Swift
// `OnboardingViewModel`, ported, in U-02's order (D2): create asks for the vault passphrase
// before the phrase and adds the wallet at the last correct chip; restore asks for it last.
// Nothing is stored before the wallet is added, and the phrase is dropped once it is.

import type { Backend } from "../api/backend";
import { hasCode } from "../api/backend";
import { noteBip39Restore } from "../app/bip39Restore";
import type { LockStateName, NetworkInfo, TrezorAccount } from "../api/generated/types";
import { t } from "../i18n";
import { ImportFileModel, type ImportApi } from "../settings/files";
import { birthHeightFor } from "./birthHeight";
import { LockModel } from "./lock";
import { failureText, Model } from "./model";
import { passphraseProblem } from "./passphrase";
import { PhraseEntry } from "./phraseEntry";
import { CREATE_COUNTS, wordsOf, type CreateCount } from "./words";

export type OnboardingStep =
  | "welcome"
  | "hardware"
  /** The vault passphrase for a network without a vault (QT-111, IOS-010). */
  | "choosePassphrase"
  /** The vault is locked or unlocked for mixing only: its passphrase comes first (D3). */
  | "unlockVault"
  /** The new phrase is on screen (IOS-003). */
  | "showPhrase"
  /** Word chips (IOS-004). */
  | "verifyPhrase"
  | "restorePhrase"
  /** BIP39 passphrase, Dash Core compatibility, scan start (QT-104, QT-105). */
  | "restoreOptions"
  /** A backup or Dash Core wallet file: its path, then what it needs (U-04 D21's import). */
  | "restoreFile"
  | "working"
  | "done"
  | "failed";

export type OnboardingFlow = "create" | "restore" | "file" | "hardware";

type DeviceApi = Pick<Backend, "trezorAccount" | "importWatchOnly">;

/** One word chip on the verify screen. */
export interface VerifyChip {
  id: number;
  word: string;
  used: boolean;
}

/** Where a restore's scan starts: genesis, a creation date's estimate, or a block height. */
export type ScanStart = "genesis" | "date" | "height";

export interface RestoreOptions {
  /** `null`: the engine's default, its tip, right for a new wallet only. */
  birthHeight: number | null;
  coreCompat: boolean;
}

export const OnboardingText = {
  get birthDateInFuture() {
    return t("onboarding.options.birthDateInFuture");
  },
  get birthDateMissing() {
    return t("onboarding.options.birthDateMissing");
  },
};

type Api = Pick<Backend, "lockStatus" | "unlock" | "unlockMixingOnly" | "createVault" | "generateMnemonic" | "checkMnemonic" | "importWallet">;

/** A number in [0, 1) from the system's CSPRNG. */
const systemRandom = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

/** Vault states that need the passphrase before a wallet can be added. */
const NEEDS_UNLOCK: ReadonlySet<LockStateName> = new Set(["locked", "unlockedMixingOnly"]);

export class OnboardingModel extends Model {
  step: OnboardingStep = "welcome";
  flow: OnboardingFlow | null = null;
  vaultState: LockStateName | null = null;
  /** An engine call is running: the screen's actions wait, and a second submit is ignored. */
  busy = false;

  // Create.
  wordCount: CreateCount = 12;
  /** Display only: filled while the phrase step shows, cleared when it ends. */
  phraseWords: string[] = [];
  /** Phrase positions (0-based) to confirm, ascending. */
  verifyChallenge: number[] = [];
  verifyChips: VerifyChip[] = [];
  /** The words picked so far, in the challenge's order. */
  verifiedWords: string[] = [];
  verifyMistake = false;
  /** Wrong chips so far: each one is announced again. */
  verifyMistakes = 0;

  // The vault passphrase.
  passphraseError: string | null = null;
  /** The unlock step's count, wait and copy: the lock screen's policy (D12). */
  readonly lock: LockModel;

  // Restore.
  readonly entry: PhraseEntry;
  /** The scan start and the date (`YYYY-MM-DD`) or height typed for it, kept while the flow
   * goes back and forth (review r1 #8). */
  scanStart: ScanStart = "genesis";
  scanDate = "";
  scanHeight = "";
  birthDateError: string | null = null;
  options: RestoreOptions = { birthHeight: null, coreCompat: false };
  /** The user said a phrase that passes only Dash Core's weak checksum came from Dash Core. */
  coreConfirmed = false;
  #coreCompatChosen = false;

  walletId: string | null = null;
  /** The wallet just made was imported with a BIP39 passphrase (the ready step says it's needed). */
  withBip39Passphrase = false;
  /** How many wallets the file restored (a backup can hold several). */
  restoredCount = 0;
  /** What a Dash Core file's import left out: keys outside its HD wallet, and scripts. */
  restoredSkipped: { keys: number; scripts: number } | null = null;
  failure: string | null = null;

  /** Restore from a file: `null` when the app gave no file commands. */
  readonly file: ImportFileModel | null;
  readonly device?: DeviceApi;
  account: TrezorAccount | null = null;

  #phrase: string | null = null;
  #bip39: string | null = null;
  #vaultPassphrase: string | null = null;
  #skipEncryption = false;
  /** The file's passphrase and the wallet name typed for it, kept from Restore until the vault exists. */
  #fileInputs: { passphrase: string | null; name: string } | null = null;
  /** What a successful unlock goes on with. */
  #afterUnlock: "create" | "restore" | "file" | "finish" = "create";
  /** Bumped when the screen goes away: a reply to a call made before is dropped. Not a flag:
   * StrictMode disposes and mounts the same model again. */
  #epoch = 0;
  /** `#epoch` when the running call started (calls run one at a time: `#exclusive`). */
  #callEpoch = 0;
  readonly #random: () => number;
  readonly #now: () => Date;

  constructor(
    private readonly api: Api,
    private readonly network: NetworkInfo["kind"],
    opts: { random?: () => number; now?: () => Date; files?: { api: ImportApi; network: string }; device?: DeviceApi } = {},
  ) {
    super();
    this.entry = new PhraseEntry(api.checkMnemonic);
    if (network === "mainnet" || network === "testnet") this.device = opts.device;
    this.file = opts.files ? new ImportFileModel(opts.files.api, opts.files.network) : null;
    this.file?.subscribe(() => this.changed());
    this.lock = new LockModel(api);
    this.#random = opts.random ?? systemRandom;
    this.#now = opts.now ?? (() => new Date());
  }

  get verifiedCount(): number {
    return this.verifiedWords.length;
  }

  get isVerified(): boolean {
    return this.verifyChallenge.length > 0 && this.verifiedCount === this.verifyChallenge.length;
  }

  setWordCount(count: number) {
    if (!CREATE_COUNTS.includes(count as CreateCount)) return;
    this.wordCount = count as CreateCount;
    this.changed();
  }

  startHardware() {
    if (!this.device || this.busy || this.step !== "welcome") return;
    this.#clear();
    this.flow = "hardware";
    this.#go("hardware");
  }

  async connectHardware() {
    const device = this.device;
    if (!device || this.step !== "hardware") return;
    await this.#exclusive(async () => {
      this.failure = null;
      try {
        const account = await device.trezorAccount();
        if (this.#stale) return;
        if (this.account && (this.account.xpub !== account.xpub || this.account.firstAddress !== account.firstAddress)) {
          this.account = null;
          this.failure = t("onboarding.hardware.errors.mismatch");
          return;
        }
        this.account = account;
      } catch (error) {
        this.account = null;
        if (!this.#stale) this.failure = failureText(error);
      }
    });
  }

  async confirmHardware() {
    if (this.step !== "hardware" || !this.account) return;
    await this.#exclusive(async () => {
      if (!(await this.#readVault())) return;
      if (this.#needsUnlock()) await this.#askUnlock("finish");
      else await this.#finish();
    });
  }

  // Create

  /** Starts a new wallet: the passphrase or the unlock first when the vault needs one, then a
   * fresh phrase. Nothing is stored yet. */
  startCreate(): Promise<void> {
    return this.#exclusive(async () => {
      this.#clear();
      this.flow = "create";
      // A new wallet has no history: `null` lets the engine start at its tip (review H-5).
      this.options = { birthHeight: null, coreCompat: false };
      if (!(await this.#readVault())) return;
      if (this.vaultState === "noVault") this.#go("choosePassphrase");
      else if (this.#needsUnlock()) await this.#askUnlock("create");
      else await this.#generate();
    });
  }

  /** The user wrote the phrase down: hide it and draw the verify challenge (D4). */
  confirmWrittenDown() {
    if (this.step !== "showPhrase" || !this.#phrase) return;
    const words = wordsOf(this.#phrase);
    const positions = this.#shuffled(words.map((_, i) => i));
    const size = Math.min(4, words.length);
    this.verifyChallenge = positions.slice(0, size).sort((a, b) => a - b);
    const asked = new Set(this.verifyChallenge.map((i) => words[i]));
    const decoys = [...new Set(positions.slice(size).map((i) => words[i]).filter((w) => !asked.has(w)))].sort().slice(0, 2);
    const chipWords = this.#shuffled([...this.verifyChallenge.map((i) => words[i]), ...decoys]);
    this.verifyChips = chipWords.map((word, id) => ({ id, word, used: false }));
    this.verifiedWords = [];
    this.verifyMistake = false;
    this.phraseWords = [];
    this.#go("verifyPhrase");
  }

  /** Whether `word` is the phrase's word at `index` (0-based). */
  verify(word: string, index: number): boolean {
    const words = this.#phrase ? wordsOf(this.#phrase) : [];
    return index >= 0 && index < words.length && words[index] === word;
  }

  /** Picks a chip for the next position. A wrong one marks the step and does not advance; the
   * last right one adds the wallet. */
  async select(chipId: number) {
    if (this.step !== "verifyPhrase" || this.isVerified || this.busy) return;
    const chip = this.verifyChips.find((c) => c.id === chipId && !c.used);
    if (!chip) return;
    if (this.verify(chip.word, this.verifyChallenge[this.verifiedCount])) {
      this.verifyChips = this.verifyChips.map((c) => (c === chip ? { ...c, used: true } : c));
      this.verifiedWords = [...this.verifiedWords, chip.word];
      this.verifyMistake = false;
      this.changed();
      if (this.isVerified) await this.#exclusive(() => this.#finish());
    } else {
      this.verifyMistake = true;
      this.verifyMistakes++;
      this.changed();
    }
  }

  // The vault passphrase

  /** The passphrase fields changed: the last refusal no longer applies. */
  passphraseEdited() {
    this.passphraseError = null;
    this.changed();
  }

  /** Takes the new vault's passphrase; `false` with `passphraseError` when it is refused. */
  async submitPassphrase(text: string, confirmation: string): Promise<boolean> {
    if (this.step !== "choosePassphrase" || this.busy) return false;
    const problem = passphraseProblem(text, confirmation);
    if (problem) {
      this.passphraseError = problem;
      this.changed();
      return false;
    }
    this.#vaultPassphrase = text;
    this.#skipEncryption = false;
    await this.#exclusive(() => this.#afterPassphrase());
    return true;
  }

  /** No passphrase: the vault's key goes to the OS secret store (D17). */
  async skipEncryption() {
    if (this.step !== "choosePassphrase" || this.busy) return;
    this.#vaultPassphrase = null;
    this.#skipEncryption = true;
    await this.#exclusive(() => this.#afterPassphrase());
  }

  /** Unlocks the existing vault fully under the lock screen's policy, then goes on. A wrong
   * passphrase stays here, with `lock.message`. */
  async unlockVault(passphrase: string) {
    if (this.step !== "unlockVault") return;
    await this.#exclusive(async () => {
      if (!(await this.lock.unlock(passphrase, false)) || this.#stale) return;
      this.vaultState = this.lock.lockState;
      if (this.#afterUnlock === "create") await this.#generate();
      else if (this.#afterUnlock === "restore") this.#go("restorePhrase");
      else if (this.#afterUnlock === "file") this.#go("restoreFile");
      else await this.#finish();
    });
  }

  // Restore

  startRestore(): Promise<void> {
    return this.#exclusive(async () => {
      this.#clear();
      this.flow = "restore";
      // Scan from genesis by default (review H-5); no lookahead: the engine's default.
      this.options = { birthHeight: 0, coreCompat: false };
      this.coreConfirmed = false;
      this.#coreCompatChosen = false;
      this.scanStart = "genesis";
      this.scanDate = "";
      this.scanHeight = "";
      this.birthDateError = null;
      if (!(await this.#readVault())) return;
      if (this.#needsUnlock()) await this.#askUnlock("restore");
      else this.#go("restorePhrase");
    });
  }

  // Restore from a file

  /** A `.dwbackup`, or a Dash Core wallet.dat or dumpwallet file, instead of a phrase. */
  startFileRestore(): Promise<void> {
    return this.#exclusive(async () => {
      if (!this.file) return;
      this.#clear();
      this.flow = "file";
      if (!(await this.#readVault())) return;
      if (this.#needsUnlock()) await this.#askUnlock("file");
      else this.#go("restoreFile");
    });
  }

  /** Restores the inspected file: checks the inputs, then asks for the new vault's passphrase
   * when there is no vault (last, as a phrase restore does), then imports. */
  async restoreFromFile(passphrase: string | null, nameText: string) {
    const file = this.file;
    if (this.step !== "restoreFile" || this.busy || !file || file.step !== "details") return;
    if (file.plan?.passphrase && !passphrase) return file.refuse(t("onboarding.file.passphraseMissing"));
    const problem = file.problem(passphrase, nameText);
    if (problem) return file.refuse(problem);
    this.#fileInputs = { passphrase, name: nameText };
    if (this.vaultState === "noVault") this.#go("choosePassphrase");
    else await this.#exclusive(() => this.#finish());
  }

  /** Checks the typed phrase (D7). */
  async updateRestoreText(text: string) {
    await this.entry.update(text, () => {
      this.coreConfirmed = false;
      this.options = { ...this.options, coreCompat: this.#coreCompatChosen || this.entry.coreOnly };
      this.changed();
    });
  }

  /** A phrase that passes only Dash Core's weak checksum is usually a typo: Continue waits until
   * the user says it came from Dash Core. */
  setCoreConfirmed(on: boolean) {
    this.coreConfirmed = on;
    this.changed();
  }

  get canContinueRestore(): boolean {
    return this.entry.valid && (!this.entry.coreOnly || this.coreConfirmed);
  }

  continueRestore() {
    if (this.step !== "restorePhrase" || !this.canContinueRestore) return;
    this.#go("restoreOptions");
  }

  /** The BIP39 passphrase ("25th word"); empty means none. */
  get bip39Passphrase(): string {
    return this.#bip39 ?? "";
  }

  setBip39Passphrase(text: string) {
    this.#bip39 = text || null;
    this.changed();
  }

  /** Dash Core compatibility (QT-104); stays on for a phrase that passes only Core's checksum. */
  setCoreCompatible(on: boolean) {
    this.#coreCompatChosen = on;
    this.options = { ...this.options, coreCompat: on || this.entry.coreOnly };
    this.changed();
  }

  setScanStart(start: ScanStart) {
    this.scanStart = start;
    if (start === "genesis") this.setBirthHeight(null);
    else if (start === "date") this.setScanDate(this.scanDate);
    else this.setScanHeight(this.scanHeight);
  }

  /** The date field's text (`YYYY-MM-DD`), read as a local date, so today is never in the
   * future (an input's `valueAsDate` is UTC midnight). A field left empty, or a day the month
   * does not have, is refused: it would scan from the first block without saying so. */
  setScanDate(text: string) {
    this.scanDate = text;
    const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    const date = ymd ? new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3])) : null;
    if (date && date.getMonth() === Number(ymd![2]) - 1 && date.getDate() === Number(ymd![3])) this.setBirthDate(date);
    else {
      this.options = { ...this.options, birthHeight: 0 };
      this.birthDateError = OnboardingText.birthDateMissing;
      this.changed();
    }
  }

  /** The height field's text; anything but a whole, non-negative number scans from genesis
   * (D7): `1234.7` is not rounded to a height the user did not type (Sol r1 minor 1). */
  setScanHeight(text: string) {
    this.scanHeight = text;
    this.setBirthHeight(Number(text));
  }

  /** Scan start from the wallet's creation date; `null` scans from genesis. */
  setBirthDate(date: Date | null) {
    this.birthDateError = null;
    if (!date || Number.isNaN(date.getTime())) this.options = { ...this.options, birthHeight: 0 };
    else if (date > this.#now()) this.birthDateError = OnboardingText.birthDateInFuture;
    else this.options = { ...this.options, birthHeight: birthHeightFor(date, this.network) };
    this.changed();
  }

  /** Scan start as a block height; `null` (or anything but a whole number) scans from genesis:
   * NaN would cross IPC as `null`, which starts at the tip. */
  setBirthHeight(height: number | null) {
    this.birthDateError = null;
    const valid = height !== null && Number.isSafeInteger(height) && height >= 0;
    this.options = { ...this.options, birthHeight: valid ? height : 0 };
    this.changed();
  }

  async finishRestore() {
    if (this.step !== "restoreOptions" || this.birthDateError !== null || !this.canContinueRestore) return;
    if (this.vaultState === "noVault") this.#go("choosePassphrase");
    else await this.#exclusive(() => this.#finish());
  }

  /** Returns to the previous screen; from a failure, to where the user can try again. Not while
   * an engine call runs: its reply would land in a flow the user left (review r2 #1). */
  back() {
    if (this.busy) return;
    switch (this.step) {
      case "hardware":
      case "showPhrase":
      case "restorePhrase":
        this.cancel();
        return;
      case "verifyPhrase":
        this.#showPhrase();
        return;
      case "restoreOptions":
        this.#go("restorePhrase");
        return;
      case "restoreFile":
        if (this.file?.step === "details") this.file.back();
        else this.cancel();
        return;
      case "choosePassphrase":
        if (this.flow === "restore") this.#go("restoreOptions");
        else if (this.flow === "file") {
          this.#fileInputs = null;
          this.#go("restoreFile");
        } else this.cancel();
        return;
      case "unlockVault":
        if (this.flow === "hardware") return this.cancel();
        if (this.#afterUnlock === "finish" && this.flow === "file") {
          this.#fileInputs = null;
          this.#go("restoreFile");
        }
        else if (this.#afterUnlock === "finish" && this.flow === "restore") this.#go("restoreOptions");
        else if (this.#afterUnlock === "finish") this.#showPhrase();
        else this.cancel();
        return;
      case "failed":
        if (!this.#activePhrase) this.cancel();
        else if (this.flow === "restore") this.#go("restoreOptions");
        else this.#showPhrase();
        return;
      default:
    }
  }

  /** Drops everything and returns to Welcome; not while an engine call runs. */
  cancel() {
    if (this.busy) return;
    this.#clear();
    this.flow = null;
    this.#go("welcome");
  }

  /** Whether a vault passphrase (or the choice to go without one) is still kept: only between
   * Choose passphrase and creating the vault (for tests). */
  get keepsVaultChoice(): boolean {
    return this.#vaultPassphrase !== null || this.#skipEncryption;
  }

  /** Drops every secret (the screen went away); replies still in flight are dropped too. */
  dispose() {
    this.#epoch++;
    this.#clear();
  }

  // Private

  /** Runs `op` unless another engine call is running (a double click, a second Enter). */
  async #exclusive(op: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.#callEpoch = this.#epoch;
    this.changed();
    try {
      await op();
    } finally {
      this.busy = false;
      this.changed();
    }
  }

  /** Creates the vault when there is none, adds the wallet, and drops every secret. A refused
   * vault passphrase (or a missing OS store) returns to Choose passphrase with the phrase and its
   * verification kept, so another passphrase can be tried (review r1 #6). A vault is created
   * without a passphrase only when the user chose that. */
  async #finish() {
    const phrase = this.#activePhrase;
    const ready = this.flow === "file" ? this.#fileInputs : this.flow === "hardware" ? this.account : phrase;
    if (!ready || this.step === "working") return;
    if (this.vaultState === "noVault" && !this.#vaultPassphrase && !this.#skipEncryption) return this.#go("choosePassphrase");
    this.#go("working");
    if (this.vaultState === "noVault") {
      try {
        const status = await this.api.createVault(this.#skipEncryption ? null : this.#vaultPassphrase);
        if (this.#stale) return;
        this.vaultState = status.state;
      } catch (e) {
        if (this.#stale) return;
        this.passphraseError = failureText(e);
        this.#go("choosePassphrase");
        return;
      } finally {
        this.#dropVaultChoice();
      }
    }
    if (this.flow === "file") return this.#finishFile();
    const withBip39 = this.flow === "restore" && !!this.#bip39;
    try {
      const id = this.flow === "hardware"
        ? await this.device!.importWatchOnly(this.account!.xpub, { name: "Trezor", birthHeight: 0, lookahead: null })
        : await this.api.importWallet(phrase!, this.#bip39, {
            name: null,
            birthHeight: this.options.birthHeight,
            coreCompat: this.options.coreCompat,
            lookahead: null,
          });
      if (withBip39) noteBip39Restore(id);
      if (this.#stale) return;
      const withBip39Passphrase = this.#bip39 !== null;
      this.#clear();
      this.walletId = id;
      this.withBip39Passphrase = withBip39Passphrase;
      this.#go("done");
    } catch (e) {
      if (this.#stale) return;
      if (hasCode(e, "vault.locked") || hasCode(e, "vault.mixing_only")) {
        this.vaultState = "locked";
        await this.#askUnlock("finish");
      } else {
        this.failure = failureText(e);
        this.#go("failed");
      }
    }
  }

  /** The vault exists and is unlocked: imports the file. A refusal goes back to the file's
   * details with its sentence; a locked vault asks for the unlock and comes back here. */
  async #finishFile() {
    const file = this.file;
    const inputs = this.#fileInputs;
    if (!file || !inputs) return;
    this.#go("working");
    await file.run(inputs.passphrase, inputs.name);
    if (this.#stale) return;
    if (file.step === "done" && file.done && file.done.walletIds.length > 0) {
      const { walletIds: ids, report } = file.done;
      this.#clear();
      this.walletId = ids[0];
      this.restoredCount = ids.length;
      this.restoredSkipped = report && (report.keysNotImported > 0 || report.scriptsNotImported > 0) ? { keys: report.keysNotImported, scripts: report.scriptsNotImported } : null;
      this.#go("done");
    } else if (file.step === "done") {
      // A backup that held no wallet: nothing to open. Back to the file, the vault kept.
      this.#fileInputs = null;
      file.back();
      file.refuse(t("onboarding.file.emptyBackup"));
      this.#go("restoreFile");
    } else if (hasCode(file.failure, "vault.locked") || hasCode(file.failure, "vault.mixing_only") || hasCode(file.failure, "backup.vault_locked")) {
      this.vaultState = "locked";
      await this.#askUnlock("finish");
    } else {
      this.#fileInputs = null;
      this.#go("restoreFile");
    }
  }

  /** The screen went away since the running call started: its replies are dropped. Only
   * meaningful inside `#exclusive`, which records the epoch a call starts in. */
  get #stale(): boolean {
    return this.#callEpoch !== this.#epoch;
  }

  get #activePhrase(): string | null {
    return this.flow === "restore" ? this.entry.phrase : this.#phrase;
  }

  async #generate() {
    try {
      const phrase = await this.api.generateMnemonic(this.wordCount);
      if (this.#stale) return;
      this.#phrase = phrase;
    } catch (e) {
      if (this.#stale) return;
      // Nothing will use the vault passphrase now (review r1-Sol minor 2).
      this.#dropVaultChoice();
      this.failure = failureText(e);
      this.#go("failed");
      return;
    }
    this.#showPhrase();
  }

  #showPhrase() {
    if (!this.#phrase) return;
    this.phraseWords = wordsOf(this.#phrase);
    this.#resetVerify();
    this.#go("showPhrase");
  }

  async #afterPassphrase() {
    this.passphraseError = null;
    // A create flow comes back here verified when the vault refused its passphrase.
    if (this.flow === "create" && !this.isVerified) await this.#generate();
    else if (this.flow === "file" && !this.#fileInputs) this.#go("restoreFile");
    else await this.#finish();
  }

  async #readVault(): Promise<boolean> {
    try {
      const status = await this.api.lockStatus();
      if (this.#stale) return false;
      this.vaultState = status.state;
      return true;
    } catch (e) {
      if (this.#stale) return false;
      this.failure = failureText(e);
      this.#go("failed");
      return false;
    }
  }

  #needsUnlock(): boolean {
    return this.vaultState !== null && NEEDS_UNLOCK.has(this.vaultState);
  }

  /** The unlock step, with the vault's count and wait read first (D3, D12). */
  async #askUnlock(next: "create" | "restore" | "file" | "finish") {
    this.#afterUnlock = next;
    this.lock.message = null;
    this.#go("unlockVault");
    await this.lock.load();
  }

  #resetVerify() {
    this.verifyChips = [];
    this.verifyChallenge = [];
    this.verifiedWords = [];
    this.verifyMistake = false;
  }

  #shuffled<T>(items: T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(this.#random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  #go(step: OnboardingStep) {
    this.step = step;
    this.changed();
  }

  #dropVaultChoice() {
    this.#vaultPassphrase = null;
    this.#skipEncryption = false;
  }

  #clear() {
    this.account = null;
    this.#fileInputs = null;
    this.restoredCount = 0;
    this.restoredSkipped = null;
    this.file?.reset();
    this.#phrase = null;
    this.#bip39 = null;
    this.#dropVaultChoice();
    this.phraseWords = [];
    this.#resetVerify();
    this.entry.clear();
    this.failure = null;
    this.walletId = null;
    this.withBip39Passphrase = false;
  }
}
