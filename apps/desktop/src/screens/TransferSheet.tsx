// Transfer (transfer/model.ts): one sheet for the moves between the wallet's own balances. The form
// picks From and To, takes the amount (Max fills it from the route's own quotes) and shows the fee
// line; Continue goes to the route's own confirmation, and from there each route's steps are its own
// sheet's (ShieldedSheet.tsx, PlatformFundSheet.tsx, PlatformMoveSheet.tsx), unchanged.

import { useEffect, useId, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import type { NetworkInfo, ShieldedStatus } from "../api/generated/types";
import { CREDITS_PER_DUFF, creditsToDuffs } from "../api/pending";
import { assetLockBalance, shieldedDuffs, useBackend, useBalance, useConfirmedPlainSpendable, usePlainSpendable, usePendingPlatformFunds, usePlatformActivity, usePlatformAddresses, usePlatformMoveQuote, usePoolBalances, useShieldedStatus, useSyncStatus, useUtxos } from "../api/queries";
import { heldForRescan } from "../app/rescanHold";
import { openActivity, useUi } from "../app/ui";
import { AmountInput, useKeepsKeypad, useKeypad } from "../components/AmountInput";
import { Chip, DashButton, Glyph, Icon, VisuallyHidden } from "../components/basics";
import { FiatLine, useFiat } from "../fiat/rates";
import { phoneFee } from "./pay/form";
import { SheetErrorBoundary } from "../components/ErrorBoundary";
import { Sheet } from "../components/sheet";
import { fieldAmount, useDisplay } from "../format/display";
import { pendingCoreDuffs, pendingShortfall } from "../format/spendable";
import { t, useT } from "../i18n";
import { CompactOnly } from "../components/adaptive";
import { Dropdown, DropdownChevron, type DropdownOption } from "../components/Dropdown";
import { VectorIcon } from "../components/icons/vector";
import { POOL_ICON } from "../components/poolIcon";
import { InfoTip } from "../components/InfoTip";
import { corePools, known } from "../format/homeBalance";
import { isSyncing } from "../format/sync";
import { useModel } from "../onboarding/model";
import { FROM_PLATFORM_COPY } from "../dashpay/topupSource";
import { FUND_COPY, fundErrorText, fundRowView } from "../platform/fund";
import { addressSendsOff, MAINNET_OFF_COPY } from "../platform/mainnetOff";
import { heldExitOps, MOVE_COPY, moveErrorText, moveFeeEstimate, moveReviewRows, type MoveBlock } from "../platform/move";
import { PLATFORM_SHIELD_COPY, platformShieldErrorText } from "../platform/shield";
import { SHIELDED_COPY, shieldedErrorText } from "../shielded/flow";
import { SHIELDED_SPENDS_COPY, shieldedSpendsOff } from "../shielded/spends";
import { shieldedSyncing, shieldedWait } from "../shielded/syncing";
import {
  canSwap,
  coreUnavailable,
  defaultRoute,
  feeText,
  heldExitRest,
  isCoreRoute,
  listedPools,
  mainnetOff,
  noRouteText,
  offeredAsSource,
  platformChip,
  platformToCoreOff,
  ROUTES,
  routeActive,
  routeWhy,
  shieldedRoute,
  transferFor,
  TRANSFER_COPY as T,
  type AmountRouteId,
  type Pool,
  type Pools,
  QUOTE_ON_CONTINUE,
  type RouteId,
  type TransferModel,
  unsupportedText,
} from "../transfer/model";
import { MIX_AMOUNT_COPY, mixCore } from "../coinjoin/mixAmount";
import { useCoinJoinStatus, useMixingAction } from "../coinjoin/queries";
import { moveMixedFor, moveShieldWait, returnToCoreFor } from "../coinjoin/move";
import { MixAmountForm } from "./coinjoin/MixAmountForm";
import { MoveMixedSheet } from "./coinjoin/MoveMixedSheet";
import { ReturnToCoreSheet } from "./coinjoin/ReturnToCoreSheet";
import { FundBody } from "./PlatformFundSheet";
import { MoveBody, usePlatformHold } from "./PlatformMoveSheet";
import { PlatformShieldBody } from "./PlatformShieldBody";
import { ShieldedBody } from "./ShieldedSheet";
import { GrantSheet } from "./tools/common";
import { platformHoldText } from "../api/platformHold";
import { RescanHoldAction } from "./RescanHoldAction";

/** The balances the sheet shows and checks, from the reads Home's cards use. */
export function useTransferPools(walletId: string, network: NetworkInfo, hold: ReturnType<typeof usePlatformHold>): Pools {
  const spendable = usePlainSpendable(walletId);
  const coins = useUtxos(walletId, true);
  const coinjoin = useCoinJoinStatus(walletId).data;
  const statusRead = useShieldedStatus(walletId);
  const status = statusRead.isError ? null : statusRead.data;
  const pools = usePoolBalances(walletId);
  const addresses = usePlatformAddresses(walletId).data;
  const fmt = useAmount(network);
  const sync = useSyncStatus().data;
  const coinRows = coins.isError ? undefined : coins.data;
  const balance = useBalance(walletId).data;
  const confirmedSpendable = useConfirmedPlainSpendable(walletId);
  const split = balance ? corePools(balance, coinjoin, confirmedSpendable) : null;
  const rescanHold = heldForRescan(coins.error, spendable.error);
  return {
    core: rescanHold ? 0 : (assetLockBalance(coinRows) ?? null),
    coreCoins: coins.isError ? undefined : (coins.data?.filter((c) => !c.reserved && (!c.userLocked || (c.confirmations === 0 && !c.instantLocked && c.excluded === null))).reduce((n, c) => n + c.amount, 0) ?? null),
    coreCoinRows: coinRows,
    coreBalance: split?.core,
    corePending: pendingCoreDuffs(balance),
    mixCore: rescanHold ? 0 : mixCore(balance, coinjoin, confirmedSpendable),
    mixed: typeof split?.mixed === "number" ? {
      // Home's Mixed figure; the move takes the whole CoinJoin account (`movable`), said beside it.
      duffs: split.mixed,
      movable: coinjoin?.balances.coinjoinAccount ?? 0,
      held: coinjoin?.balances.heldFromMixing ?? 0,
      mixing: !!coinjoin && coinjoin.state !== "idle",
    } : undefined,
    mixing: { duffs: typeof split?.mixing === "number" ? split.mixing : 0 },
    shielded: status ? { active: status.active, syncing: shieldedSyncing(status), wait: shieldedWait(status), duffs: shieldedDuffs(status), spendsOff: shieldedSpendsOff(status) } : status,
    platform:
      !known(pools.platform)
        ? pools.platform === "loading"
          ? undefined
          : null
        : {
            duffs: pools.platform,
            dust: BigInt(pools.platformDust) > 0n,
            dustText: MOVE_COPY.card.dust(fmt(creditsToDuffs(pools.platformDust))),
            block: hold.block,
            waitingText: hold.waitingText,
            mainnet: addressSendsOff(addresses) ? mainnetOff(addresses?.credits ?? "0", heldExitOps(hold.activity.data).length, fmt) : undefined,
          },
    coreSyncing: sync !== undefined && isSyncing(sync),
    rescanHold,
  };
}

/** An amount in the display unit with its full decimals, masked in discreet mode. */
function useAmount(network: NetworkInfo) {
  const shown = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  return (duffs: number) => (discreet ? shown.masked() : `${shown.exact(duffs)} ${shown.name}`);
}

/** The ends' balances: shortened on a phone, as Home shows them; exact in a window. */
function useBalanceAmount(network: NetworkInfo) {
  const shown = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  return (duffs: number) => (discreet ? shown.masked() : `${shown.phone ? shown.brief(duffs) : shown.full(duffs)} ${shown.name}`);
}

function balanceOf(pool: Pool, pools: Pools): number | null {
  if (pool === "core") return pools.coreBalance ?? pools.core;
  return pools[pool]?.duffs ?? null;
}

/** The Running lines: another route's call that runs, or whose result has not been seen. */
function RunningLines({ t, here }: { t: TransferModel; here: RouteId | null }) {
  const { shielded, fund, move, platformShield } = t.flows;
  const lines: { key: string; text: string; show: () => void }[] = [];
  const s = shieldedRoute(shielded.kind);
  if ((shielded.running || shielded.unseen) && s !== here)
    lines.push({
      key: s,
      text: shielded.running ? T.running(T.routeNames[s]) : SHIELDED_COPY.unseen,
      show: () => {
        if (s !== "send") return t.start(s);
        t.close();
        shielded.begin("send");
      },
    });
  if ((fund.running || fund.unseen) && here !== "coreToPlatform") lines.push({ key: "coreToPlatform", text: fund.running ? T.running(T.routeNames.coreToPlatform) : FUND_COPY.unseen, show: () => t.start("coreToPlatform") });
  if ((move.running || move.unseen) && here !== "platformToCore") lines.push({ key: "platformToCore", text: move.running ? T.running(T.routeNames.platformToCore) : MOVE_COPY.unseen, show: () => t.start("platformToCore") });
  if ((platformShield.running || platformShield.unseen) && here !== "platformToShielded") lines.push({ key: "platformToShielded", text: platformShield.running ? T.running(T.routeNames.platformToShielded) : MOVE_COPY.unseen, show: () => t.start("platformToShielded") });
  return lines.map((l) => (
    <p key={l.key} className="field-hint transfer-running" data-testid="transfer-running" data-route={l.key}>
      {l.text}{" "}
      <DashButton variant="tintedBlue" size="small" data-testid="transfer-running-show" onClick={l.show}>
        {T.show}
      </DashButton>
    </p>
  ));
}

/** An end's balance as Home shows it. */
const endBalance = (pool: Pool, pools: Pools) => (pool === "core" ? pools.core : balanceOf(pool, pools));


function End({ t, end, pools, fmt, receive = null }: { t: TransferModel; end: "from" | "to"; pools: Pools; fmt: (d: number) => string; receive?: number | null }) {
  const tr = useT();
  const movesId = useId();
  const pendingId = useId();
  const pool = t[end];
  const fromMixed = end === "from" && pool === "mixed";
  const balance = endBalance(pool, pools);
  const pending = end === "from" && pool === "core" ? pools.corePending ?? 0 : 0;
  const shown = end === "to" ? (receive === null ? null : `+${fmt(receive)}`) : balance === null ? T.unknownBalance : fmt(balance);
  const label = { end: T[end], pool: T.pools[pool], pick: T.pick[end] };
  const keypad = useKeypad();
  const keepsKeypad = useKeepsKeypad();
  const options = listedPools(pools, end, t.from).map((p): DropdownOption<Pool> => {
    const amount = p === "mixing" ? undefined : endBalance(p, pools);
    return {
      value: p,
      text: T.pools[p],
      testId: `transfer-picker-${p}`,
      icon: <VectorIcon name={POOL_ICON[p]} size={20} />,
      disabled: end === "from" && !offeredAsSource(p, pools),
      content: (
        <>
          <span className="transfer-end-pool">{T.pools[p]}</span>
          {p === "platform" && platformChip(pools, end, t.from, t.mainnet) && (
            <span data-testid="transfer-picker-platform-chip">
              <Chip>{MAINNET_OFF_COPY.chip}</Chip>
            </span>
          )}
          {amount !== undefined && (
            <span className="transfer-end-balance">
              <bdi dir="ltr">{amount === null ? T.unknownBalance : fmt(amount)}</bdi>
            </span>
          )}
          {end === "from" && p === "mixed" && <MixedMoves pools={pools} fmt={fmt} testId="transfer-picker-mixed-moves" />}
        </>
      ),
    };
  });
  return (
    <Dropdown
      className={`transfer-end-menu transfer-end-menu-${end}`}
      open={t.picking === end}
      onOpenChange={(open) => t.setPicking(open ? end : null)}
      value={pool}
      options={options}
      onPick={(p) => t.pick(end, p, pools)}
      label={T.pick[end]}
      testId="transfer-picker"
      align={end === "from" ? "start" : "end"}
      holdFocus={keypad}
      pressProps={keepsKeypad}
      triggerProps={{
        className: "transfer-end",
        "data-testid": `transfer-${end}`,
        "data-pool": pool,
        "aria-describedby": pending > 0 ? pendingId : fromMixed && mixedMovesShown(pools) ? movesId : undefined,
        "aria-label": shown === null ? tr("transfer.endLabelWithoutAmount", label) : tr("transfer.endLabel", { ...label, balance: end === "from" && balance === null ? tr("transfer.balanceNotKnown") : shown }),
      }}
      trigger={
        <>
          <span className="transfer-end-label">{T[end]}</span>
          <span className="transfer-end-pool">{T.pools[pool]}</span>
          <span className="transfer-end-balance">
            {shown !== null && <bdi dir="ltr">{shown}</bdi>}
          </span>
          {pending > 0 && <span className="sr-only" id={pendingId}>{tr("common.pendingAmount", { amount: fmt(pending) })}</span>}
          {fromMixed && pools.mixed?.mixing && (
            <span className="field-hint" data-testid="transfer-mixing">{tr("home.mixed.mixing")}</span>
          )}
          {fromMixed && <MixedMoves pools={pools} fmt={fmt} testId="transfer-from-mixed-moves" id={movesId} />}
          <DropdownChevron className="transfer-end-chevron" />
        </>
      }
    />
  );
}

/** The Mixed source shows Home's Mixed figure; its move takes the whole CoinJoin account, coins
 * still mixing too, so that figure is said when it differs. */
const mixedMovesShown = (pools: Pools) => !!pools.mixed && pools.mixed.movable > 0 && pools.mixed.movable !== pools.mixed.duffs;

function MixedMoves({ pools, fmt, testId, id }: { pools: Pools; fmt: (d: number) => string; testId: string; id?: string }) {
  const tr = useT();
  if (!pools.mixed || !mixedMovesShown(pools)) return null;
  return (
    <span className="field-hint" data-testid={testId} id={id}>
      {tr("transfer.mixedMoves", { amount: fmt(pools.mixed.movable) })}
    </span>
  );
}

export function TransferEndpoints({ t, pools, fmt, receive }: { t: TransferModel; pools: Pools; fmt: (d: number) => string; receive: number | null }) {
  return (
    <div className="transfer-ends">
      <End t={t} end="from" pools={pools} fmt={fmt} />
      <button type="button" className="transfer-swap" data-testid="transfer-swap" aria-label={T.swap} title={T.swap} disabled={!canSwap(t.from, t.to, t.mainnet) || !offeredAsSource(t.to, pools)} onClick={() => t.swap()}>
        <Icon id="transfer" size={20} />
      </button>
      <End t={t} end="to" pools={pools} fmt={fmt} receive={receive} />
    </div>
  );
}

/** Adds locked earlier that this version can't finish: said where Add to Platform is offered, or off. */
function StuckAdds({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const fmt = useAmount(network);
  const pending = usePendingPlatformFunds(walletId).data;
  return (pending ?? [])
    .map((p) => ({ p, row: fundRowView(p, fmt) }))
    .filter(({ row }) => row.kind === "stuck")
    .map(({ p, row }) => (
      <p key={p.txid} className="field-hint" data-testid="platform-fund-stuck" data-state={p.state}>
        {row.text}
      </p>
    ));
}

/** The amount as typed, read in the display unit: `undefined` while it is being read. */
function useParsed(walletText: string, network: NetworkInfo): number | null | undefined {
  const b = useBackend();
  const shown = useDisplay(network);
  const text = walletText.trim();
  const parsed = useQuery({ queryKey: ["parseAmount", shown.unit, text], queryFn: () => b.parseAmount(text, shown.unit), enabled: text !== "", staleTime: Infinity });
  if (text === "") return null;
  if (parsed.isPending) return undefined;
  return typeof parsed.data === "number" && parsed.data > 0 ? parsed.data : null;
}

const INTRO: Record<RouteId, { readonly text: string; testId?: string }> = {
  coreToMixing: {
    get text() {
      return MIX_AMOUNT_COPY.introTransfer;
    },
  },
  coreToShielded: {
    get text() {
      return SHIELDED_COPY.form.add;
    },
  },
  shieldedToCore: {
    get text() {
      return SHIELDED_COPY.form.out;
    },
  },
  shieldedToPlatform: {
    get text() {
      return SHIELDED_COPY.form.toPlatform;
    },
  },
  coreToPlatform: {
    get text() {
      return FUND_COPY.form.intro;
    },
    testId: "platform-fund-intro",
  },
  platformToCore: {
    get text() {
      return T.platformToCoreIntro;
    },
  },
  platformToShielded: {
    get text() {
      return PLATFORM_SHIELD_COPY.intro;
    },
    testId: "platform-shield-intro",
  },
};

/** How a route's move works, behind a phone's ⓘ: the intro there says only what it is for. */
const HOW: Partial<Record<RouteId, () => string>> = {
  coreToShielded: () => t("transfer.how.coreToShielded"),
  coreToPlatform: () => t("transfer.how.coreToPlatform"),
};

/** The form of a route funded by an amount (every route but Platform → Dash wallet and Mixing). */
function AmountForm({ t, route, pools, why, network, walletId, status }: { t: TransferModel; route: AmountRouteId; pools: Pools; why: string | null; network: NetworkInfo; walletId: string; status: ShieldedStatus | null }) {
  const tr = useT();
  const id = useId();
  const keepsKeypad = useKeepsKeypad();
  const shown = useDisplay(network);
  const fmt = useAmount(network);
  const flow = t.flowOf(route);
  useModel(flow);
  const line = useModel(t.lineOf(route));
  const pending = usePendingPlatformFunds(walletId).data;
  const platformActivity = usePlatformActivity(walletId).data;
  const discreet = useUi((s) => s.discreet);
  const fiat = useFiat();
  const own = t.begunRoute === route;
  const text = own ? flow.text : "";
  // Max's figure is the pool's balance: in discreet mode it shows masked until it is typed over.
  const mask = shown.masked();
  const hidden = discreet && text !== "" && t.maxText[route] === text;
  const amount = useParsed(text, network);
  const blocked = why !== null || flow.running;
  const from = ROUTES[route].from;
  const probe = from === "core" ? pools.core : balanceOf(from, pools);
  // A Core Max is offered while the Dash wallet holds any coin not locked or reserved: its refusal says why it
  // moves none.
  const coins = isCoreRoute(route) && pools.coreCoins !== undefined ? pools.coreCoins : probe;
  const coreCoinRows = isCoreRoute(route) ? pools.coreCoinRows : undefined;
  const canMax = !!coins && probe !== null;
  const unavailable = why === null && isCoreRoute(route) ? coreUnavailable(pools) : null;
  // The fee line follows the amount once it is read, and the source balance; nothing is quoted while
  // the route can't run.
  useEffect(() => {
    if (amount !== undefined) t.typed(route, blocked ? null : amount, probe);
  }, [t, route, amount, blocked, probe, text]);
  useEffect(() => line.clearWholeRefusal(), [line, coreCoinRows]);
  useEffect(() => () => line.set(null), [line]);
  const coreShortfall = isCoreRoute(route) && amount != null && probe !== null && amount > probe
    ? pendingShortfall(amount, probe, pools.corePending ?? 0, fmt) ?? tr("transfer.notEnoughSpendable", { amount: fmt(probe) })
    : null;
  const amountProblem = text.trim() !== "" && amount === null ? T.invalidAmount : coreShortfall;
  const mixing = useCoinJoinStatus(walletId).data;
  const pause = useMixingAction(walletId, network);
  // Max from the Dash wallet is the engine's Core Max while the field holds what it filled.
  const coreMax = isCoreRoute(route) && t.isMax(route);
  const maxRefused = line.state.kind === "refused" && (line.state.whole === true || coreMax);
  const refusal =
    line.state.kind !== "refused"
      ? null
      : (platformHoldText(line.state.error, false) ??
        (route === "coreToPlatform"
          ? fundErrorText(line.state.error, (c) => fmt(creditsToDuffs(c)), fmt, { request: maxRefused ? { kind: "add", duffs: 0, all: true } : null, pending })
          : route === "platformToShielded"
          ? platformShieldErrorText(line.state.error, (c) => fmt(creditsToDuffs(c)), platformActivity)
          : shieldedErrorText(line.state.error, (c) => fmt(creditsToDuffs(c)), fmt, route === "coreToShielded" ? "add" : "out", shieldedWait(status), maxRefused, shieldedSpendsOff(status))));
  // A phone says the fee in money and what arrives as its balances read; a window, exactly.
  const phoneAmount = (duffs: number) => (discreet ? shown.masked() : `${shown.brief(duffs)} ${shown.name}`);
  const fee = QUOTE_ON_CONTINUE.has(route)
    ? T.feeOnNextStep
    : shown.phone
      ? feeText(route, line.state, phoneAmount, (duffs) => (discreet ? shown.masked() : phoneFee(duffs, shown, fiat.text)))
      : feeText(route, line.state, fmt);
  // A refusal of this very amount: Continue would only meet it again.
  const refusedHere = line.state.kind === "refused" && line.state.amount === amount;
  const ready = !blocked && amount != null && amountProblem === null && !refusedHere;
  // Max's own refusal says why it moved nothing ahead of the typed amount's problem, until the amount is edited.
  const problem = maxRefused && refusal !== null ? refusal : (amountProblem ?? refusal);
  const continueWhy = why ?? problem ?? (amount == null ? T.why.amount : null);
  return (
    <form
      className="topup-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || amount == null) return;
        if (route === "coreToPlatform") t.flows.fund.next(amount, coreMax);
        else if (route === "platformToShielded") void t.flows.platformShield.next(t.platformAmount(amount));
        else if (route === "coreToShielded") t.flows.shielded.next(coreMax ? { kind: "add", duffs: amount, all: true } : { kind: "add", duffs: amount });
        else t.flows.shielded.next({ kind: route === "shieldedToPlatform" ? "toPlatform" : "out", credits: String(BigInt(amount) * CREDITS_PER_DUFF) });
      }}
    >
      <p className="sheet-text" data-testid={INTRO[route].testId}>
        {INTRO[route].text}
        {HOW[route] && (
          <CompactOnly>
            {" "}
            <InfoTip label={tr("transfer.how.label")} title={tr("transfer.how.title")} testId="transfer-how">
              <p className="sheet-text" data-testid="transfer-how-text">{HOW[route]!()}</p>
            </InfoTip>
          </CompactOnly>
        )}
      </p>
      {why && (
        <p className="field-hint" role="status" id={`${id}-why`} data-testid="transfer-unavailable">
          {why}
        </p>
      )}
      {route === "coreToPlatform" && <StuckAdds walletId={walletId} network={network} />}
      <div className="transfer-amount-row">
        <label className="form-field">
          {tr("transfer.amountIn", { unit: shown.name })}
          <AmountInput
            data-testid="transfer-amount"
            unit={<Glyph factor={0.78} />}
            data-autofocus
            placeholder={shown.placeholder}
            value={hidden ? mask : text}
            disabled={blocked || !own}
            aria-invalid={amountProblem !== null}
            aria-describedby={why ? `${id}-why ${id}-fee` : `${id}-fee`}
            onFocus={(e) => hidden && e.target.select()}
            onValue={(next) => {
              if (line.maxing) line.set(null);
              line.clearWholeRefusal();
              t.edited(route);
              flow.setText(hidden ? next.split(mask).join("") : next);
            }}
          />
        </label>
        <DashButton
          {...keepsKeypad}
          variant="tintedBlue"
          size="medium"
          data-testid="transfer-max"
          aria-busy={line.maxing}
          disabled={blocked || !own || !canMax || line.maxing}
          why={why ?? (probe === null || coins === null ? T.loading : null)}
          title={line.maxing ? T.why.max : undefined}
          whyId={why ? `${id}-why` : undefined}
          onClick={() => probe !== null && void t.max(route, probe, (duffs) => flow.setText(fieldAmount(shown, duffs)), (duffs) => fieldAmount(shown, duffs))}
        >
          {T.max}<span className="spinner" aria-hidden="true" style={{ visibility: line.maxing ? "visible" : "hidden" }} />
        </DashButton>
      </div>
      <CompactOnly>
        <FiatLine fiat={fiat} duffs={amount ?? 0} hidden={discreet} className="transfer-fiat" testId="transfer-amount-fiat" />
      </CompactOnly>
      <p className={`transfer-fee ${problem ? "form-problem" : "field-hint"}`} id={`${id}-fee`} role="status" data-testid="transfer-fee">
        {problem ?? unavailable ?? fee ?? ""}
      </p>
      {pools.rescanHold && isCoreRoute(route) && <RescanHoldAction before={() => t.close()} />}
      {route === "coreToPlatform" && mixing && mixing.state !== "idle" && <div className="card-actions"><DashButton variant="tintedBlue" size="small" data-testid="transfer-pause-mixing" disabled={pause.busy} onClick={() => void pause.run("stop")}>{tr("transfer.pauseMixing")}</DashButton></div>}
      {pause.problem && <p className="form-problem" role="alert">{pause.problem}</p>}
      <div className="sheet-actions transfer-amount-actions">
        <DashButton variant="tintedGray" size="large" type="button" data-testid="transfer-cancel" onClick={() => t.close()}>
          {T.cancel}
        </DashButton>
        <DashButton variant="filledBlue" size="large" type="submit" data-testid="transfer-continue" disabled={!ready} why={continueWhy} whyId={why ? `${id}-why` : problem ? `${id}-fee` : undefined}>
          {T.continue}
        </DashButton>
      </div>
    </form>
  );
}

