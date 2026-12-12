import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode, type WheelEvent } from "react";
import type { CoinJoinStatus, Balances, NetworkInfo, TxRow } from "../api/generated/types";
import { device } from "../app/device";
import { launchReady, mark } from "../app/startup";
import { navigate, openActivity, openPayContact, ui, useUi } from "../app/ui";
import { useCompact } from "../app/layout";
import { errorMessage } from "../api/backend";
import { backupReminder, dismissBackupReminder, snoozeBackupReminder } from "../app/backupReminder";
import { phraseBackupRowShown, phraseNotBackedUp, putOffPhraseBackupRow, usePhraseBackupRowState, usePhraseBackups } from "../app/phraseBackup";
import { dismissJoinRow, joinRowDismissed } from "../app/homeJoinRow";
import { restoredWithBip39, showsBip39EmptyHint } from "../app/bip39Restore";
import { useStatusBarOver } from "../app/statusBar";
import { useBackend, useBalance, useDexOrders, useHeroSync, useHistory, useIncomingTransfers, usePendingPlatformFunds, usePlatformActivity, usePoolBalances, useShieldedHistory, useShieldedStatus, useShieldedSyncInfo, useSyncStatus, useWalletCatchUp, useWallets, type HistoryFilter, type ShieldedHold } from "../api/queries";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AmountText, DashButton, EyeIcon, NetworkCapsule, VisuallyHidden } from "../components/basics";
import { VectorBadge, VectorIcon, type VectorName } from "../components/icons/vector";
import { POOL_ICON } from "../components/poolIcon";
import { historyEmptyCopy, listDisplay, optionalHistorySource, sourceGap, type ListArrival, type ListSource } from "../components/emptyStates";
import { EmptyState, LoadingState, TxGroups, useRowContext } from "../components/history";
import { Sheet } from "../components/sheet";
import { useContactsOwner } from "../contacts/queries";
import { dashpayKeys, useStatusInputs } from "../dashpay/queries";
import { homeCard, type CardActionKind } from "../dashpay/status";
import { useDisplay } from "../format/display";
import { FiatLine, ratesNote, useFiat, type Fiat } from "../fiat/rates";
import { heldLine, heldWayOutText } from "../format/heldUnfinished";
import { dexOrdersByTxid } from "../dex/link";
import { decorateActivityRow, heldActivities, mergeActivity, pendingFundTxids, pendingShieldDispatches, platformRow, rowSource, shieldedRow, withShieldedLegs } from "../history/sourceRows";
import { breakdownRows, coreDetails, corePending, coreSubtitle, HERO_SETTLE_MS, HERO_SYNC, heroDigits, heroSyncLine, homeBalance, known, platformBusy, platformSubtitle, shieldedDetails, type HeroSync, type PoolReading } from "../format/homeBalance";
import { useQuietPools } from "../format/quietPools";
import { isSyncing, oneDecimal, syncPercent } from "../format/sync";
import { firstShownRows } from "../format/tx";
import { CoinJoinCard } from "./coinjoin/CoinJoinCard";
import { mixingTileSubtitle, ResumeSheetPart, ResumeTileAction, useResumeMixing } from "./coinjoin/ResumeMixing";
import { useCoinJoinStatus } from "../coinjoin/queries";
import { DashPayCard, defaultCardAction, moveToDashWallet } from "./dashpay/DashPayCard";
import { identityCardAction } from "./dashpay/MyProfile";
import { useFrequentContacts } from "./pay/contactQueries";
import { FrequentStrip } from "./pay/FrequentStrip";
import { ExportStagingBanner } from "./ExportStagingBanner";
import { ProtocolAdvisoryBanner } from "./ProtocolAdvisoryBanner";
import { RestoredBanner } from "./RestoredBanner";
import { RestoredStatePanel } from "./RestoredStatePanel";
import { UpgradeNoticeBanner } from "./UpgradeNoticeBanner";
import { DroppedNoticeBanner } from "./DroppedNoticeBanner";
import { UpgradeReplayNotice } from "./UpgradeReplayNotice";
import { HistoryGapNotice } from "./HistoryGapNotice";
import { ShieldedClosedNotice } from "./ShieldedClosedNotice";
import { usePlatformHold } from "./PlatformMoveSheet";
import { TransferSheet, useTransferPools } from "./TransferSheet";
import { PendingTransfersPart, TransferAttention, usePendingAmounts } from "./UnfinishedTransfersCard";
import { RouteFinishPart, RouteSheet, useRouteHistory } from "./RoutePending";
import { withoutRouteLegs, withRoutes } from "../transfer/routePending";
import { defaultRoute, transferFor } from "../transfer/model";
import { t, useT } from "../i18n";
import { SAVED_LINKS_KEY } from "./SavedLinks";
import { ShortcutCard } from "./HomeShortcuts";

/** dash-qt's overview shows this many recent transactions; adjacent mixing rows fold into one. */
const RECENT_COUNT = 5;
/** Read enough history that a long mixing run still leaves Home its other recent rows; a run
 * longer than this reads further pages, up to `RECENT_PAGES`. */
const RECENT_READ = 100;
const RECENT_PAGES = 5;
const RECENT_FILTER: HistoryFilter = { categories: [], text: null, sort: "newestFirst" };
const POOL_INFO = {
  core: { get title() { return t("home.poolInfo.core.title"); } },
  mixing: { get title() { return t("home.poolInfo.mixing.title"); } },
  mixed: { get title() { return t("home.poolInfo.mixed.title"); } },
  shielded: { get title() { return t("home.poolInfo.shielded.title"); } },
  platform: { get title() { return t("home.poolInfo.platform.title"); } },
} as const;


