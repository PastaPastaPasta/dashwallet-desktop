// The CoinJoin page (U-06), after Android's CoinJoin screens: the wallet's mixing state with Start
// and Stop Mixing, the mixing level (D2), what keeps mixing running (the lock, D5/D6), and dash-qt's
// panel and advanced view in a collapsed "Session details" (QT-042, D10). The numbers behind the
// level are on Settings ▸ CoinJoin. "How CoinJoin works" is dash-qt's CoinJoin information.

import { useId, useRef, useState, type ReactNode } from "react";
import type { CoinJoinStatus, NetworkInfo } from "../../api/generated/types";
import { pendingCoreDuffs } from "../../format/spendable";
import { corePools } from "../../format/homeBalance";
import { useCompact } from "../../app/layout";
import { useBackend, useBalance, useConfirmedPlainSpendable, useLockStatus, useShieldedStatus } from "../../api/queries";
import { MIX_AMOUNT_COPY, mixAmountFor, mixCore } from "../../coinjoin/mixAmount";
import { MOVE_COPY, moveMixedFor, moveShieldWait, RETURN_COPY, returnToCoreFor, showsMoveCard } from "../../coinjoin/move";
import { navigate, ui } from "../../app/ui";
import { DashButton, Icon } from "../../components/basics";
import { DataList } from "../../components/DataList";
import { Sheet } from "../../components/sheet";
import { DetailRow } from "../../components/detail";
import { CoinJoinText, LEVELS, lockLine, levelOf, pageFacts, poolMessageText, POOL_STATE_TEXT, settingsFailureText } from "../../coinjoin/model";
import { useCoinJoinAmount, useCoinJoinBalance, useCoinJoinSettings, useCoinJoinView, useMaskedAmount, useSaveCoinJoinSettings } from "../../coinjoin/queries";
import { useT } from "../../i18n";
import { failureText, useModel } from "../../onboarding/model";
import { SHIELDED_SPENDS_COPY, shieldedSpendsOff } from "../../shielded/spends";
import { Page } from "../Routes";
import { useViewAction, ViewFacts } from "./CoinJoinCard";
import { MixAmountForm } from "./MixAmountForm";
import { MoveMixedSheet } from "./MoveMixedSheet";
import { ReturnToCoreSheet } from "./ReturnToCoreSheet";
import { CoinJoinExplainer, markExplainerSeen, useExplainerSeen } from "./CoinJoinExplainer";

