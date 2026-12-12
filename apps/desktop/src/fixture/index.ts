// dw-fixture-module: never in a production build (vite.config.ts, noFixtureModules).
// The fixture backend (U-07): an engine-free stand-in for dw-app at the IPC boundary. It
// installs Tauri's mock IPC, so the renderer runs its real code path (the generated command
// wrappers and the `engine://event` listener) against a scenario's `World`.
//
// Never part of a production build: main.tsx reaches this module only through
// `if (__DW_FIXTURES__) await import(...)`, which `vite build` drops, and
// scripts/check-bundle.mjs fails the build if `FIXTURE_SENTINEL` shows up in `dist/`.

import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { COMMANDS, ENGINE_EVENT, SHELL_EVENT, type AppError, type AppEvent, type CommandName, type ShellEvent } from "../api/generated/commands";
import type { ConnectStep, ConnectStepStatus, LinkRoute, MoveProgressStatus, MoveStage, MoveToCoreOutcome, PlatformFundOutcome, ShieldOutcome, ShieldedSpendOutcome, ShellCommand, ThemeName, NetworkKind, UpdatePhase } from "../api/generated/types";
import { NOT_PRIVATE_REASONS, type NotPrivateReason } from "../api/storeOpen";
import { startingPhase, UPDATE_FAULTS, type UpdateFault, type UpdatesWorld } from "./updates";
import {
  isErrorClass,
  notPrivateFailure,
  RESTORE_FAILURE_NAMES,
  restoreFailure,
  sampleError,
  STORE_SCREEN_NAMES,
  STORE_SCREENS,
  UPGRADE_NOTICE_NAMES,
  UPGRADE_NOTICES,
  type ErrorClass,
  type StoreScreenName,
  type UpgradeNoticeName,
} from "./errors";
import { landSend, PENDING_HANDLERS, switchedWorld } from "./pending";
import { landIncoming } from "./incoming";
import { CONNECT_REQUEST, CONNECT_STEP_DELAY_MS } from "./connect";
import { acceptOutgoing, HANDLERS, recordPhraseBackup, registrationRun, type Ctx } from "./handlers";
import { restarted } from "./registration";
import { buildWorld, DEFAULT_SCENARIO, FIXTURE_WALLET_ID, isScenario, type ScenarioName, type World } from "./scenarios";
import { withPrices } from "./rates";
import { receivePayment, type PaymentSource } from "./send";
import { replaceWalletConnectProposals } from "./walletconnect";
import { FIXTURE_NOW } from "./wallet";
import { ui } from "../app/ui";
import { isLanguage } from "../i18n";
import { FIXTURE_DATA_DIR, isLanguageTag } from "./settings";
import { forgetPricesDefault } from "../fiat/consent";
import { applyPhoneCoinJoin } from "./coinjoin";
import { answerPrompt, applyPhone, PHONE_LOCKS, PHONE_WALLETS, PROMPT_ANSWERS, promptFor, systemPrompt, type PhoneOptions, type PromptAnswer } from "./phone";

/** Present in every fixture build and in no production build (scripts/check-bundle.mjs). */
export const FIXTURE_SENTINEL = "dw-fixture-backend:U-07";