/** Platform → Dash wallet: its whole balance, read once when the route is picked (as the move's own
 * sheet read it when it opened); Continue shows the move's confirmation, which keeps that quote. */
function WholeBalanceForm({ t, pools, why, network, walletId }: { t: TransferModel; pools: Pools; why: string | null; network: NetworkInfo; walletId: string }) {
  const tr = useT();
  const id = useId();
  const shown = useDisplay(network);
  const fmt = useAmount(network);
  const move = useModel(t.flows.move);
  const discreet = useUi((s) => s.discreet);
  const activity = usePlatformActivity(walletId);
  const blocked = why !== null || move.running;
  const quote = usePlatformMoveQuote(walletId, !blocked);
  const q = quote.data;
  const credits = (c: string) => fmt(creditsToDuffs(c));
  // A fee reserve above the estimate counts in full, as the confirmation does, so the fee and what arrives add
  // up to what leaves.
  const moveFeeLine = (quoted: NonNullable<typeof q>) => T.fee(
    credits(BigInt(quoted.credits) - BigInt(quoted.withdrawalCredits) > BigInt(quoted.feeCredits) ? moveReviewRows(quoted).fees : moveFeeEstimate(quoted)),
    fmt(quoted.expectedDuffs),
  );
  const movable = pools.platform?.duffs ?? null;
  const refusal = quote.isError ? (platformHoldText(quote.error, false) ?? moveErrorText(quote.error, credits, activity.data)) : null;
  const ready = !blocked && !!q && !quote.isError;
  const p = pools.platform;
  // A move Platform has not confirmed holds this route: Activity shows it.
  const waiting = why !== null && (move.pending || p?.block === "pending");
  const rest = p?.mainnet?.held && q ? heldExitRest(p.mainnet, q.credits, fmt) : null;
  return (
    <form
      className="topup-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) t.review();
      }}
    >
      {p?.mainnet?.held ? (
        <p className="sheet-text" data-testid="transfer-mainnet-exit">
          {p.mainnet.text}
          {rest && (
            <>
              {" "}
              <span data-testid="transfer-mainnet-rest">{rest}</span>
            </>
          )}
        </p>
      ) : (
        <p className="sheet-text">{INTRO.platformToCore.text}</p>
      )}
      {why && (
        <p className="field-hint" role="status" id={`${id}-why`} data-testid="transfer-unavailable">
          {why}
        </p>
      )}
      {waiting && (
        <div className="card-actions">
          <DashButton
            variant="tintedBlue"
            size="small"
            data-testid="platform-move-view"
            onClick={() => {
              t.close();
              openActivity();
            }}
          >
            {MOVE_COPY.waiting.action}
          </DashButton>
        </div>
      )}
      {p?.dust && why !== p.dustText && (
        <p className="field-hint" data-testid="transfer-dust">
          {p.dustText}
        </p>
      )}
      <div className="transfer-amount-row">
        <label className="form-field">
          {tr("transfer.amountIn", { unit: shown.name })}
          <input data-testid="transfer-amount" readOnly aria-readonly="true" aria-describedby={`${id}-whole`} value={discreet ? shown.masked() : q ? fieldAmount(shown, creditsToDuffs(moveReviewRows(q).taken)) : movable !== null ? fieldAmount(shown, movable) : ""} />
        </label>
        <DashButton variant="tintedBlue" size="medium" data-testid="transfer-max" aria-pressed="true" disabled why={T.wholeBalance} whyId={`${id}-whole`}>
          {T.max}
        </DashButton>
      </div>
      <p className="field-hint" id={`${id}-whole`} data-testid="transfer-whole">
        {T.wholeBalance}
      </p>
      <p className={refusal ? "form-problem" : "field-hint"} id={`${id}-fee`} role="status" data-testid="transfer-fee">
        {blocked ? "" : (refusal ?? (q ? moveFeeLine(q) : T.quoting))}
      </p>
      <div className="sheet-actions">
        <DashButton variant="tintedGray" size="large" type="button" data-testid="transfer-cancel" onClick={() => t.close()}>
          {T.cancel}
        </DashButton>
        <DashButton variant="filledBlue" size="large" type="submit" data-testid="transfer-continue" disabled={!ready} why={why ?? refusal ?? T.quoting} whyId={why ? `${id}-why` : refusal ? `${id}-fee` : undefined}>
          {p?.mainnet?.held ? FROM_PLATFORM_COPY.held.action : T.continue}
        </DashButton>
      </div>
    </form>
  );
}