/** `amount` null: the read failed, shown as "—" with no unit; `undefined`: still being read. */
function BreakdownCell({ title, description, subtitle, detail, amount, unitName, testId, fiat, onOpen, action, icon, syncing = false }: { title: string; description: string; subtitle: string; detail: string; amount: string | null | undefined; unitName: string; testId: string; fiat: ReactNode; onOpen: () => void; action?: ReactNode; icon: VectorName; syncing?: boolean }) {
  const tr = useT();
  const detailId = useId();
  const [dismissed, setDismissed] = useState(false);
  const cell = (
    <div
      className="breakdown-cell"
      data-testid={testId}
      role="button"
      aria-label={title}
      aria-description={description}
      aria-describedby={detail ? detailId : undefined}
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
        if (e.key === "Escape") setDismissed(true);
      }}
      data-dismissed={dismissed || undefined}
      data-syncing={syncing || undefined}
      onFocus={() => setDismissed(false)}
      onPointerEnter={() => setDismissed(false)}
    >
      <VectorIcon name={icon} size={22} className="compact-only breakdown-icon" />
      <span className="breakdown-title">
        {title}
        {syncing && <VectorIcon name="sync" size={13} className="compact-only breakdown-sync" />}
      </span>
      {amount === null || amount === undefined ? (
        <span className="breakdown-amount">
          <span aria-hidden="true">{amount === null ? "—" : "…"}</span>
          <VisuallyHidden>{amount === null ? tr("home.hero.notAvailable") : tr("home.hero.loading")}</VisuallyHidden>
        </span>
      ) : (
        <span className="breakdown-amounts">
          <AmountText className="breakdown-amount" text={amount} unitName={unitName} />
          {fiat}
        </span>
      )}
      <span className="breakdown-subtitle">{subtitle}</span>
      {detail && <span className="breakdown-tooltip" role="tooltip" id={detailId}>{detail}</span>}
    </div>
  );
  // The tile opens its info sheet: its own action sits beside it, not inside it.
  if (!action) return cell;
  return (
    <div className="breakdown-slot">
      {cell}
      <div className="breakdown-action" data-testid={`${testId}-action`}>
        {action}
      </div>
    </div>
  );
}

/** The coins a dropped payment holds back, and a link to how to get them back. Shown whenever any
 * coin is held, in discreet mode too (with the amount masked). */
function HeldLine({ text, walletId, awaiting }: { text: string; walletId: string; awaiting: boolean }) {
  const tr = useT();
  const wallets = useWallets();
  const [open, setOpen] = useState(false);
  const textId = useId();
  // The variant depends on how many wallets are open: none is chosen before the list is read.
  const wayOut = wallets.isPending ? null : heldWayOutText(walletId, wallets.data ?? [], awaiting);
  return (
    <>
      <p className="hero-held" data-testid="hero-held">
        <span className="hero-held-text" id={textId} data-testid="hero-held-text">
          {text}
        </span>
        <DashButton variant="tintedWhite" size="small" aria-describedby={textId} data-testid="hero-held-way-out" onClick={() => setOpen(true)}>
          {tr("home.core.heldWhatCanIDo")}
        </DashButton>
      </p>
      {open && (
        <Sheet title={tr("home.core.heldWhatCanIDo")} width="small" testId="held-way-out" onClose={() => setOpen(false)}>
          {wayOut && (
            <p className="sheet-text" data-testid="held-way-out-text">
              {wayOut}
            </p>
          )}
        </Sheet>
      )}
    </>
  );
}

/** The phone's one word on syncing (the compact layout shows it in place of the hero's caption, which
 * stays the live region for assistive tech, and of the History header's percent): while this
 * wallet syncs, how far it is, with a bar; else the caption's line. A tap opens the sync sheet. */
function HeroSyncPill({ line, running, percent }: { line: string; running: boolean; percent: number | null }) {
  const tr = useT();
  if (!line) return null;
  const progress = running && percent !== null;
  return (
    <button type="button" className="compact-only hero-sync" data-testid="hero-sync" data-running={running || undefined} onClick={() => ui.set({ dialog: "sync" })}>
      <span className="hero-sync-text">{progress ? tr("home.history.syncing", { percent: oneDecimal(percent) }) : line}</span>
      {progress && (
        <span className="hero-sync-track" aria-hidden="true">
          <span className="hero-sync-fill" style={{ inlineSize: `${Math.max(2, Math.min(100, percent))}%` }} />
        </span>
      )}
    </button>
  );
}

// When each wallet's total first waited for a balance, this run: it waits once, `HERO_SETTLE_MS` at most.
const settleStarts = new Map<string, number>();

/** Home's total waits (a skeleton, no number) while `waiting`, for at most `HERO_SETTLE_MS` per wallet
 * and run: never a number that jumps up as the last balance arrives, nor a skeleton that stays. */