export interface FixtureOptions {
  scenario: ScenarioName;
  theme?: ThemeName | null;
  network?: NetworkKind;
  /** The fixture phone (`device=ios|android` with `phoneLock=`, `unlock=`, `prompt=`, `promptMs=`;
   * fixture/phone.ts): its lock, the vault's kind and the system prompt's answers. */
  phone?: PhoneOptions;
  /** `coinjoin=on|off`: a phone's CoinJoin option, which is off by default there. */
  coinjoin?: "on" | "off";
  /** `spendUnconfirmed=off`: Settings ▸ Spend unconfirmed funds starts off. */
  spendUnconfirmedOff?: boolean;
  /** `giftCards=on`: the CTX gift cards already turned on for the scenario's network. */
  giftCards?: boolean;
  /** `offline=1`: SPV runs with no peers and has made no progress for a while (airplane mode). */
  offline?: boolean;
  /** Commands that reject with a sample of the error class instead of running. */
  failures?: Partial<Record<CommandName, ErrorClass>>;
  /** Every engine command answers after this many ms (loading states). `launch_info` does not
   * wait: dw-app answers it from its launch options, before the window shows anything. */
  delayMs?: number;
  /** Commands whose first call is held from the page's start (`hold=<command>`): a read that is still
   * out when the screen shows. `release(command)` lets it answer. A relaunch holds them again. */
  holds?: CommandName[];
  /** The saved language (`lang=<tag>`, MP-14): a shipped one or a pseudo-locale (`en-XA` long,
   * `ar-XB` right to left). Applied on every load, a relaunch's included. */
  language?: string;
  /** `savedLang=<tag>`: any well-formed tag as a hand-edited or older settings file may hold it
   * (`EN`, `pt-BR`), shipped or not. Seeds a fresh world only, so a relaunch keeps what was saved. */
  savedLanguage?: string;
  /** This copy's update availability (`updates=<availability>`, PK-03); with `update=<version>`, the
   * version the stable feed serves, `updatePhase=<kind>` the phase it starts in and
   * `updateFault=<fault>` what goes wrong next. `updateCandidate=<version>` makes the build a release
   * candidate (`<appVersion>-rc.1`) that reads the candidate feed only, which serves `<version>`;
   * `updateTrack=candidate` saves the choice of release candidates. */
  updates?: UpdatesWorld["availability"];
  updateServes?: string;
  updateCandidate?: string;
  updateTrack?: "stable" | "candidate";
  updatePhase?: UpdatePhase["kind"];
  updateFault?: UpdateFault;
  /** `openRefused=<screen>`: `open_network` refuses the wallet data with one of `screen_for`'s screens
   * (a fresh world only). */
  openRefused?: StoreScreenName;
  /** `notPrivate=<reason>`: `open_network` refuses the data root as one others can change (a fresh world only). */
  notPrivate?: NotPrivateReason;
  /** `capture=unavailable`: the shell cannot keep a shown secret out of screenshots (iOS, Linux). */
  captureUnavailable?: boolean;
  /** `pin=unsupported`: no PIN flow is offered and the PIN commands refuse, as in the app today. */
  pinUnsupported?: boolean;
  /** `backup=pending`: the open wallet was made with "Later" (its phrase not yet backed up). */
  backupPending?: boolean;
  /** `storageInUse=retry|restart`: `open_network` finds the data still held, once or until a restart
   * (a fresh world only). */
  storageInUse?: "retry" | "restart";
  /** `openRestore=<state>:<cause>`: `open_network` stops at a restore the user asked for (a fresh world
   * only). */
  openRestore?: string;
  /** `openRetry=yes`: `open_network` stops on the machine while it upgrades the store (a fresh world only). */
  openRetry?: boolean;
  /** `addressSendsOff=yes`: a build that keeps the Platform addresses' funds paths off on mainnet (a fresh
   * world only). */
  addressSendsOff?: boolean;
  /** `upgradeNotice=<name>`: `open_network` carries the store upgrade's notice (a fresh world only). */
  upgradeNotice?: UpgradeNoticeName;
  /** `restoreAvailable=yes|no`: whether a verified snapshot is there to restore (a fresh world only). */
  restoreAvailable?: boolean;
  /** `restored=yes`: the network's wallet data was restored and RESTORED is still set (a fresh world only). */
  restored?: boolean;
  /** `mainnetLook=1`: deterministic mainnet presentation for release screenshots (mainnet network,
   * fresh USD prices, 1.0.0 version label, and mainnet-shaped seeded addresses and masternode ports
   * on the initial fixture world). */
  mainnetLook?: boolean;
  /** `wcConfigured=yes|no`: whether DW_WALLETCONNECT_PROJECT_ID is configured in the fixture world. */
  wcConfigured?: boolean;
  /** `wcPersistenceBlocked=yes|no`: simulate an unreadable saved WalletConnect state file. */
  wcPersistenceBlocked?: boolean;
  /** `wcVerify=verified|unverified|domainMismatch|scam`: verification status on paired proposals. */
  wcVerify?: "verified" | "unverified" | "domainMismatch" | "scam";
}