function useTransferReceive(t: TransferModel, route: RouteId | "unsupported" | null, walletId: string, network: NetworkInfo): number | null {
  const amountRoute = route === "unsupported" || route === "platformToCore" || route === "coreToMixing" ? null : route;
  const flow = amountRoute ? t.flowOf(amountRoute) : t.flows.mix;
  const { text } = useModel(flow);
  const line = useModel(t.lines[amountRoute ?? "coreToShielded"]);
  const move = usePlatformMoveQuote(walletId, false);
  const parsed = useParsed(route && route === t.begunRoute ? text : "", network);
  if (route === "coreToMixing") return parsed ?? null;
  if (route === "platformToCore") return move.data?.expectedDuffs ?? null;
  if (amountRoute === null || parsed === null) return null;
  if (line.state.kind !== "quoted") return parsed ?? null;
  const q = line.state.quote;
  return "expectedDuffs" in q ? q.expectedDuffs ?? creditsToDuffs(q.credits) : creditsToDuffs(q.credits);
}

function TransferForm({ t, pools, network, walletId, status }: { t: TransferModel; pools: Pools; network: NetworkInfo; walletId: string; status: ShieldedStatus | null }) {
  const balanceFmt = useBalanceAmount(network);
  const routeNow = t.route;
  const receive = useTransferReceive(t, routeNow, walletId, network);
  if (t.awaitingDefault)
    return (
      <>
        <p className="sheet-text" role="status" data-testid="transfer-loading">
          {T.loading}
        </p>
        <div className="sheet-actions">
          <DashButton variant="tintedGray" size="large" data-testid="transfer-cancel" onClick={() => t.close()}>
            {T.cancel}
          </DashButton>
        </div>
      </>
    );
  if (defaultRoute(pools) === null && !pools.mixed)
    return (
      <>
        <p className="sheet-text" role="status" data-testid="transfer-unavailable">
          {noRouteText(pools)}
        </p>
        <div className="sheet-actions">
          <DashButton variant="filledBlue" size="large" data-testid="transfer-cancel" onClick={() => t.close()}>
            {SHIELDED_COPY.close}
          </DashButton>
        </div>
      </>
    );
  const route = t.route;
  const why = route && route !== "unsupported" ? routeWhy(route, pools, t.flows) : null;
  const off = route === "platformToCore" && !routeActive(route, t.flows) ? platformToCoreOff(pools) : null;
  return (
    <>
      <TransferEndpoints t={t} pools={pools} fmt={balanceFmt} receive={receive} />
      {t.from === "mixed" ? (
        <MixedTransfer t={t} pools={pools} walletId={walletId} status={status} />
      ) : route === "unsupported" ? (
        <p className="field-hint" role="status" data-testid="transfer-unavailable">
          {unsupportedText(t.from, t.to, pools.shielded?.spendsOff)}
        </p>
      ) : off ? (
        <p className="field-hint" role="status" data-testid="transfer-mainnet-off">
          {off}
        </p>
      ) : route === "platformToCore" ? (
        <WholeBalanceForm t={t} pools={pools} why={why} network={network} walletId={walletId} />
      ) : route === "platformToShielded" && pools.shielded?.spendsOff ? (
        <p className="field-hint" role="status" data-testid="transfer-unavailable">
          {unsupportedText(t.from, t.to, true)}
        </p>
      ) : route === "coreToMixing" ? (
        <MixAmountForm flow={t.flows.mix} walletId={walletId} network={network} coreDuffs={pools.mixCore ?? null} pending={pools.corePending} intro={MIX_AMOUNT_COPY.introTransfer} onStarted={t.closeAfterMixing()} onCancel={() => t.close()} />
      ) : route ? (
        <AmountForm key={route} t={t} route={route} pools={pools} why={why} network={network} walletId={walletId} status={status} />
      ) : null}
    </>
  );
}