export function CoinJoinPage({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const t = useT();
  const { view, status, retry } = useCoinJoinView(walletId, network);
  const act = useViewAction(walletId, network, retry);
  const lock = useLockStatus();
  const id = useId();
  const { action } = view;
  const lockNote = lockLine(lock.data?.state);
  const [explainer, setExplainer] = useState<"help" | "start" | null>(null);
  const seenExplainer = useExplainerSeen(walletId);
  const closeExplainer = () => {
    markExplainerSeen(walletId);
    setExplainer(null);
  };
  // WebKit can press a button without focusing it: focus goes back to the opener by ref.
  const explainerOpener = useRef<HTMLButtonElement>(null);
  const actionButton = useRef<HTMLButtonElement>(null);
  const canStartFromExplainer = explainer === "start" && action?.kind === "start" && !action.disabled;
  const startFromExplainer = () => {
    closeExplainer();
    act.press("start");
  };
  const amount = useCoinJoinBalance(network);
  const masked = useMaskedAmount(network);
  const facts = pageFacts(view, status ? (masked ?? amount(status.balances.fullyMixed)) : null);
  // Stopped, a phone's Home counts what CoinJoin held as Dash (homeBalance's fold): the page says so,
  // with Home's figure.
  const compact = useCompact();
  const balance = useBalance(walletId).data;
  const split = balance && status ? corePools(balance, status) : null;
  const held = split ? (split.mixing === "absent" ? 0 : split.mixing) + (split.mixed === "absent" ? 0 : split.mixed) : 0;
  const stoppedHere = compact && status?.state === "idle" && view.state !== "disabled" && held > 0 ? (masked ?? amount(held)) : null;
  const caveat = lockNote && (
    <div className="coinjoin-caveats">
      <p className="field-hint coinjoin-caveat" data-testid="coinjoin-lock-line">
        {lockNote}
      </p>
    </div>
  );
  const primary = action && ((amountBusy: boolean) => (
    <>
      <DashButton
        ref={actionButton}
        variant={action.kind === "stop" ? "tintedBlue" : "filledBlue"}
        size="large"
        className="coinjoin-status-action"
        data-testid="coinjoin-action"
        disabled={action.disabled || act.busy || amountBusy}
        onClick={() => action.kind === "start" && !seenExplainer ? setExplainer("start") : act.press(action.kind)}
      >
        {action.label}
      </DashButton>
      {act.sheet}
    </>
  ));
  return (
    <Page route="coinJoin">
      {explainer && (
        <CoinJoinExplainer
          returnFocus={() => (explainer === "start" ? actionButton.current : explainerOpener.current)}
          onClose={closeExplainer}
          onStart={canStartFromExplainer ? startFromExplainer : undefined}
        />
      )}
      <section className="coinjoin-status card-l1" data-testid="coinjoin-status" data-state={view.state} aria-labelledby={`${id}-title`}>
        <Icon id="coinjoin" size={56} className="coinjoin-status-icon" />
        <div className="coinjoin-card-body">
          <div className="coinjoin-card-live">
            <h2 className="coinjoin-status-title" id={`${id}-title`} data-testid="coinjoin-status-title">
              {view.state === "loading" ? t("coinjoin.loading") : view.title}
              {view.busy && <span className="spinner coinjoin-spinner" aria-hidden="true" />}
            </h2>
            {/* Off, the title and its one action say it all. */}
            {view.state === "disabled" ? null : <ViewFacts view={facts} testId="coinjoin-status" />}
            {stoppedHere !== null && (
              <p className="field-hint coinjoin-in-dash" data-testid="coinjoin-in-dash">
                {t("coinjoin.page.inDash", { amount: stoppedHere })}
              </p>
            )}
          </div>
          {view.state === "disabled" && primary && primary(false)}
          {act.problem && (
            <p className="form-problem" role="alert" data-testid="coinjoin-problem">
              {act.problem}
            </p>
          )}
        </div>
      </section>
      {view.state !== "disabled" && <MixAmountCard
        walletId={walletId}
        network={network}
        level={<LevelCard />}
        primary={primary}
        keepPrimary={action?.kind === "stop"}
        // Start with no amount typed mixes toward the settings' target: said beside it.
        primaryNote={action?.kind === "start" && !action.disabled && status ? (
          <p className="field-hint coinjoin-start-toward" data-testid="coinjoin-start-toward">
            {CoinJoinText.startToward(masked ?? amount(status.amountAndRounds.amount))}
          </p>
        ) : null}
        caveat={caveat}
      />}
      {status && <MoveMixedCard walletId={walletId} network={network} status={status} />}
      {view.state !== "disabled" && <section className="coinjoin-more card-l1" data-testid="coinjoin-more" aria-labelledby={`${id}-more`}>
        <h2 className="card-title" id={`${id}-more`}>
          {CoinJoinText.more}
        </h2>
        <p className="field-hint" data-testid="coinjoin-keep-open">{CoinJoinText.keepOpen}</p>
        <div className="coinjoin-more-actions">
          <DashButton ref={explainerOpener} variant="tintedGray" size="small" data-testid="coinjoin-explainer-open" onClick={() => setExplainer("help")}>
            {t("coinjoin.explainer.link")}
          </DashButton>
          {status && <SessionDetails status={status} network={network} />}
          <DashButton variant="tintedGray" size="small" className="coinjoin-settings-link" data-testid="coinjoin-open-settings" onClick={() => navigate("settings", { settingsTab: "coinjoin" })}>
            {t("coinjoin.settingsButton")}
          </DashButton>
        </div>
      </section>}
    </Page>
  );
}

/** Mix an amount from the Dash wallet: the same move Transfer offers as Dash wallet → Mixing. */
function MixAmountCard({ walletId, network, level, primary, keepPrimary, primaryNote, caveat }: { walletId: string; network: NetworkInfo; level: ReactNode; primary: ((busy: boolean) => ReactNode) | null | undefined; keepPrimary: boolean; primaryNote: ReactNode; caveat: ReactNode }) {
  const balance = useBalance(walletId).data;
  const { status } = useCoinJoinView(walletId, network);
  const spendable = useConfirmedPlainSpendable(walletId);
  const b = useBackend();
  const core = mixCore(balance, status, spendable);
  const id = useId();
  return (
    <section className="coinjoin-mix-amount card-l1" data-testid="coinjoin-mix-amount" aria-labelledby={`${id}-title`}>
      <h2 className="card-title" id={`${id}-title`}>
        {MIX_AMOUNT_COPY.title}
      </h2>
      <MixAmountForm flow={mixAmountFor(b, walletId, "coinjoin")} walletId={walletId} network={network} coreDuffs={core} pending={pendingCoreDuffs(balance)} level={level} idleAction={primary ?? undefined} keepIdleAction={keepPrimary} idleNote={primaryNote} caveat={caveat} />
    </section>
  );
}

/** "Move mixed coins" (IOS-057) to the wallet, or into Shielded where the network has it: the sheet
 * reads the plan and asks for the grant. */
function MoveMixedCard({ walletId, network, status }: { walletId: string; network: NetworkInfo; status: CoinJoinStatus }) {
  const t = useT();
  const b = useBackend();
  const flow = moveMixedFor(b, walletId);
  const returnFlow = returnToCoreFor(b, walletId);
  useModel(flow);
  useModel(returnFlow);
  const plain = useCoinJoinBalance(network);
  const masked = useMaskedAmount(network);
  const shownAmount = (duffs: number) => masked ?? plain(duffs);
  const id = useId();
  const shieldedStatus = useShieldedStatus(walletId);
  const shielded = shieldedStatus.data?.active === true;
  const spendsOff = shieldedSpendsOff(shieldedStatus.data);
  const wait = moveShieldWait(shieldedStatus.data);
  // The plan itself says what there is to move.
  if (!showsMoveCard(status, flow, returnFlow)) return null;
  const hasFree = status.balances.coinjoinAccount > 0 || flow.open || flow.running || flow.step === "done";
  const hasHeld = status.balances.heldFromMixing > 0 || returnFlow.open || returnFlow.running || returnFlow.step === "done";
  return (
    <section
      className="coinjoin-move card-l1"
      data-testid="coinjoin-move"
      data-shielded={shieldedStatus.isPending ? "loading" : String(shielded)}
      aria-labelledby={`${id}-title`}
    >
      <h2 className="card-title" id={`${id}-title`}>
        {hasFree ? MOVE_COPY.card.title : RETURN_COPY.settingsTitle}
      </h2>
      {status.balances.heldFromMixing > 0 && (
        <p className="field-hint" data-testid="coinjoin-held-note">
          {RETURN_COPY.cardHeld(shownAmount(status.balances.heldFromMixing))}
        </p>
      )}
      <div className="coinjoin-move-actions">
        {hasFree && (
          <DashButton variant="tintedBlue" data-testid="coinjoin-move-open" onClick={() => flow.begin("wallet")}>
            {MOVE_COPY.card.open}
          </DashButton>
        )}
        {hasFree && shielded && (
          <DashButton variant="tintedBlue" data-testid="coinjoin-move-shield" disabled={spendsOff || wait !== null} why={spendsOff ? SHIELDED_SPENDS_COPY.shieldIn : wait?.why} onClick={() => flow.begin("shielded")}>
            {MOVE_COPY.card.shield}
          </DashButton>
        )}
        {hasFree && shielded && !spendsOff && wait?.unlock && (
          <DashButton variant="tintedBlue" data-testid="coinjoin-move-unlock" onClick={() => ui.set({ dialog: "unlock" })}>
            {wait.unlock === "unlock" ? t("transfer.shielded.receive.unlock") : t("shell.status.unlockFully")}
          </DashButton>
        )}
        {hasHeld && (
          <DashButton variant="tintedBlue" data-testid="coinjoin-return-open" onClick={() => returnFlow.begin()}>
            {RETURN_COPY.open}
          </DashButton>
        )}
      </div>
      <MoveMixedSheet flow={flow} network={network} />
      <ReturnToCoreSheet flow={returnFlow} network={network} />
    </section>
  );
}

/** Intermediate or Advanced (D2): writes the network's `rounds`; any other value shows as Custom,
 * set on Settings ▸ CoinJoin. */
function LevelCard() {
  useT();
  const settings = useCoinJoinSettings();
  const save = useSaveCoinJoinSettings();
  /** The level as clicked, until the engine has answered (U-04 D36). */
  const [chosen, setChosen] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();
  const current = settings.data;
  const rounds = chosen ?? current?.rounds;
  const pick = async (n: number) => {
    if (!current || chosen !== null) return;
    setChosen(n);
    setProblem(null);
    try {
      await save({ ...current, rounds: n });
    } catch (e) {
      setProblem(settingsFailureText(e));
    } finally {
      setChosen(null);
    }
  };
  return (
    <section className="coinjoin-levels" data-testid="coinjoin-levels" aria-labelledby={`${id}-title`}>
      <h3 className="coinjoin-levels-title" id={`${id}-title`}>
        {CoinJoinText.levelTitle}
      </h3>
      {settings.isError && (
        <p className="form-problem" role="alert" data-testid="coinjoin-levels-error">
          {failureText(settings.error)}
        </p>
      )}
      {current && (
        <fieldset className="radio-group coinjoin-level-group">
          <legend className="sr-only">{CoinJoinText.levelTitle}</legend>
          {LEVELS.map((l) => (
            <label key={l.id} className="coinjoin-level" data-testid={`coinjoin-level-${l.id}`}>
              <input
                type="radio"
                name={`${id}-level`}
                checked={rounds === l.rounds}
                // Not `disabled` while a level saves: that would drop the keyboard focus out of
                // the group; `pick` takes one write at a time.
                aria-disabled={chosen !== null || undefined}
                onChange={() => void pick(l.rounds)}
              />
              <Icon id={l.id === "intermediate" ? "coinjoinShuffle" : "coinjoinProtected"} size={24} className="coinjoin-level-icon" />
              <span className="coinjoin-level-text">
                <span className="coinjoin-level-title">{l.title}</span>
                <span className="coinjoin-level-time">
                  {CoinJoinText.roundsOf(l.rounds)} · {l.time}
                </span>
              </span>
            </label>
          ))}
          {rounds !== undefined && levelOf(rounds) === "custom" && (
            <label className="coinjoin-level" data-testid="coinjoin-level-custom">
              <input type="radio" name={`${id}-level`} checked readOnly disabled />
              <span className="coinjoin-level-text">
                <span className="coinjoin-level-title">{CoinJoinText.custom(rounds)}</span>
                <span className="field-hint">{CoinJoinText.customHint}</span>
              </span>
            </label>
          )}
        </fieldset>
      )}
      {problem && (
        <p className="form-problem" role="alert" data-testid="coinjoin-level-problem">
          {problem}
        </p>
      )}
    </section>
  );
}

/** dash-qt's panel, its progress tooltip and the advanced view's session table (QT-042, QT-047), in a
 * sheet so the page never moves under it. Exact amounts: a denomination is its digits. */
function SessionDetails({ status, network }: { status: CoinJoinStatus; network: NetworkInfo }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <DashButton variant="tintedGray" size="small" data-testid="coinjoin-details-open" onClick={() => setOpen(true)}>
        {CoinJoinText.details}
      </DashButton>
      {open && (
        <Sheet title={CoinJoinText.details} width="large" testId="coinjoin-details" onClose={() => setOpen(false)}>
          <SessionDetailsBody status={status} network={network} />
        </Sheet>
      )}
    </>
  );
}