export interface FixtureHandle {
  readonly sentinel: string;
  /** How the phone's next system prompts end (fixture/phone.ts); the last one stays. */
  setPromptAnswers(answers: PromptAnswer[]): void;
  /** Ends a held system prompt (`prompt=hold`). */
  answerPrompt(answer: Exclude<PromptAnswer, "hold">): void;
  readonly scenario: ScenarioName;
  readonly world: World;
  /** Sends an engine event, as dw-app's bridge would. */
  emit(event: AppEvent): void;
  /** A payment of `duffs` arrives at the wallet's current receiving address (the next one is current
   * from then on): its row, `historyChanged` and `newTransactions`, learned live or by the catch-up
   * scan (`source`). Returns the address paid. */
  receivePayment(duffs: number, walletId?: string, to?: string, source?: PaymentSource): string;
  /** Queues links as dw-app's shell routed them and says so (`linksPending`), as a clicked link
   * or a second launch would. */
  deliverLinks(routes: LinkRoute[]): void;
  /** A native menu or tray command. */
  shellCommand(command: ShellCommand): void;
  /** Any other shell event (`pasted` from the system Paste button, `presence`). */
  shellEvent(event: ShellEvent): void;
  /** Every pending WalletConnect proposal goes away and a different dapp proposes. */
  replaceWalletConnectProposals(): void;
  /** The app's language as Settings ▸ General sets it, with no navigation: what is open stays open. */
  setLanguage(tag: string | null): void;
  /** Makes `command` reject with a sample of `cls` from now on (`null` clears it). */
  fail(command: CommandName, cls: ErrorClass | null): void;
  /** Holds the next call of `command`: it answers from the world as it is when called, a result
   * or an error, but only once the returned function is called (a reply that arrives late). */
  hold(command: CommandName, atMoveStage?: MoveStage): () => void;
  /** Delays the next successful move's settled event while allowing its reply through. */
  holdMoveSettlement(): () => void;
  /** Releases the call a `hold=` URL option held at the start (no-op when none is out). */
  release(command: CommandName): void;
  /** Every command called so far, in order. */
  readonly calls: string[];
  /** Platform takes a held send after all (its row becomes `done`, the credits are debited), with
   * no signal to the app, as the engine settles it between two reads. */
  landPlatformSend(id: string): void;
  /** Holds back the arrival of each later move between two balances (`incoming_transfers` lists it). */
  deferArrivals(): void;
  /** Every held arrival reaches its destination. */
  landIncoming(): void;
  /** One step of `draft`'s registration run, where the network would answer (DP1-09);
   * `false` when it has no run. */
  advanceRegistration(draft: string, walletId?: string): boolean;
  /** `draft`'s run fails with `code`: `retryable` keeps it for Continue; a `name.*` code ends it
   * with the identity but no name. */
  failRegistration(draft: string, code: string, retryable: boolean, walletId?: string): boolean;
  /** The other side accepts the main identity's pending request to `contact` (DP2-02);
   * `false` when none waits. */
  acceptRequest(contact: string, walletId?: string): boolean;
  /** Quits and relaunches the app (DP1-09): the world as the engine left it on disk, without
   * its grants, leases and runs, and the vault locked. Reloads the page. */
  relaunch(): void;
  /** The renderer's clock (`Backend.now`). A test may move it; the handlers keep FIXTURE_NOW. */
  now: Date;
  readonly locale: string;
  /** `pin=unsupported`: the build makes no PIN wallets, as the app's until its PIN commands land. */
  readonly pinSupported: boolean;
}

const notImplemented = (call: string): AppError => ({
  code: "platform.not_implemented",
  message: `the fixture backend has no handler for ${call}`,
  data: { kind: "call", call },
});

const UPDATE_AVAILABILITIES: UpdatesWorld["availability"][] = ["available", "notInThisBuild", "flatpak", "packageManager", "notInstalled", "moveToApplications"];
const UPDATE_PHASES: UpdatePhase["kind"][] = ["idle", "checking", "upToDate", "found", "downloaded", "downloading", "installing", "installed", "restartRequired"];

function oneOf<T extends string>(p: URLSearchParams, name: string, allowed: readonly T[]): T | undefined {
  const v = p.get(name);
  if (v !== null && !allowed.includes(v as T)) throw new Error(`unknown ${name}=${v}`);
  return (v ?? undefined) as T | undefined;
}

/** Where `relaunch` leaves the world for the next page load (one tab's session). */
const RELAUNCH_KEY = "dw-fixture-relaunch";
const MOVE_COMMANDS = new Set(["shield_from_core", "unshield_to_core", "unshield_to_platform", "platform_fund", "resume_platform_fund", "platform_move_to_core"]);

type FixtureAnswer = { result: unknown } | { error: unknown };