function MixedTransfer({ t, pools, walletId, status }: { t: TransferModel; pools: Pools; walletId: string; status: ShieldedStatus | null }) {
  const tr = useT();
  const b = useBackend();
  const mixed = pools.mixed;
  const shielded = t.to === "shielded";
  const shieldWait = shielded ? moveShieldWait(status) : null;
  const reason = t.to === "platform" ? tr("transfer.mixedToPlatform")
    : shielded && !pools.shielded?.active ? SHIELDED_COPY.card.inactive
    : shielded && pools.shielded?.spendsOff ? SHIELDED_SPENDS_COPY.shieldIn
    : shieldWait?.why ?? (!mixed || (!mixed.movable && (shielded || !mixed.held)) ? tr("transfer.mixedUnavailable") : null);
  const proceed = () => {
    t.close();
    if (mixed?.movable) moveMixedFor(b, walletId).begin(shielded ? "shielded" : "wallet");
    else returnToCoreFor(b, walletId).begin();
  };
  return (
    <>
      <p className="sheet-text" data-testid={reason ? "transfer-unavailable" : undefined}>{reason ?? tr("transfer.mixedIntro")}</p>
      <div className="sheet-actions">
        <DashButton variant="tintedGray" size="large" data-testid="transfer-cancel" onClick={() => t.close()}>{T.cancel}</DashButton>
        <DashButton variant="filledBlue" size="large" data-testid="transfer-continue" disabled={reason !== null} onClick={proceed}>{T.continue}</DashButton>
      </div>
    </>
  );
}