function useSettling(walletId: string, waiting: boolean): boolean {
  const now = Date.now();
  if (waiting && !settleStarts.has(walletId)) settleStarts.set(walletId, now);
  const start = settleStarts.get(walletId);
  const ends = waiting && start !== undefined ? start + HERO_SETTLE_MS : null;
  const [, wake] = useState(0);
  useEffect(() => {
    if (ends === null || ends <= Date.now()) return;
    const timer = setTimeout(() => wake((n) => n + 1), ends - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [ends]);
  return ends !== null && now < ends;
}

function BalanceHero({ walletId, balances, shielded, shieldedPendingCredits, shieldedHold, shieldedSyncing, shieldedStale, platform, platformHold, coinjoin, network, hero, percent }: { walletId: string; balances: Balances | null; shielded: PoolReading; shieldedPendingCredits: string; shieldedHold: ShieldedHold | null; shieldedSyncing: boolean; shieldedStale: boolean; platform: PoolReading; platformHold: ReturnType<typeof usePlatformHold>; coinjoin: CoinJoinStatus | undefined; network: NetworkInfo; hero: HeroSync; percent: number | null }) {
  const tr = useT();
  const discreet = useUi((s) => s.discreet);
  const shown = useDisplay(network);
  const fmt = (duffs: number) => (discreet ? shown.masked() : shown.brief(duffs));
  // dash-qt's `.withUnit` tooltip on amounts (UX-SPEC §5.1); none while masked.
  const full = (duffs: number) => (discreet ? undefined : shown.withUnit(duffs));
  const unit = shown.name;
  // What is on its way to Shielded or Platform: its row's caption, a quiet row shows for it, and the total
  // keeps it while it has left the Dash wallet and not reached its balance.
  const { amounts: pendingTo, present: transferTo, inFlight } = usePendingAmounts(walletId);
  // The four routes the engine reports apart (Platform and Shielded to anywhere): out of their source, not yet in
  // their destination. Home's total keeps them and the destination says pending.
  const incoming = useIncomingTransfers(walletId).data ?? [];
  const arriving = { core: 0, shielded: 0, platform: 0 };
  for (const t of incoming) arriving[t.to] += t.duffs;
  const home = balances && homeBalance(balances, shielded, platform, coinjoin, hero, inFlight + arriving.core + arriving.shielded + arriving.platform, shown.phone);
  const held = balances ? heldLine(balances, fmt) : "";
  // A tap on the balance hides it and shows it again, as the eye does; a phone says so under it. A
  // shortened balance's every decimal is in its pool's sheet: a balance row's, or a long press on
  // the balance where Dash is the only one.
  // A Shielded account that cannot be read until something else happens (a full unlock, a watch-only
  // wallet), or no network, is not waited for.
  const account = useShieldedStatus(walletId).data?.account;
  const shieldedWaits = shielded === "loading" && account !== "locked" && account !== "mixingOnly" && account !== "watchOnly";
  const settling = useSettling(walletId, !!home && !hero.offline && (shieldedWaits || platform === "loading"));
  const digits = home ? heroDigits(fmt(home.total)) : null;
  const toggleLabel = discreet ? tr("home.hero.show") : tr("home.hero.hide");
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; fired: boolean } | null>(null);
  const endPress = () => {
    if (press.current) clearTimeout(press.current.timer);
  };
  const quiet = useQuietPools(walletId);
  // A balance at zero shows only while something is on its way to or from it (main's busy rule); a pool
  // the wallet never used stays quiet on top of that unless a transfer is on its way to it.
  const busy = balances
    ? {
        core: coreDetails(balances, fmt) !== "" || arriving.core > 0,
        shielded: shieldedDetails(shieldedHold, fmt, shieldedPendingCredits) !== "" || transferTo.shielded || arriving.shielded > 0,
        platform: platformBusy(platformHold.activity.data, platformHold.activity.isError ? "failed" : platformHold.block) || transferTo.platform || arriving.platform > 0,
      }
    : {};
  const rows = home
    ? breakdownRows(home.pools, busy, discreet).filter(
        (row) => !(row.pool === "platform" && quiet.platform && !transferTo.platform && !arriving.platform) && !(row.pool === "shielded" && quiet.shielded && !transferTo.shielded && !arriving.shielded),
      )
    : [];
  // Dash alone: one balance, no breakdown; what is pending sits under it and opens its sheet.
  const single = shown.phone && (rows.length === 0 || (rows.length === 1 && rows[0].pool === "core"));
  const singlePending = single && balances && !discreet ? coreSubtitle(balances, fmt, "", arriving.core) : "";
  const fiat = useFiat();
  const [infoPool, setInfoPool] = useState<"core" | "mixing" | "mixed" | "shielded" | "platform" | null>(null);
  const info = infoPool ? POOL_INFO[infoPool] : null;
  const resume = useResumeMixing(walletId, network, !!balances?.catchingUp || (hero.running && !hero.atTip));
  const syncLine = heroSyncLine(balances, hero);
  return (
    <section className="hero" data-testid="hero" aria-label={tr("home.hero.label")} data-no-strip={(!!home && rows.length === 0) || undefined}>
      {/* A phone's band lays the capsule and the caption out in its own first row (compact-design.css);
          the label is the desktop's. */}
      <div className="hero-heading">
        <span className="hero-label">{tr("home.hero.label")}</span>
        {network.kind === "mainnet" ? <span className="network-capsule-slot" /> : <NetworkCapsule network={network} testId="hero-capsule" />}
        <span className="hero-caption" role="status" data-testid="hero-sync-line">
          {syncLine}
        </span>
      </div>
      <HeroSyncPill line={syncLine} running={hero.running && syncLine === HERO_SYNC.syncing} percent={percent} />
      {home && digits ? (
        <button
          type="button"
          className={settling ? "hero-amount hero-settling" : "hero-amount"}
          data-testid="hero-amount"
          data-settling={settling ? "" : undefined}
          title={toggleLabel}
          onPointerDown={(e) => {
            if (!shown.shortens || e.pointerType === "mouse") return;
            const state = { fired: false, timer: setTimeout(() => {
              state.fired = true;
              device.haptic("light");
              setInfoPool("core");
            }, 500) };
            press.current = state;
          }}
          onPointerUp={endPress}
          onPointerLeave={endPress}
          onPointerCancel={endPress}
          onContextMenu={(e) => shown.shortens && e.preventDefault()}
          onClick={() => {
            if (press.current?.fired) {
              press.current = null;
              return;
            }
            device.haptic("selection");
            ui.set({ discreet: !discreet });
          }}
        >
          {settling ? <span className="hero-skeleton" role="img" aria-label={tr("common.loading")} /> : <AmountText text={digits.major} minor={digits.minor} unitName={unit} title={full(home.total)} />}
          <EyeIcon hidden={discreet} />
        </button>
      ) : (
        <div className="hero-amount hero-unknown" data-testid="hero-amount" title={tr("home.hero.unavailableTitle")}>
          <span className="amount-number">—</span>
          <span className="hero-unknown-caption">{tr("home.hero.unavailable")}</span>
        </div>
      )}
      {home && <HeroFiat fiat={fiat} duffs={home.total} hidden={discreet} settling={settling} />}
      {singlePending && (
        <button type="button" className="hero-pending" data-testid="hero-pending" onClick={() => setInfoPool("core")}>
          {singlePending}
        </button>
      )}
      {home && balances && !single && rows.length > 0 && (
        <div className="hero-breakdown" data-testid="hero-breakdown" data-action-row={(!!coinjoin && (home.pools.mixing !== "absent" || coinjoin.state !== "idle" || !!coinjoin.stopReason)) || undefined}>
          {rows.map((row, i) => {
            const reading = home.pools[row.pool];
            const maskedCoinJoin = discreet && (row.pool === "mixing" || row.pool === "mixed");
            let subtitle = "";
            let detail = "";
            if (!discreet && row.pool === "core") {
              subtitle = corePending(balances, fmt, arriving.core);
              detail = coreDetails(balances, fmt);
            }
            if (row.pool === "mixing" && coinjoin) subtitle = mixingTileSubtitle(resume);
            if (row.pool === "shielded" && known(reading)) subtitle = shieldedSyncing ? tr("home.shielded.syncing") : shieldedStale ? tr("home.shielded.stale") : subtitle;
            if (!discreet && row.pool === "shielded") detail = shieldedDetails(shieldedHold, (duffs) => `${fmt(duffs)} ${unit}`, shieldedPendingCredits);
            if (!discreet && row.pool === "platform" && known(reading)) {
              const status = platformHold.activity.isError ? "failed" : platformHold.block;
              subtitle = platformSubtitle(platformHold.activity.data, status);
            }
            const pendingAmount = (row.pool === "shielded" || row.pool === "platform") && !discreet ? pendingTo[row.pool] + arriving[row.pool] : 0;
            const transferPending = pendingAmount > 0;
            if (transferPending) subtitle = tr("home.core.pending", { amount: fmt(pendingAmount) });
            return (
              <Fragment key={row.pool}>
                {i > 0 && <span className="breakdown-divider" aria-hidden="true" />}
                <BreakdownCell
                  title={row.title}
                  description={row.subtitle}
                  subtitle={subtitle}
                  detail={detail}
                  amount={maskedCoinJoin ? shown.masked() : known(reading) ? fmt(reading) : reading === "failed" ? null : undefined}
                  unitName={unit}
                  testId={`breakdown-${row.pool}`}
                  icon={POOL_ICON[row.pool]}
                  syncing={row.pool === "shielded" && known(reading) && shieldedSyncing && !transferPending}
                  fiat={known(reading) && <FiatLine fiat={fiat} duffs={reading} hidden={discreet} className="breakdown-fiat" testId={`breakdown-${row.pool}-fiat`} />}
                  onOpen={() => setInfoPool(row.pool)}
                  action={row.pool === "mixing" && resume.resume ? <ResumeTileAction r={resume} onRefused={() => setInfoPool("mixing")} /> : undefined}
                />
              </Fragment>
            );
          })}
        </div>
      )}
      {held && balances && <HeldLine text={held} walletId={walletId} awaiting={balances.heldAwaiting} />}
      {infoPool && info && (
        <Sheet title={info.title} width="small" testId="balance-info-sheet" onClose={() => setInfoPool(null)}>
          {home && (
            <p className="field-hint" data-testid="balance-info-exact">
              {tr("home.poolInfo.exact", { amount: discreet ? shown.masked() : known(home.pools[infoPool]) ? shown.withUnit(home.pools[infoPool] as number) : "—" })}
            </p>
          )}
          {infoPool === "mixing" && home && home.pools.mixing !== "absent" && <ResumeSheetPart r={resume} />}
          {infoPool === "core" && <RouteFinishPart walletId={walletId} network={network} onFinishing={() => setInfoPool(null)} />}
          {(infoPool === "shielded" || infoPool === "platform") && <PendingTransfersPart walletId={walletId} network={network} pool={infoPool} onFinishing={() => setInfoPool(null)} />}
          {detailForPool(infoPool, balances, shieldedHold, shieldedPendingCredits, platformHold, fmt, unit) && (
            <p className="field-hint" data-testid="balance-info-status">
              {detailForPool(infoPool, balances, shieldedHold, shieldedPendingCredits, platformHold, fmt, unit)}
            </p>
          )}
        </Sheet>
      )}
    </section>
  );
}

function detailForPool(pool: "core" | "mixing" | "mixed" | "shielded" | "platform", balances: Balances | null, shieldedHold: ShieldedHold | null, shieldedPendingCredits: string, platformHold: ReturnType<typeof usePlatformHold>, fmt: (duffs: number) => string, unit: string): string {
  if (pool === "mixed" || pool === "mixing") return "";
  if (pool === "core") return balances ? coreDetails(balances, fmt) : "";
  if (pool === "shielded") return shieldedDetails(shieldedHold, (duffs) => `${fmt(duffs)} ${unit}`, shieldedPendingCredits);
  return platformSubtitle(platformHold.activity.data, platformHold.block);
}

/** The hero's fiat line and what is said about prices (MP-01): nothing on a local test network or
 * with prices off, so the band keeps its height there. Discreet mode hides the number, not the note. */
function HeroFiat({ fiat, duffs, hidden, settling }: { fiat: Fiat; duffs: number; hidden: boolean; settling: boolean }) {
  const note = ratesNote(fiat.view);
  const text = hidden ? null : fiat.text(duffs);
  if (text === null && note === null) return null;
  return (
    <p className="hero-fiat" data-testid="hero-fiat-row">
      {text !== null && (settling ? <span className="hero-skeleton hero-skeleton-fiat" /> : <FiatLine fiat={fiat} duffs={duffs} testId="hero-fiat" />)}
      {note && (
        <span className={`hero-fiat-note is-${note.tone}`} data-testid="hero-rates-note" title={note.title}>
          {note.text}
        </span>
      )}
    </p>
  );
}

/** DP1-08: the DashPay status card (D13), none in the steady state (D2). */
function HomeDashPayCard({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const b = useBackend();
  const { inputs, retry } = useStatusInputs(walletId, network);
  const card = homeCard(inputs);
  // DP1-10 D8: "Buy credits" (and the voting card's Top up) opens My Profile with the top-up sheet.
  const onAction = (kind: CardActionKind) => {
    if (identityCardAction(b, walletId, inputs.main, kind, card)) return;
    return defaultCardAction(kind, retry, () => moveToDashWallet(b, walletId));
  };
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  if (!card) return null;
  // A phone offers joining as one row it can put away; the card stays a window's.
  const join = card.state === "join";
  return (
    <>
      <DashPayCard card={card} onAction={onAction} className={join ? "regular-only" : undefined} />
      {join && dismissedFor !== walletId && !joinRowDismissed(walletId) && (
        <HomeJoinRow
          title={card.title}
          onOpen={() => onAction("join")}
          onDismiss={() => {
            dismissJoinRow(walletId);
            setDismissedFor(walletId);
            document.querySelector<HTMLElement>('[data-testid="history-see-all"]')?.focus();
          }}
        />
      )}
    </>
  );
}

function HomeJoinRow({ title, onOpen, onDismiss }: { title: string; onOpen: () => void; onDismiss: () => void }) {
  const tr = useT();
  return (
    <div className="compact-only home-join-row card-l1" data-testid="home-join-row">
      <button type="button" className="home-join-open" data-testid="home-join-open" onClick={onOpen}>
        <VectorBadge name="person" look="tint" tone="accent" size={32} />
        <span className="home-join-title">{title}</span>
        <VectorIcon name="chevronRight" size={18} className="home-join-chevron" />
      </button>
      <button type="button" className="home-join-dismiss" data-testid="home-join-dismiss" aria-label={tr("components.toast.dismiss")} onClick={onDismiss}>
        <VectorIcon name="close" size={16} />
      </button>
    </div>
  );
}

/** A wallet whose phrase was never backed up (made with "Later"): one quiet row that opens the
 * phrase and its check. Put away, it comes back in a day while the wallet holds funds; on an empty
 * wallet it stays away until the wallet holds funds. Security keeps the entry until the phrase is checked. */
function PhraseBackupRow({ walletId }: { walletId: string }) {
  const tr = useT();
  const b = useBackend();
  const compact = useCompact();
  const facts = usePhraseBackups();
  const wallets = useWallets();
  const balance = useBalance(walletId);
  const row = usePhraseBackupRowState(walletId);
  const funded = (balance.data?.total ?? 0) > 0;
  const now = b.now().getTime();
  const wallet = wallets.data?.find((w) => w.walletId === walletId);
  if (!phraseNotBackedUp(facts, wallet) || !phraseBackupRowShown(row, funded, now)) return null;
  const open = () => ui.set({ dialog: "recoveryPhrase", recoveryWallet: walletId, recoveryBackup: true });
  const dismiss = (
    <button type="button" className="home-join-dismiss" data-testid="home-phrase-backup-dismiss" aria-label={tr("components.toast.dismiss")} onClick={() => putOffPhraseBackupRow(walletId, funded, now)}>
      <VectorIcon name="close" size={16} />
    </button>
  );
  // A tablet (the regular layout) shows Home's attention line; a phone the join row's quiet look.
  if (!compact)
    return (
      <section className="platform-card card-l1 transfer-attention phrase-backup" data-testid="home-phrase-backup">
        <p className="platform-card-text transfer-attention-line">
          <span className="transfer-attention-text">{tr("home.phraseBackup.title")}</span>
          <DashButton variant="tintedBlue" size="small" data-testid="home-phrase-backup-action" onClick={open}>
            {tr("home.backupReminder.backup")}
          </DashButton>
          {dismiss}
        </p>
      </section>
    );
  return (
    <div className="home-join-row card-l1 phrase-backup" data-testid="home-phrase-backup">
      <button type="button" className="home-join-open" data-testid="home-phrase-backup-action" onClick={open}>
        <VectorBadge name="backup" look="tint" tone="accent" size={32} />
        <span className="home-join-title">{tr("home.phraseBackup.title")}</span>
        <VectorIcon name="chevronRight" size={18} className="home-join-chevron" />
      </button>
      {dismiss}
    </div>
  );
}

function BackupReminder({ walletId }: { walletId: string }) {
  const tr = useT();
  const b = useBackend();
  const balance = useBalance(walletId);
  const wallets = useWallets();
  const [revision, setRevision] = useState(0);
  const now = Math.floor(b.now().getTime() / 1000);
  const funded = (balance.data?.total ?? 0) > 0;
  useEffect(() => {
    if (funded) backupReminder(walletId, now, true);
  }, [funded, now, walletId]);
  void revision;
  const wallet = wallets.data?.find((item) => item.walletId === walletId);
  // A phrase never backed up has its own row (PhraseBackupRow); this one is the backup file's.
  const phraseDue = phraseNotBackedUp(usePhraseBackups(), wallet);
  const due = !phraseDue && !wallet?.watchOnly && wallet?.hasMnemonic !== false && backupReminder(walletId, now, funded);
  if (!due) return null;
  return (
    <section className="home-backup-reminder card-l1" data-testid="home-backup-reminder">
      <h2 className="home-backup-reminder-title">{tr("home.backupReminder.title")}</h2>
      <p className="home-backup-reminder-text">{tr("home.backupReminder.text")}</p>
      <div className="card-actions">
        <DashButton variant="filledBlue" data-testid="home-backup-reminder-open" onClick={() => navigate("settings", { settingsTab: "backups" })}>{tr("home.backupReminder.backup")}</DashButton>
        <DashButton variant="tintedGray" data-testid="home-backup-reminder-later" onClick={() => { snoozeBackupReminder(walletId, now); setRevision((n) => n + 1); }}>{tr("home.backupReminder.later")}</DashButton>
        <DashButton variant="tintedGray" data-testid="home-backup-reminder-dismiss" onClick={() => { dismissBackupReminder(walletId, now); setRevision((n) => n + 1); }}>{tr("home.backupReminder.dismiss")}</DashButton>
      </div>
    </section>
  );
}

function HomeInvitationCard() {
  const tr = useT();
  const b = useBackend();
  const client = useQueryClient();
  const links = useQuery({ queryKey: SAVED_LINKS_KEY, queryFn: () => b.stashedLinks(), staleTime: 0 });
  const invitation = links.data?.filter((link) => link.kind === "invitation").toSorted((a, z) => z.stashedAt - a.stashedAt)[0];
  const [dismissBusy, setDismissBusy] = useState(false);
  const [dismissProblem, setDismissProblem] = useState<string | null>(null);
  if (!invitation) return null;
  const state = "saved";
  const inviter: string | null = null;
  const dismiss = async () => {
    if (dismissBusy) return;
    setDismissBusy(true);
    setDismissProblem(null);
    try {
      await b.dismissStashedLink(invitation.id);
      void client.invalidateQueries({ queryKey: SAVED_LINKS_KEY });
      void client.invalidateQueries({ queryKey: dashpayKeys.invitation(invitation.id) });
    } catch (e) {
      setDismissProblem(errorMessage(e));
    } finally {
      setDismissBusy(false);
    }
  };
  return (
    <section className="home-invitation-card card-l1" data-testid="home-invitation-card" data-state={state}>
      <h2 className="home-invitation-title">{tr("home.invitation.title")}</h2>
      {inviter && <p className="home-invitation-inviter">{tr("home.invitation.inviter", { name: inviter })}</p>}
      <p className="home-invitation-text">
        {tr("home.invitation.ready")}
      </p>
      {dismissProblem && <p className="form-problem" role="alert" data-testid="home-invitation-error">{dismissProblem}</p>}
      <div className="card-actions">
        <DashButton variant="filledBlue" data-testid="home-invitation-claim" onClick={() => ui.set({ route: "joinDashPay", invitation: { linkId: invitation.id, entry: "welcome" } })}>{tr("home.invitation.claim")}</DashButton>
        <DashButton variant="tintedGray" data-testid="home-invitation-dismiss" disabled={dismissBusy} onClick={() => void dismiss()}>{tr("home.invitation.dismiss")}</DashButton>
      </div>
    </section>
  );
}

/** DP3-07 D7: the main identity's frequent contacts (DP3-06's strip); a pick opens Pay with
 * that contact selected, as the contact pane's Pay does. Nothing without an owner. */
function HomeFrequent({ walletId }: { walletId: string }) {
  const { owner } = useContactsOwner(walletId);
  return owner.kind === "identity" && <HomeFrequentOf key={owner.identity} walletId={walletId} identity={owner.identity} />;
}

/** A phone's Home shows the strip from this many contacts: fewer is a card with a lone avatar. */
const PHONE_FREQUENT_MIN = 3;

function HomeFrequentOf({ walletId, identity }: { walletId: string; identity: string }) {
  const frequent = useFrequentContacts(walletId, identity);
  const compact = useCompact();
  const contacts = frequent.data ?? [];
  return (
    <FrequentStrip
      contacts={compact && contacts.length < PHONE_FREQUENT_MIN ? [] : contacts}
      testId="home-frequent"
      className="home-frequent card-l1"
      onPick={(p) => openPayContact({ walletId, identity, contact: p.contact })}
    />
  );
}

/** Recent history with nothing in it yet. Only a caught-up wallet offers Receive. */
function HistoryEmpty({ arrival, recheck, bip39Hint = false }: { arrival: ListArrival; recheck: () => void; bip39Hint?: boolean }) {
  const tr = useT();
  const copy = historyEmptyCopy({ arrival, home: true });
  return (
    <EmptyState
      testId={arrival === "settled" ? "history-empty" : "history-syncing"}
      art={copy.art}
      title={copy.title}
      message={copy.message}
      note={bip39Hint ? { text: tr("home.history.bip39Restored"), testId: "history-empty-bip39" } : undefined}
      action={
        copy.action && (
          <DashButton variant="filledBlue" data-testid={copy.action.testId} onClick={() => (arrival === "settled" ? navigate("receive") : recheck())}>
            {copy.action.label}
          </DashButton>
        )
      }
    />
  );
}

const WHEEL_LINE_PX = 16;

/** Pixel deltas to forward from the notices bar to the scrolling history, or `null` for pinch zoom. */
export function wheelDeltaPixels(
  e: { ctrlKey?: boolean; deltaMode: number; deltaX: number; deltaY: number },
  page: { clientHeight: number; clientWidth: number },
): { top: number; left: number } | null {
  if (e.ctrlKey) return null;
  if (e.deltaMode === 1) return { top: e.deltaY * WHEEL_LINE_PX, left: e.deltaX * WHEEL_LINE_PX };
  if (e.deltaMode === 2) return { top: e.deltaY * page.clientHeight, left: e.deltaX * page.clientWidth };
  return { top: e.deltaY, left: e.deltaX };
}

export function Overview({ walletId, network, onOpen }: { walletId: string; network: NetworkInfo; onOpen: (row: TxRow) => void }) {
  const tr = useT();
  // The blue band runs under a phone's status bar: its icons go light while Home shows.
  useStatusBarOver("light");
  const balance = useBalance(walletId);
  const pools = usePoolBalances(walletId);
  const coinjoin = useCoinJoinStatus(walletId).data;
  const sync = useSyncStatus();
  const { arrival, recheck } = useWalletCatchUp(walletId);
  const hero = useHeroSync(walletId);
  const recent = useHistory(walletId, RECENT_FILTER, RECENT_READ);
  const platform = usePlatformActivity(walletId);
  const shielded = useShieldedHistory(walletId);
  const shieldedStatus = useShieldedStatus(walletId);
  // A pass is running on a ready account, such as the refresh after a confirmed move: the balance may still change.
  const shieldedSync = useShieldedSyncInfo(walletId).data;
  const shieldedSyncing = !!shieldedSync?.active && shieldedSync.established && shieldedSync.syncing;
  const shieldedStale = !!shieldedSync?.active && shieldedSync.established && !shieldedSync.syncing && shieldedSync.lastPassFailed;
  const dexOrdersQuery = useDexOrders(walletId, network.kind === "mainnet");
  const dexOrders = useMemo(() => dexOrdersByTxid(dexOrdersQuery.data), [dexOrdersQuery.data]);
  const pendingShields = useMemo(
    () => pendingShieldDispatches(shieldedStatus.data, shieldedStatus.isError),
    [shieldedStatus.data, shieldedStatus.isError],
  );
  // A two-step payment still on its way is one pending row; its step 1 move is part of it.
  const routes = useRouteHistory(walletId);
  const extra = useMemo(() => {
    const held = heldActivities(shieldedStatus.isError ? undefined : shieldedStatus.data);
    const own = [...(platform.data ?? []).map((a, _, all) => platformRow(a, all)), ...(shielded.data ?? []).map((a) => shieldedRow(a, held))];
    return withRoutes(own, routes.list);
  }, [platform.data, shielded.data, shieldedStatus.data, shieldedStatus.isError, routes.key]);
  const discreet = useUi((s) => s.discreet);
  const ctx = useRowContext(network);
  const pages = recent.data?.pages;
  const coreRows = useMemo(() => withShieldedLegs(pages?.flatMap((p) => p.rows) ?? [], shielded.data, shieldedStatus.data?.pendingShields), [pages, shielded.data, shieldedStatus.data]);
  const more = !!recent.hasNextPage;
  const merged = useMemo(() => mergeActivity(withoutRouteLegs(coreRows, routes.list), more, extra), [coreRows, more, extra, routes.key]);
  const rows = useMemo(() => firstShownRows(merged, RECENT_COUNT, ctx.now), [merged, ctx.now]);
  const { isFetchingNextPage, isFetchNextPageError, fetchNextPage } = recent;
  const short = more && rows.length === merged.length && (pages?.length ?? 0) < RECENT_PAGES;
  useEffect(() => {
    if (short && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [short, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
  const fundsRead = usePendingPlatformFunds(walletId);
  const pendingFunds = useMemo(() => pendingFundTxids(fundsRead.data, fundsRead.isError), [fundsRead.data, fundsRead.isError]);
  const decorate = (row: TxRow) => routes.decorate(row) ?? decorateActivityRow(row, pendingShields, dexOrders, pendingFunds);
  const openRow = (row: TxRow) => routes.open(row) || onOpen(row);
  const platformCount = extra.filter((r) => rowSource(r) === "platform").length;
  const shieldedCount = extra.filter((r) => rowSource(r) === "shielded").length;
  type Retryable = { error: unknown; refetch: () => unknown };
  const optional = [
    { query: platform as Retryable, source: optionalHistorySource(platform, platformCount) },
    { query: shielded as Retryable, source: optionalHistorySource(shielded, shieldedCount) },
  ].filter((x): x is { query: Retryable; source: ListSource } => x.source !== null);
  const historyList = listDisplay({
    rowCount: coreRows.length,
    pending: recent.isPending,
    failed: recent.isError,
    hasSnapshot: recent.data !== undefined,
    refreshing: recent.isFetching,
    arrival,
    extras: optional.map((x) => x.source),
  });
  const coreSource: ListSource = { pending: recent.isPending, failed: recent.isError, hasSnapshot: recent.data !== undefined, rowCount: coreRows.length };
  const gaps: Retryable[] = [...(sourceGap(coreSource) ? [recent] : []), ...optional.filter((x) => sourceGap(x.source)).map((x) => x.query)];
  const retryGaps = () => {
    for (const q of gaps) void q.refetch();
  };
  const bip39Hint =
    historyList.kind === "empty" &&
    showsBip39EmptyHint(restoredWithBip39(walletId), {
      history: historyList,
      core: balance.data,
      pools: [pools.shielded, pools.platform],
      extras: optional.map((x) => x.source),
    });
  const syncing = !!sync.data && isSyncing(sync.data);
  const percent = sync.data ? syncPercent(sync.data) : null;
  const b = useBackend();
  const transfer = transferFor(b, walletId);
  const platformHold = usePlatformHold(walletId, transfer.flows.move);
  const transferPools = useTransferPools(walletId, network, platformHold);

  const scroller = useRef<HTMLDivElement>(null);
  // The page does not scroll, so a wheel over notices that cannot scroll further scrolls the history.
  const wheelPastNotices = (e: WheelEvent<HTMLDivElement>) => {
    const target = scroller.current;
    if (!target) return;
    const delta = wheelDeltaPixels(e, target);
    if (!delta) return;
    const tray = e.currentTarget;
    const room = delta.top > 0 ? tray.scrollHeight - tray.clientHeight - tray.scrollTop : tray.scrollTop;
    if (room < 1) target.scrollBy(delta);
  };

  useEffect(launchReady, []);
  // Cold start (U5): the first frame that shows the balance and history (`mark` is idempotent).
  useEffect(() => {
    if (!balance.isPending && !recent.isPending) mark("first-paint");
  }, [balance.isPending, recent.isPending]);

  return (
    <main className="page page-overview" data-testid="page-home">
      <h1 className="sr-only">{tr("home.title")}</h1>
      <div className="home-scroll" data-testid="home-scroll" ref={scroller}>
        <div className="hero-band" data-testid="hero-band">
          <BalanceHero
            walletId={walletId}
            balances={balance.data ?? null}
            shielded={pools.shieldedDisplay ?? pools.shielded}
            shieldedPendingCredits={pools.shieldedPendingCredits}
            shieldedHold={pools.shieldedHold}
            shieldedSyncing={shieldedSyncing || pools.shieldedEstimating}
            shieldedStale={shieldedStale}
            platform={pools.platform}
            platformHold={platformHold}
            coinjoin={coinjoin}
            network={network}
            hero={hero}
            percent={syncing ? percent : null}
          />
          <ShortcutCard
            walletId={walletId}
            network={network}
            shieldedActive={transferPools.shielded?.active === true}
            actions={{ transfer: () => transfer.start(defaultRoute(transferPools)), shielded: () => transfer.start("coreToShielded") }}
          />
        </div>
        <div className="page-column">
          <HomeDashPayCard walletId={walletId} network={network} />
          <TransferSheet walletId={walletId} network={network} />
          {/* Who the wallet pays most is payment history: discreet mode hides it too (D8). */}
          {!discreet && <HomeFrequent walletId={walletId} />}
          <div className="history-header" data-testid="history-header">
            <h2 className="history-title">{tr("home.history.title")}</h2>
            <span className="history-actions">
              {syncing && !hero.offline && percent !== null && <span className="history-syncing">{tr("home.history.syncing", { percent: oneDecimal(percent) })}</span>}
              <DashButton variant="tintedBlue" size="small" className="regular-only" onClick={() => openActivity()}>
                {tr("home.history.filter")}
              </DashButton>
              <button type="button" className="compact-only history-see-all" data-testid="history-see-all" aria-label={tr("home.history.seeAll")} onClick={() => openActivity()}>
                {tr("home.history.seeAllShort")}
              </button>
            </span>
          </div>
          {discreet ? (
            <EmptyState testId="history-hidden" title={tr("home.history.hidden")} />
          ) : (
            <>
              {gaps.length > 0 && (
                <EmptyState
                  testId="history-error"
                  title={tr("home.history.failed")}
                  message={errorMessage(gaps[0].error)}
                  action={
                    <DashButton variant="tintedBlue" data-testid="history-retry" onClick={retryGaps}>
                      {tr("home.history.tryAgain")}
                    </DashButton>
                  }
                />
              )}
              {historyList.kind === "failed" ? null : historyList.kind === "arriving" && historyList.why === "pending" ? (
                <LoadingState testId="history-loading" text={tr("home.history.loading")} />
              ) : historyList.kind === "arriving" && historyList.why !== "pending" ? (
                <HistoryEmpty arrival={historyList.why} recheck={recheck} />
              ) : historyList.kind === "empty" ? (
                <HistoryEmpty arrival="settled" recheck={recheck} bip39Hint={bip39Hint} />
              ) : (
                <>
                  <TxGroups rows={rows} ctx={ctx} onOpen={openRow} testIdPrefix="overview" decorate={decorate} />
                  <div className="see-all" data-testid="see-all">
                    <DashButton variant="tintedBlue" size="medium" onClick={() => openActivity()}>
                      {tr("home.history.seeAll")}
                    </DashButton>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
      <div className="home-notices" data-testid="home-notices" onWheel={wheelPastNotices}>
        <RestoredBanner />
        <RestoredStatePanel />
        <UpgradeNoticeBanner />
        <HistoryGapNotice />
        <ShieldedClosedNotice walletId={walletId} />
        <UpgradeReplayNotice walletId={walletId} />
        <ProtocolAdvisoryBanner network={network} />
        <HomeInvitationCard />
        <DroppedNoticeBanner walletId={walletId} network={network} />
        <PhraseBackupRow walletId={walletId} />
        <TransferAttention walletId={walletId} network={network} />
        <RouteSheet walletId={walletId} network={network} />
        <ExportStagingBanner />
        <BackupReminder walletId={walletId} />
        <CoinJoinCard walletId={walletId} network={network} />
      </div>
    </main>
  );
}