function moveOutcome(answer: FixtureAnswer): MoveProgressStatus {
  if ("error" in answer) {
    const code = (answer.error as Partial<AppError> | null)?.code ?? "internal";
    return code === "platform.broadcast_unknown" ? { kind: "pending" } : { kind: "failed", code };
  }
  const result = answer.result as ShieldOutcome | ShieldedSpendOutcome | PlatformFundOutcome | MoveToCoreOutcome;
  const { state } = result;
  if (typeof state === "string") {
    const confirmed = state === "done" && (!("winnerKnown" in result) || result.winnerKnown !== false);
    return { kind: confirmed ? "done" : "pending" };
  }
  if (state.kind === "applied") return { kind: "done" };
  if (state.kind === "notApplied") return { kind: "failed", code: state.error };
  return { kind: "pending" };
}

/** The world `relaunch` left, if this load is one; consumed. */
function relaunchedWorld(): World | null {
  if (typeof sessionStorage === "undefined") return null;
  const saved = sessionStorage.getItem(RELAUNCH_KEY);
  if (saved === null) return null;
  sessionStorage.removeItem(RELAUNCH_KEY);
  return restarted(JSON.parse(saved) as World);
}

/** Rewrites seeded testnet-shaped fixture fields (Shielded, Platform, wallet rows/coins and
 * masternode addresses/ports) to mainnet-shaped values for product screenshots. */
function applyMainnetLook(world: World) {
  const mainnetAddr = (address: string | null) => (address?.startsWith("y") ? `X${address.slice(1)}` : address);
  const mainnetBech32 = (address: string | null) => (address?.startsWith("tdash1") ? address.slice(1) : address);
  const mainnetService = (service: string | null) => (service ? service.replace(/:19999$/, ":9999") : service);

  withPrices(world);
  world.launch = { ...world.launch, appVersion: "1.0.0", buildVersion: "1.0.0" };

  if (world.pending.shielded) {
    world.pending.shielded.address = mainnetBech32(world.pending.shielded.address) ?? world.pending.shielded.address;
    for (const item of world.pending.shielded.activity) {
      item.counterparty = mainnetBech32(item.counterparty);
    }
  }

  if (world.pending.platform) {
    const p = world.pending.platform;
    p.receive = { ...p.receive, address: mainnetBech32(p.receive.address) ?? p.receive.address };
    p.addresses = p.addresses.map((a) => ({ ...a, address: mainnetBech32(a.address) ?? a.address }));
    p.activity = p.activity.map((item) => ({
      ...item,
      address: mainnetBech32(item.address),
      to: mainnetBech32(item.to),
    }));
  }

  for (const w of world.wallets) {
    for (const row of w.rows) row.address = mainnetAddr(row.address);
    for (const coin of w.coins) coin.address = mainnetAddr(coin.address) ?? coin.address;
  }

  const m = world.masternodes;
  if (m.listState.height !== null) m.listState = { ...m.listState, height: 2_184_880 };
  for (const item of m.listed) {
    item.facts = {
      ...item.facts,
      service: mainnetService(item.facts.service),
      votingAddress: mainnetAddr(item.facts.votingAddress) ?? item.facts.votingAddress,
      platformHttpPort: item.facts.platformHttpPort === 1443 ? 443 : item.facts.platformHttpPort,
    };
  }
  for (const row of m.rows) {
    row.service = mainnetService(row.service);
    row.payoutAddress = mainnetAddr(row.payoutAddress);
  }
  for (const list of Object.values(m.payouts)) {
    for (const p of list) p.address = mainnetAddr(p.address) ?? p.address;
  }
}