/** The route above its own steps. */
function RouteHeader({ route }: { route: RouteId }) {
  const t = useT();
  return (
    <p className="transfer-route" data-testid="transfer-route">
      <span>{T.pools[ROUTES[route].from]}</span>
      <span aria-hidden="true"> → </span>
      <VisuallyHidden> {t("transfer.routeTo")} </VisuallyHidden>
      <span>{T.pools[ROUTES[route].to]}</span>
    </p>
  );
}

function Steps({ t, route, walletId, network, status, block }: { t: TransferModel; route: RouteId; walletId: string; network: NetworkInfo; status: ShieldedStatus | null; block: MoveBlock | null }) {
  switch (route) {
    case "coreToShielded":
    case "shieldedToCore":
    case "shieldedToPlatform":
      return <ShieldedBody flow={t.flows.shielded} walletId={walletId} network={network} status={status} />;
    case "coreToPlatform":
      return <FundBody flow={t.flows.fund} walletId={walletId} network={network} />;
    case "platformToCore":
      return <MoveBody flow={t.flows.move} walletId={walletId} network={network} block={block} />;
    case "platformToShielded":
      return <PlatformShieldBody flow={t.flows.platformShield} walletId={walletId} network={network} />;
    case "coreToMixing":
      return null;
  }
}