function SessionDetailsBody({ status, network }: { status: CoinJoinStatus; network: NetworkInfo }) {
  const t = useT();
  const amount = useCoinJoinAmount(network);
  const masked = useMaskedAmount(network);
  const shown = (duffs: number) => masked ?? amount(duffs);
  const { progress, amountAndRounds: ar } = status;
  const pct = (n: number) => `${Math.floor(n)}%`;
  return (
    <div className="coinjoin-details">
      <dl className="coinjoin-details-list">
        <DetailRow label={CoinJoinText.overallProgress} testId="coinjoin-detail-progress">
          {pct(progress.overallPercent)}
          <span className="field-hint coinjoin-detail-note">
            {CoinJoinText.denominated} {pct(progress.denominatedPercent)} · {CoinJoinText.partiallyMixed} {pct(progress.partiallyMixedPercent)} ·{" "}
            {CoinJoinText.mixed} {pct(progress.mixedPercent)}
          </span>
          <span className="field-hint coinjoin-detail-note">{CoinJoinText.averageRounds(progress.averageRounds.toFixed(2), ar.rounds)}</span>
        </DetailRow>
        <DetailRow label={CoinJoinText.amountAndRounds} testId="coinjoin-detail-amount">
          <bdi dir="ltr">{shown(ar.amount)}</bdi> / {CoinJoinText.roundsOf(ar.rounds)}
          {ar.insufficientInputs && <span className="field-hint coinjoin-detail-note">{CoinJoinText.notEnoughInputs}</span>}
        </DetailRow>
        <DetailRow label={CoinJoinText.submittedDenominations} testId="coinjoin-detail-denoms">
          {status.submittedDenominations.length === 0 ? "—" : <bdi dir="ltr">{status.submittedDenominations.map(shown).join(", ")}</bdi>}
        </DetailRow>
        <DetailRow label={CoinJoinText.queueSize} testId="coinjoin-detail-queue">
          {status.queueSize}
        </DetailRow>
      </dl>
      <div className="table-card coinjoin-sessions" data-testid="coinjoin-sessions">
        {status.sessions.length === 0 ? (
          <p className="field-hint">{CoinJoinText.noSessions}</p>
        ) : (
          <DataList
            testId="coinjoin-sessions-table"
            caption={CoinJoinText.sessions}
            rows={status.sessions.map((s, i) => ({ s, key: s.proTxHash ?? `${s.service ?? ""}#${i}` }))}
            rowKey={(r) => r.key}
            columns={[
              { id: "masternode", header: t("coinjoin.sessionColumns.masternode"), className: "mono", cell: ({ s }) => (s.service ? <bdi>{s.service}</bdi> : "—"), phone: "title" },
              { id: "denomination", header: t("coinjoin.sessionColumns.denomination"), cell: ({ s }) => (s.denomination === null ? "—" : <bdi dir="ltr">{shown(s.denomination)}</bdi>), phone: "trailing" },
              { id: "state", header: t("coinjoin.sessionColumns.state"), cell: ({ s }) => POOL_STATE_TEXT[s.state], phone: "subtitle" },
              { id: "entries", header: t("coinjoin.sessionColumns.entries"), numeric: true, cell: ({ s }) => s.entries },
              { id: "lastMessage", header: t("coinjoin.sessionColumns.lastMessage"), cell: ({ s }) => (s.lastMessage === null ? "—" : poolMessageText(s.lastMessage)) },
            ]}
          />
        )}
      </div>
    </div>
  );
}