export function installFixture(opts: FixtureOptions): FixtureHandle {
  const carried = relaunchedWorld() ?? switchedWorld();
  const world = carried ?? buildWorld(opts.scenario, opts.theme ?? null);
  // A new world is a fresh install: prices' once-per-install default (fiat/consent.tsx) is due again.
  if (!carried) forgetPricesDefault();
  if (!carried && opts.mainnetLook) applyMainnetLook(world);
  // Before the phone: its PIN failures read the backup (a pending one never destroys the PIN).
  if (!carried && opts.backupPending) for (const w of world.wallets.filter((x) => !x.summary.watchOnly).slice(0, 1)) recordPhraseBackup(world, w.summary.walletId, "pending");
  if (!carried && opts.phone) applyPhone(world, opts.phone);
  if (!carried && opts.phone) applyPhoneCoinJoin(world, opts.coinjoin);
  if (!carried && opts.spendUnconfirmedOff) world.settings.spendUnconfirmedChange = false;
  if (world.phone && opts.phone?.promptMs !== undefined) world.phone.promptMs = opts.phone.promptMs;
  if (!carried && opts.savedLanguage) world.settings.ui = { ...world.settings.ui, language: opts.savedLanguage };
  if (opts.language) world.settings.ui = { ...world.settings.ui, language: opts.language };
  if (opts.updates) world.updates.availability = opts.updates;
  if (opts.updateServes) world.updates.serves = opts.updateServes;
  if (opts.updateCandidate) {
    world.updates.feeds = { stable: false, candidate: true };
    world.updates.servesCandidate = opts.updateCandidate;
    world.launch.buildVersion = `${world.launch.appVersion}-rc.1`;
  }
  if (opts.updateTrack) world.settings.ui = { ...world.settings.ui, updateChannel: opts.updateTrack };
  if (opts.updatePhase) {
    const onCandidates = world.updates.feeds.candidate && world.settings.ui.updateChannel === "candidate";
    world.updates.phaseChannel = onCandidates ? "candidate" : "stable";
    world.updates.phase = startingPhase(opts.updatePhase, (onCandidates ? world.updates.servesCandidate : world.updates.serves) ?? "0.0.0");
  }
  if (opts.updateFault) world.updates.fault = opts.updateFault;
  if (opts.network) {
    world.launch.network = { kind: opts.network, dirName: opts.network, unitName: opts.network === "mainnet" ? "DASH" : "tDASH" };
    world.pending.networkChoice = { chosen: opts.network === "testnet" ? "mainnet" : "testnet", saved: true };
    world.networkForced = true;
  }
  if (!carried && opts.offline) world.sync = { ...world.sync, running: true, connectedPeers: 0, caughtUp: false, secondsSinceProgress: 90 };
  if (!carried && opts.giftCards) world.settings.ui = { ...world.settings.ui, ctxGiftCardsNetworks: [world.launch.network.dirName] };
  const dataDir = `${FIXTURE_DATA_DIR}/${world.launch.network.dirName}`;
  if (!carried && opts.openRefused) world.openRefusal = STORE_SCREENS[opts.openRefused](dataDir);
  if (!carried && opts.notPrivate) world.openNotPrivate = notPrivateFailure(opts.notPrivate, FIXTURE_DATA_DIR);
  if (opts.captureUnavailable) world.captureUnavailable = true;
  if (!carried && opts.storageInUse) world.storageHeld = { retryable: opts.storageInUse === "retry" };
  if (!carried && opts.openRestore) world.openRestore = restoreFailure(opts.openRestore, dataDir);
  if (!carried && opts.openRetry) world.openRetry = true;
  if (!carried && opts.addressSendsOff) world.addressSendsOff = true;
  if (!carried && opts.upgradeNotice) world.upgradeNotice = UPGRADE_NOTICES[opts.upgradeNotice];
  if (!carried && opts.restoreAvailable !== undefined) world.restoreAvailable = opts.restoreAvailable;
  if (!carried && opts.restored) world.restored = true;
  if (opts.wcConfigured !== undefined) world.walletConnect = { ...world.walletConnect, configured: opts.wcConfigured };
  if (opts.wcPersistenceBlocked !== undefined) {
    world.walletConnect = { ...world.walletConnect, persistenceBlocked: opts.wcPersistenceBlocked };
  }
  if (opts.wcVerify !== undefined) {
    world.walletConnect = { ...world.walletConnect, verifyStatus: opts.wcVerify };
  }
  const failures = new Map(Object.entries(opts.failures ?? {}) as [CommandName, ErrorClass][]);
  const calls: string[] = [];
  let heldSettlement: Promise<void> | null = null;
  const held = new Map<string, { promise: Promise<void>; atMoveStage?: MoveStage }>();
  const startHold = (command: string, atMoveStage?: MoveStage) => {
    let release = () => {};
    held.set(command, { promise: new Promise<void>((r) => (release = r)), atMoveStage });
    return () => release();
  };
  const startReleases = new Map<string, () => void>();
  for (const c of opts.holds ?? []) startReleases.set(c, startHold(c));
  const relaunch = () => {
    sessionStorage.setItem(RELAUNCH_KEY, JSON.stringify(world));
    location.reload();
  };
  const ctx: Ctx = { world, emit: (event) => void emit(ENGINE_EVENT, event), relaunch };

  const UNDELAYED = new Set(["launch_info", "ui_settings"]);
  mockIPC(
    async (cmd, payload) => {
      calls.push(cmd);
      // `delay` is a slow engine; the launch reads are dw-app's own, before any engine (U-04 D29).
      if (opts.delayMs && !UNDELAYED.has(cmd)) await new Promise((r) => setTimeout(r, opts.delayMs));
      const cls = failures.get(cmd as CommandName);
      const { walletId, progressId } = (payload ?? {}) as { walletId?: string; progressId?: number };
      const network = world.launch.network.dirName;
      const progress = (MOVE_COMMANDS.has(cmd) && walletId && typeof progressId === "number")
        ? (stage: MoveStage, status: MoveProgressStatus) => ctx.emit({
          kind: "moveProgress", network, walletId, progressId, stage, status,
        })
        : null;
      // A held call that is set to fail fails late, as it answers.
      if (cls && !held.has(cmd) && !progress) throw sampleError(cls);
      const handler = (HANDLERS[cmd as CommandName] ?? PENDING_HANDLERS[cmd]) as ((args: unknown, ctx: Ctx) => unknown) | undefined;
      if (!handler) throw notImplemented(cmd);
      // The phone's system prompt comes first, as dw-app shows it before it reads the device secret.
      const asked = promptFor(world, cmd, (payload ?? {}) as Record<string, unknown>);
      if (asked && world.phone) await systemPrompt(world.phone, asked.prompt, asked.biometricOnly);
      const stages: MoveStage[] = ["checkTransfer"];
      const callContext: Ctx = progress ? { ...ctx, moveStage: (stage) => stages.push(stage) } : ctx;
      let answer: FixtureAnswer;
      try {
        if (cls === "artifact" && progress) {
          if (cmd === "shield_from_core" || cmd === "platform_fund") stages.push("coreAssetLock");
          else if (cmd === "resume_platform_fund") stages.push("confirmCoreLock", "platformSubmission");
          else if (cmd === "platform_move_to_core") stages.push("buildPlatformWithdrawal", "platformSubmission");
          else stages.push("shieldedProof", "platformSubmission");
        }
        if (cls) throw sampleError(cls);
        answer = { result: handler(payload ?? {}, callContext) };
      } catch (error) {
        answer = { error };
      }
      const last = stages[stages.length - 1];
      const release = held.get(cmd);
      if (release) {
        held.delete(cmd);
        const pause = release.atMoveStage ? stages.indexOf(release.atMoveStage) : Math.min(1, stages.length - 1);
        for (const stage of stages.splice(0, Math.max(1, pause + 1))) progress?.(stage, { kind: "running" });
        await release.promise;
      }
      if (cmd === "app_connect_approve" && walletId) {
        const { linkId } = (payload ?? {}) as { linkId?: string };
        const link = linkId ? world.connect?.[linkId] : undefined;
        const emitConnect = (step: ConnectStep, status: ConnectStepStatus) =>
          ctx.emit({ kind: "appConnectProgress", network, walletId, request: CONNECT_REQUEST, step, status });
        if (link?.outcome === "slowSteps" && !("error" in answer)) {
          const wait = () => new Promise((r) => setTimeout(r, link.stepDelayMs ?? CONNECT_STEP_DELAY_MS));
          await wait();
          emitConnect("keys", "active");
          await wait();
          emitConnect("keys", "done");
          emitConnect("confirm", "active");
          await wait();
          emitConnect("confirm", "done");
          emitConnect("send", "active");
          await wait();
          emitConnect("send", "done");
        } else if (!("error" in answer)) {
          emitConnect("keys", "active");
          emitConnect("keys", "done");
          emitConnect("confirm", "active");
          emitConnect("confirm", "done");
          emitConnect("send", "active");
          emitConnect("send", "done");
        }
      }
      if (progress) {
        for (const stage of stages) progress(stage, { kind: "running" });
        const status: MoveProgressStatus = moveOutcome(answer);
        if (status.kind === "done" && heldSettlement) {
          void heldSettlement.then(() => progress(last, status));
          heldSettlement = null;
        } else progress(last, status);
      }
      if ("error" in answer) throw answer.error;
      return answer.result;
    },
    { shouldMockEvents: true },
  );

  return {
    sentinel: FIXTURE_SENTINEL,
    setPromptAnswers: (answers) => {
      if (world.phone) world.phone.answers = answers.length > 0 ? answers : ["ok"];
    },
    answerPrompt,
    scenario: opts.scenario,
    world,
    emit: ctx.emit,
    receivePayment: (duffs, walletId = FIXTURE_WALLET_ID, to, source) => receivePayment(ctx, walletId, duffs, to, source),
    deliverLinks: (routes) => {
      world.links.push(...routes);
      void emit(SHELL_EVENT, { kind: "linksPending" } satisfies ShellEvent);
    },
    shellCommand: (command) => void emit(SHELL_EVENT, { kind: "command", command } satisfies ShellEvent),
    shellEvent: (event) => void emit(SHELL_EVENT, event),
    replaceWalletConnectProposals: () => {
      replaceWalletConnectProposals(world);
      void emit(SHELL_EVENT, { kind: "walletConnectChanged" } satisfies ShellEvent);
    },
    setLanguage: (language) => ui.set({ prefs: { ...ui.get().prefs, language } }),
    fail: (command, cls) => (cls ? failures.set(command, cls) : failures.delete(command)),
    hold: startHold,
    holdMoveSettlement: () => {
      let release = () => {};
      heldSettlement = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    release: (command) => void startReleases.get(command)?.(),
    advanceRegistration: (draft, walletId = FIXTURE_WALLET_ID) => registrationRun.advance(ctx, walletId, draft),
    failRegistration: (draft, code, retryable, walletId = FIXTURE_WALLET_ID) => registrationRun.fail(ctx, walletId, draft, code, retryable),
    acceptRequest: (contact, walletId = FIXTURE_WALLET_ID) => acceptOutgoing(ctx, walletId, contact),
    relaunch,
    calls,
    deferArrivals: () => void (world.incoming = { defer: true, arrivals: world.incoming?.arrivals ?? [] }),
    landIncoming: () => landIncoming(ctx),
    landPlatformSend: (id) => {
      if (world.pending.platform) landSend(world.pending.platform, id);
    },
    now: FIXTURE_NOW,
    locale: "en-US",
    pinSupported: !opts.pinUnsupported,
  };
}

/** `?scenario=<name>&theme=light|dark&network=mainnet|testnet|regtest&mainnetLook=1&lang=<tag>&savedLang=<tag>&updates=<availability>&update=<version>&updatePhase=<kind>&updateFault=<fault>&fail=<command>:<class>&hold=<command>&delay=<ms>&openRefused=<screen>&notPrivate=<reason>&capture=unavailable&pin=unsupported&backup=pending&storageInUse=retry|restart&openRestore=<state>:<cause>&restoreAvailable=yes|no&restored=yes`. `fail` and `hold` repeat; an
 * `error-<class>` scenario is `funded` with `list_wallets` failing with that class. Unknown
 * names throw, so a typo in a test URL fails loudly instead of showing the default. */
export function fixtureOptionsFromUrl(search: string): FixtureOptions {
  const p = new URLSearchParams(search);
  const t = p.get("theme");
  const theme: ThemeName | null = t === "light" || t === "dark" ? t : null;
  const n = p.get("network");
  const network: NetworkKind | undefined = n === "mainnet" || n === "testnet" || n === "regtest" ? n : undefined;
  const failures: Partial<Record<CommandName, ErrorClass>> = {};
  let scenario: ScenarioName = DEFAULT_SCENARIO;
  const name = p.get("scenario");
  if (name?.startsWith("error-")) {
    const cls = name.slice("error-".length);
    if (!isErrorClass(cls)) throw new Error(`unknown error class ${cls}`);
    failures.list_wallets = cls;
  } else if (name !== null) {
    if (!isScenario(name)) throw new Error(`unknown fixture scenario ${name}`);
    scenario = name;
  }
  for (const f of p.getAll("fail")) {
    const [command, cls] = f.split(":");
    if (!Object.hasOwn(COMMANDS, command) || !cls || !isErrorClass(cls)) throw new Error(`bad fail=${f}: expected <command>:<error class>`);
    failures[command as CommandName] = cls;
  }
  const holds: CommandName[] = [];
  for (const c of p.getAll("hold")) {
    if (!Object.hasOwn(COMMANDS, c)) throw new Error(`bad hold=${c}: not a command`);
    holds.push(c as CommandName);
  }
  const saved = p.get("savedLang");
  if (saved !== null && !isLanguageTag(saved)) throw new Error(`bad savedLang=${saved}: not a language tag`);
  if (saved !== null && p.has("lang")) throw new Error("give lang= or savedLang=, not both");
  const savedLanguage = saved ?? undefined;
  const language = p.get("lang") ?? undefined;
  if (language !== undefined && !isLanguage(language)) throw new Error(`unknown language ${language}`);
  const updates = oneOf(p, "updates", UPDATE_AVAILABILITIES);
  const updateServes = p.get("update") ?? undefined;
  const updateCandidate = p.get("updateCandidate") ?? undefined;
  const updateTrack = oneOf(p, "updateTrack", ["stable", "candidate"] as const);
  const updatePhase = oneOf(p, "updatePhase", UPDATE_PHASES);
  const updateFault = oneOf(p, "updateFault", UPDATE_FAULTS);
  const delay = Number(p.get("delay") ?? 0);
  const openRefused = oneOf(p, "openRefused", STORE_SCREEN_NAMES);
  const notPrivate = oneOf(p, "notPrivate", NOT_PRIVATE_REASONS);
  const captureUnavailable = oneOf(p, "capture", ["unavailable"] as const) === "unavailable" || undefined;
  const storageInUse = oneOf(p, "storageInUse", ["retry", "restart"] as const);
  const openRestore = oneOf(p, "openRestore", RESTORE_FAILURE_NAMES);
  const available = oneOf(p, "restoreAvailable", ["yes", "no"] as const);
  const openRetry = oneOf(p, "openRetry", ["yes"] as const) === "yes" || undefined;
  const addressSendsOff = oneOf(p, "addressSendsOff", ["yes"] as const) === "yes" || undefined;
  const upgradeNotice = oneOf(p, "upgradeNotice", UPGRADE_NOTICE_NAMES);
  const restored = oneOf(p, "restored", ["yes"] as const) === "yes" || undefined;
  const mainnetLook = oneOf(p, "mainnetLook", ["1", "yes"] as const) !== undefined || undefined;
  const wcCfg = oneOf(p, "wcConfigured", ["yes", "no"] as const);
  const wcBlocked = oneOf(p, "wcPersistenceBlocked", ["yes", "no"] as const);
  const wcVerify = oneOf(p, "wcVerify", ["verified", "unverified", "domainMismatch", "scam"] as const);
  const os = oneOf(p, "device", ["ios", "android"] as const);
  const promptMs = p.has("promptMs") ? Number(p.get("promptMs")) : undefined;
  const answers = p.getAll("prompt").map((a) => {
    if (!(PROMPT_ANSWERS as readonly string[]).includes(a)) throw new Error(`bad prompt=${a}: expected ${PROMPT_ANSWERS.join("|")}`);
    return a as PromptAnswer;
  });
  const biometricsAlias = p.get("biometrics") === "1" ? ("biometric" as const) : undefined;
  const phone: PhoneOptions | undefined = os && {
    os,
    lock: oneOf(p, "phoneLock", PHONE_LOCKS) ?? "biometric",
    wallet: oneOf(p, "unlock", PHONE_WALLETS) ?? biometricsAlias ?? "pin",
    answers,
    pinFailed: p.has("pinFailed") ? Math.max(0, Math.min(10, Math.trunc(Number(p.get("pinFailed"))) || 0)) : undefined,
    pinInvalidated: p.get("pinInvalidated") === "1" || undefined,
    promptMs: promptMs !== undefined && Number.isFinite(promptMs) && promptMs >= 0 ? promptMs : undefined,
  };
  return {
    scenario,
    theme,
    network,
    failures,
    holds,
    language,
    savedLanguage,
    updates,
    updateServes,
    updateCandidate,
    updateTrack,
    updatePhase,
    updateFault,
    delayMs: Number.isFinite(delay) && delay > 0 ? delay : undefined,
    openRefused,
    notPrivate,
    captureUnavailable,
    pinUnsupported: oneOf(p, "pin", ["unsupported"] as const) === "unsupported" || undefined,
    backupPending: oneOf(p, "backup", ["pending"] as const) === "pending" || undefined,
    storageInUse,
    openRestore,
    openRetry,
    addressSendsOff,
    upgradeNotice,
    restoreAvailable: available === undefined ? undefined : available === "yes",
    restored,
    mainnetLook,
    wcConfigured: wcCfg === undefined ? undefined : wcCfg === "yes",
    wcPersistenceBlocked: wcBlocked === undefined ? undefined : wcBlocked === "yes",
    wcVerify,
    phone,
    coinjoin: oneOf(p, "coinjoin", ["on", "off"] as const),
    spendUnconfirmedOff: p.get("spendUnconfirmed") === "off" || undefined,
    giftCards: p.get("giftCards") === "on" || undefined,
    offline: p.get("offline") === "1" || undefined,
  };

}