function TransferSheetDialog({
  t,
  pools,
  walletId,
  network,
  status,
  block,
  steps,
  route,
  here,
  stepName,
  body,
  mixing,
}: {
  t: TransferModel;
  pools: Pools;
  walletId: string;
  network: NetworkInfo;
  status: ShieldedStatus | null;
  block: MoveBlock | null;
  steps: RouteId | null;
  route: RouteId | "unsupported" | null;
  here: RouteId | null;
  stepName: string;
  body: React.RefObject<HTMLDivElement | null>;
  mixing: boolean;
}) {
  const tr = useT();
  return (
    <Sheet title={T.title} width="small" testId="transfer-sheet" onClose={() => t.close()} focusKey={`${here ?? ""}:${stepName}`}>
      <div ref={body} className="transfer" data-testid="transfer-body" data-route={here ?? route ?? ""} data-view={steps ? "steps" : "form"}>
        {!steps && !mixing && <RunningLines t={t} here={here} />}
        {mixing ? <p role="status" className="sheet-text">{tr("coinjoin.starting")}</p> : steps ? (
          <>
            {stepName !== "confirm" && !(steps === "coreToShielded" && t.flows.shielded.request?.kind === "resume" && t.flows.shielded.request.recipient) && <RouteHeader route={steps} />}
            <Steps t={t} route={steps} walletId={walletId} network={network} status={status} block={block} />
          </>
        ) : (
          <TransferForm t={t} pools={pools} network={network} walletId={walletId} status={status} />
        )}
      </div>
    </Sheet>
  );
}

/** Home's Transfer sheet; it also carries the passphrase sheets of the Platform routes. */
export function TransferSheet({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const tr = useT();
  const b = useBackend();
  const t = useModel(transferFor(b, walletId));
  const { shielded, fund, move, platformShield } = t.flows;
  useModel(shielded);
  useModel(fund);
  useModel(move);
  useModel(platformShield);
  const mixing = useModel(t.flows.mix).busy;
  const hold = usePlatformHold(walletId, move);
  const pools = useTransferPools(walletId, network, hold);
  const status = useShieldedStatus(walletId).data ?? null;
  const { block } = hold;
  const defaultHere = defaultRoute(pools);
  const mainnet = network.kind === "mainnet";
  useEffect(() => t.setMainnet(mainnet), [t, mainnet]);
  useEffect(() => t.settleDefault(defaultHere), [t, t.awaitingDefault, defaultHere]);
  // After a pick the picked item is gone: focus goes to the amount when the route can run, else back
  // to that end's button (after the sheet's own move to its first control).
  const body = useRef<HTMLDivElement>(null);
  const picked = t.picked;
  useEffect(() => {
    if (!picked) return;
    const el = body.current;
    (el?.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ?? el?.querySelector<HTMLElement>(`[data-testid="transfer-${picked.end}"]`))?.focus();
  }, [picked]);
  const grants = (
    <>
      <GrantSheet grants={fund.grants} />
      <GrantSheet grants={move.grants} />
      <GrantSheet grants={platformShield.grants} />
    </>
  );
  const mixedMove = (
    <>
      <MoveMixedSheet flow={moveMixedFor(b, walletId)} network={network} />
      <ReturnToCoreSheet flow={returnToCoreFor(b, walletId)} network={network} />
    </>
  );
  if (!t.shown) return <>{grants}{mixedMove}</>;

  const steps = t.stepFlow();
  const route = t.route;
  const here = steps ?? (route && route !== "unsupported" ? route : null);
  const stepName = steps === null ? "form" : steps === "coreToPlatform" ? fund.step : steps === "platformToCore" ? move.step : steps === "platformToShielded" ? platformShield.step : shielded.displayStep;
  return (
    <>
      <SheetErrorBoundary
        scope="sheet:transfer"
        resetKeys={[walletId, here ?? route ?? "", stepName]}
        message={tr("app.errorBoundary.transferMessage")}
        primaryAction={{
          label: tr("app.errorBoundary.checkActivity"),
          testId: "sheet-error-activity",
          onClick: () => {
            t.hideAfterError();
            openActivity();
          },
        }}
        onReload={null}
        onClose={() => t.hideAfterError()}
      >
        <TransferSheetDialog
          t={t}
          pools={pools}
          walletId={walletId}
          network={network}
          status={status}
          block={block}
          steps={steps}
          route={route}
          here={here}
          stepName={stepName}
          body={body}
          mixing={mixing}
        />
      </SheetErrorBoundary>
      {grants}
    </>
  );
}
