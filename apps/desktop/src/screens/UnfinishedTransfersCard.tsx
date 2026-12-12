// Transfers on their way to Shielded or Platform (transfer/pendingFinish.ts, recovery/model.ts). They are
// pending: their amount shows on the destination's balance row, and the wallet finishes them by itself
// (`PendingTransfersDriver`). The balance's sheet lists them, with Finish where only the user can (the
// vault asks for a credential, or a restore found the lock). Home asks for attention only for a transfer
// that failed, one whose outcome is unknown, one past its time, a refused one with value left, and a
// result not seen yet: one line each, one action.

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { NetworkInfo, UnfinishedLock } from "../api/generated/types";
import { keys, useBackend, usePendingPlatformFunds, usePoolBalances, useShieldedStatus, useUnfinishedTransfers } from "../api/queries";
import { AddressLine } from "../components/AddressLine";
import { DashButton } from "../components/basics";
import { CopyValue } from "../components/detail";
import { QuestionSheet, Sheet } from "../components/sheet";
import { known } from "../format/homeBalance";
import { unreadText } from "../dashpay/registration";
import { creditsToDuffs } from "../api/pending";
import { device } from "../app/device";
import { t, useT } from "../i18n";
import { useModel } from "../onboarding/model";
import { fundFor, FUND_COPY as F, type PlatformFundFlow } from "../platform/fund";
import { moveFor, MOVE_COPY as M } from "../platform/move";
import { platformShieldFor } from "../platform/shield";
import {
  attentionView,
  lockKey,
  lockPool,
  pendingView,
  RECOVERY_COPY as C,
  recoveryFor,
  recoverNoteText,
  resultText,
  restoredPending,
  sheetCopy,
  sheetRows,
  withoutPendingShields,
  type CardAction,
  type RecoveryModel,
} from "../recovery/model";
import { SHIELDED_COPY as S, shieldedErrorText, shieldedFor, type ShieldedFlow } from "../shielded/flow";
import { shieldedSyncing, shieldedWait, shieldedWaitText } from "../shielded/syncing";
import { inFlightDuffs, LATE_MS, paysOther, pendingFinisherFor, type PendingKind, type PendingTransfer, type UserFinish } from "../transfer/pendingFinish";
import { shieldedRoute, transferFor } from "../transfer/model";
import { preparingText } from "../transfer/preparing";
import { usePlatformHold } from "./PlatformMoveSheet";
import { useRouteAttention } from "./RoutePending";
import { ShieldedSheet, useFormats } from "./ShieldedSheet";
import { GrantSheet } from "./tools/common";

type Pool = "shielded" | "platform";

/** While a transfer is on its way its lock's proof lands with no event that reads these lists again. */
const PENDING_POLL_MS = 15_000;

/** Read when drawn, so the labels follow the language in use. */
const actionLabel = (a: CardAction): string => C[a];

const pendingText = (amount: string) => t("home.core.pending", { amount });

const ATTENTION = {
  failed: (kind: PendingKind, amount: string) => t(`transfer.pending.failed.${kind}`, { amount }),
  checking: (kind: PendingKind, amount: string) => t(`transfer.pending.checking.${kind}`, { amount }),
  late: (kind: PendingKind, amount: string) => t(`transfer.pending.late.${kind}`, { amount }),
};

const asksAttention = (p: PendingTransfer): p is PendingTransfer & { state: keyof typeof ATTENTION } => p.state === "failed" || p.state === "checking" || p.state === "late";

function useFlows(walletId: string) {
  const backend = useBackend();
  const shielded = shieldedFor(backend, walletId);
  const fund = fundFor(backend, walletId);
  return { shielded, fund, finisher: pendingFinisherFor(walletId, { shielded, platform: fund }) };
}

/** The wallet's own finish of its transfers: mounted with the wallet, whatever screen shows. */
export function PendingTransfersDriver({ walletId }: { walletId: string }) {
  const client = useQueryClient();
  const { finisher } = useFlows(walletId);
  useModel(finisher);
  const status = useShieldedStatus(walletId);
  const fundsRead = usePendingPlatformFunds(walletId);
  const s = status.isError ? null : (status.data ?? null);
  const shields = s ? s.pendingShields : null;
  const funds = fundsRead.isError ? null : (fundsRead.data ?? null);
  const shieldReady = s !== null && s.active && s.ready && !shieldedSyncing(s);
  useEffect(() => finisher.update({ shields, funds, shieldReady }), [finisher, shields, funds, shieldReady]);
  // Only a transfer still on its way changes by itself: one that failed, waits for the user or is
  // Checking waits for an action, and the events of that action read the lists again.
  const waiting = finisher.transfers.some((p) => p.state === "pending");
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => {
      void client.invalidateQueries({ queryKey: keys.shieldedStatus(walletId) });
      void client.invalidateQueries({ queryKey: keys.pendingPlatformFunds(walletId) });
    }, PENDING_POLL_MS);
    return () => clearInterval(id);
  }, [client, walletId, waiting]);
  return null;
}

/** This install's transfers and a restore's, as the balance rows and sheets show them. */
function usePending(walletId: string) {
  const flows = useFlows(walletId);
  useModel(flows.finisher);
  useModel(flows.shielded);
  useModel(flows.fund);
  const status = useShieldedStatus(walletId);
  const query = useUnfinishedTransfers(walletId);
  const restored = query.isSuccess ? withoutPendingShields(query.data, status.data?.pendingShields) : null;
  return { ...flows, transfers: flows.finisher.transfers, restored };
}

/** What is on its way to each balance, in duffs, for its row's caption: what goes on by itself or waits
 * for the user's Finish. What failed, may already have landed, or is late says so on Home instead.
 * `present`: any transfer to that balance at all, so a quiet row shows for as long as one is listed.
 * `inFlight`: what Home's total keeps, out of the Dash wallet and in no balance yet: this device's locks
 * proved on the chain, and a restore's the chain shows ready or confirming; never one still being
 * checked, which a balance may already hold. */
export function usePendingAmounts(walletId: string): { amounts: Record<Pool, number>; present: Record<Pool, boolean>; inFlight: number } {
  const { transfers, restored } = usePending(walletId);
  const amounts: Record<Pool, number> = { shielded: 0, platform: 0 };
  const present: Record<Pool, boolean> = { shielded: false, platform: false };
  for (const p of transfers) {
    if (paysOther(p)) continue;
    present[p.kind] = true;
    if (p.state === "pending" || p.state === "needsUser") amounts[p.kind] += p.duffs;
  }
  const locks = restoredPending(restored);
  for (const l of locks) {
    present[lockPool(l.kind)] = true;
    amounts[lockPool(l.kind)] += l.duffs;
  }
  return { amounts, present, inFlight: inFlightDuffs(transfers, locks) };
}

/** Why a Finish the user taps can't run now: the flow runs another call, holds a result not seen yet
 * (a finish would replace it), or Shielded is still syncing. `null` when it can. */
function finishWhy(kind: PendingKind, shielded: ShieldedFlow, fund: PlatformFundFlow, syncing: string | null): string | null {
  const flow = kind === "shielded" ? shielded : fund;
  if (flow.running || flow.quietRunning) return kind === "shielded" ? S.card.why.busy : F.card.busy;
  if (flow.unseen) return kind === "shielded" ? S.unseen : F.unseen;
  return kind === "shielded" ? syncing : null;
}

/** The visible flow's run of a finish, as the finisher records it: `null` when the user cancelled. */
async function visibleFinish(p: PendingTransfer, shielded: ShieldedFlow, fund: PlatformFundFlow): Promise<UserFinish | null> {
  const { kind, txid } = p;
  const flow = kind === "shielded" ? shielded : fund;
  if (flow.running) return null;
  if (kind === "shielded") await shielded.resume(txid, p.recipient ?? undefined, p.paymentPlan ?? undefined);
  else await fund.resume(txid);
  if (flow.step === "refused") return { kind: "refused", error: flow.error, ran: true };
  if (flow.step !== "done") return null;
  if (kind === "shielded") return shielded.result?.kind === "shield" ? { kind: "ran", outcome: shielded.result.outcome } : null;
  return fund.outcome ? { kind: "ran", outcome: fund.outcome } : null;
}

/** A balance's sheet: what is on its way to it, with Finish where only the user can finish it. */
export function PendingTransfersPart({ walletId, network, pool, onFinishing }: { walletId: string; network: NetworkInfo; pool: Pool; onFinishing: () => void }) {
  const tr = useT();
  const { shielded, fund, finisher, transfers, restored } = usePending(walletId);
  const model = recoveryFor(useBackend(), walletId);
  useModel(model);
  const fmt = useFormats(network, "compact");
  const status = useShieldedStatus(walletId);
  const errorText = (e: unknown) => shieldedErrorText(e, fmt.credits, fmt.duffs, undefined, shieldedWait(status.data));
  const syncing = shieldedWaitText(status.data);
  const [details, setDetails] = useState(false);
  const [review, setReview] = useState<UnfinishedLock[] | null>(null);
  const own = transfers.filter((p) => p.kind === pool && !asksAttention(p));
  const view = pendingView(restored, model.state, pool, errorText);
  if (own.length === 0 && !view) return null;
  // A restore's lock with a recovery plan pays its leftover to this wallet: the user confirms that first.
  const reviewed = (locks: UnfinishedLock[], go: () => void) => (locks.some((l) => l.recoveryPlan) ? setReview(locks) : go());
  const finishOwn = (p: PendingTransfer) => {
    onFinishing();
    void finisher.byUser(p.kind, p.txid, () => visibleFinish(p, shielded, fund));
  };
  const run: Partial<Record<CardAction, () => void>> = {
    finish: () => view?.lock && reviewed([view.lock], () => view.lock && void model.finish(view.lock).then(() => model.state.kind === "idle" && device.haptic("success"))),
    finishAll: () => view && reviewed(view.locks.filter((l) => l.state === "ready"), () => void model.finishAll()),
    checkAgain: () => view && reviewed(view.unanswered, () => void model.checkAgain(view.unanswered)),
    details: () => setDetails(true),
    retry: () => void model.retry(),
    dismiss: () => model.dismiss(),
  };
  // One lock to finish and nothing else to do: its Finish sits on its row.
  const inlineFinish = view !== null && view.actions.length === 1 && view.actions[0] === "finish" && view.lock !== null;
  return (
    <div className="pending-transfers" data-testid={`pending-${pool}`}>
      {own.map((p) => {
        const why = finishWhy(p.kind, shielded, fund, syncing);
        return (
          <p key={p.txid} className="pending-transfer-row" data-testid="pending-row" data-state={p.state}>
            {p.recipientUnavailable ? (
              <span className="pending-transfer-amount">{t("pay.route.recipientUnavailable")}</span>
            ) : p.recipient ? (
              <span className="pending-transfer-amount">{tr.rich("pay.route.pendingTo", { recipient: <AddressLine address={p.recipient} /> })}</span>
            ) : (
              <bdi dir="ltr" className="pending-transfer-amount">
                {pendingText(fmt.duffs(p.duffs))}
              </bdi>
            )}
            {(p.state === "needsUser" || (p.recipient && p.state === "pending")) && !p.recipientUnavailable && (
              <DashButton variant="tintedBlue" size="small" data-testid="pending-finish" disabled={why !== null} why={why} onClick={() => finishOwn(p)}>
                {p.recipient ? t("pay.route.card.finish") : S.card.finish}
              </DashButton>
            )}
          </p>
        );
      })}
      {view?.locks.filter((l) => !view.unanswered.includes(l)).map((l) => (
        <p key={lockKey(l)} className="pending-transfer-row" data-testid="pending-restored-row" data-state={l.state}>
          <bdi dir="ltr" className="pending-transfer-amount">
            {pendingText(fmt.duffs(l.duffs))}
          </bdi>
          {inlineFinish && l === view.lock && (
            <DashButton variant="tintedBlue" size="small" data-testid="unfinished-finish" onClick={run.finish}>
              {actionLabel("finish")}
            </DashButton>
          )}
        </p>
      ))}
      {view?.line && (
        <p className={view.line.problem ? "form-problem" : "field-hint"} role={view.line.problem ? "alert" : "status"} data-testid="pending-restored-line">
          {view.line.text}
        </p>
      )}
      {model.running && model.preparing.shown && (
        <p className="field-hint" role="status" data-testid="transfer-preparing">
          {preparingText()}
        </p>
      )}
      {view && view.actions.length > 0 && !inlineFinish && (
        <div className="pending-transfer-actions">
          {view.actions.map((a) => (
            <DashButton key={a} variant="tintedBlue" size="small" data-testid={`unfinished-${a}`} onClick={run[a]}>
              {actionLabel(a)}
            </DashButton>
          ))}
        </div>
      )}
      {details && <PendingTransfersSheet model={model} walletId={walletId} network={network} onClose={() => setDetails(false)} />}
      {review && <RestoreDestination locks={review} model={model} format={fmt.duffs} close={() => setReview(null)} />}
    </div>
  );
}

interface AttentionLine {
  /** React's key: unique per line. */
  key: string;
  id: string;
  text: string;
  action: string;
  disabled?: boolean;
  why?: string | null;
  run: () => void;
}

/** Draws again when the first of `times` (ms) passes. */
function useLateTick(times: number[]) {
  const [, tick] = useState(0);
  const next = Math.min(...times.filter((t) => t > Date.now()));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const id = setTimeout(() => tick((n) => n + 1), next - Date.now());
    return () => clearTimeout(id);
  }, [next]);
}

/** Home's lines for what needs the user, and the sheets their actions open. */
export function TransferAttention({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  useT();
  const backend = useBackend();
  const { shielded, fund, finisher, transfers, restored } = usePending(walletId);
  const model = recoveryFor(backend, walletId);
  useModel(model);
  const fmt = useFormats(network, "compact");
  const [details, setDetails] = useState(false);
  const [review, setReview] = useState<UnfinishedLock[] | null>(null);
  const reviewed = (locks: UnfinishedLock[], go: () => void) => (locks.some((l) => l.recoveryPlan) ? setReview(locks) : go());
  const status = useShieldedStatus(walletId);
  const errorText = (e: unknown) => shieldedErrorText(e, fmt.credits, fmt.duffs, undefined, shieldedWait(status.data));
  useEffect(() => model.settle(restored), [model, restored]);
  const move = moveFor(backend, walletId);
  const transfer = transferFor(backend, walletId);
  const { activity, block } = usePlatformHold(walletId, move);
  // Activity settles a retained `pending` move: when it changes, when a move turns pending (the rows
  // read may already have shown it settled) and when the sheet closes.
  useEffect(() => move.settle(activity.data), [move, activity.data, move.pending, move.open]);
  // The same for a retained `pending` move into Shielded.
  const platformShield = platformShieldFor(backend, walletId);
  useModel(platformShield);
  useEffect(() => platformShield.settle(activity.data), [platformShield, activity.data, platformShield.pending, platformShield.open]);
  const platformKnown = known(usePoolBalances(walletId).platform);
  const s = status.data ?? null;
  const checkFailed = platformKnown && block === "failed" && !move.running;
  const showRoute = shieldedRoute(shielded.kind);
  const routeLines = useRouteAttention(walletId, network);

  const lines: AttentionLine[] = [];
  const syncing = shieldedWaitText(s);
  for (const p of transfers) {
    if (!asksAttention(p)) continue;
    const why = finishWhy(p.kind, shielded, fund, syncing);
    const amount = fmt.duffs(p.duffs);
    lines.push({
      key: `${p.kind}:${p.txid}`,
      id: `pending-${p.state}`,
      text: ATTENTION[p.state](p.kind, amount),
      action: p.state === "failed" ? t("transfer.pending.tryAgain") : p.state === "checking" ? S.card.checkAgain : S.card.finish,
      disabled: why !== null || p.recipientUnavailable === true,
      why: p.recipientUnavailable ? t("pay.route.recipientUnavailable") : why,
      run: () => void finisher.byUser(p.kind, p.txid, () => visibleFinish(p, shielded, fund)),
    });
  }
  const restoredLine = attentionView(restored, model.state, fmt.duffs, errorText, network.kind === "mainnet");
  if (restoredLine) {
    const checking = restored?.locks.filter((l) => l.origin === "restored" && l.state === "checking") ?? [];
    const run: Partial<Record<CardAction, () => void>> = {
      retry: () => void model.retry(),
      checkAgain: () => reviewed(checking, () => void model.checkAgain(checking)),
      recover: () => restoredLine.lock && void model.askRecover(restoredLine.lock, fmt.duffs),
      details: () => setDetails(true),
    };
    lines.push({ key: `restored-${restoredLine.kind}`, id: `restored-${restoredLine.kind}`, text: restoredLine.text, action: actionLabel(restoredLine.action), disabled: model.running, run: run[restoredLine.action] ?? (() => undefined) });
  }
  // A restore's transfer the user left unfinished past its time: Home asks once, with Finish (Details for several).
  const readyRestored = restoredPending(restored).filter((l) => l.state === "ready");
  const lateAt = (l: UnfinishedLock) => finisher.seenAt(`restored:${lockKey(l)}`) + LATE_MS;
  const late = readyRestored.filter((l) => Date.now() >= lateAt(l));
  useLateTick(readyRestored.map(lateAt));
  if (late.length > 0 && !restoredLine) {
    const total = late.reduce((n, l) => n + l.duffs, 0);
    const kind: PendingKind = late.every((l) => lockPool(l.kind) === "platform") ? "platform" : "shielded";
    lines.push({
      key: "restored-late",
      id: "restored-late",
      text: ATTENTION.late(kind, fmt.duffs(total)),
      action: late.length === 1 ? actionLabel("finish") : actionLabel("details"),
      disabled: model.running,
      run: () => (late.length === 1 ? reviewed(late, () => void model.finish(late[0])) : setDetails(true)),
    });
  }
  lines.push(...routeLines);
  if (shielded.unseen) lines.push({ key: "shielded-unseen", id: "shielded-unseen", text: S.unseen, action: S.show, run: () => (showRoute === "send" ? shielded.begin("send") : transfer.start(showRoute)) });
  if (fund.unseen) lines.push({ key: "platform-fund-unseen", id: "platform-fund-unseen", text: F.unseen, action: F.show, run: () => transfer.start("coreToPlatform") });
  if (move.unseen) lines.push({ key: "platform-move-unseen", id: "platform-move-unseen", text: M.unseen, action: M.show, run: () => transfer.start("platformToCore") });
  if (checkFailed) lines.push({ key: "platform-move-why", id: "platform-move-why", text: M.check.failed, action: M.check.again, run: () => void activity.refetch() });

  return (
    <>
      <GrantSheet grants={model.grants} />
      <ShieldedSheet flow={shielded} walletId={walletId} network={network} status={s} />
      {lines.length > 0 && (
        <section className="platform-card card-l1 transfer-attention" data-testid="transfer-attention">
          {lines.map((l) => (
            <p key={l.key} className="platform-card-text transfer-attention-line" data-testid={l.id} role="status">
              <span className="transfer-attention-text">{l.text}</span>
              <DashButton variant="tintedBlue" size="small" data-testid={`${l.id}-action`} disabled={l.disabled} why={l.why ?? null} onClick={l.run}>
                {l.action}
              </DashButton>
            </p>
          ))}
        </section>
      )}
      {details && <PendingTransfersSheet model={model} walletId={walletId} network={network} onClose={() => setDetails(false)} />}
      {review && <RestoreDestination locks={review} model={model} format={fmt.duffs} close={() => setReview(null)} />}
      <RecoverConfirmSheet model={model} format={fmt.duffs} />
    </>
  );
}

export function PendingTransfersSheet({ model, walletId, network, onClose }: { model: RecoveryModel; walletId: string; network: NetworkInfo; onClose: () => void }) {
  const [review, setReview] = useState<UnfinishedLock[] | null>(null);
  const tr = useT();
  useModel(model);
  const query = useUnfinishedTransfers(walletId);
  const fmt = useFormats(network, "compact");
  const status = useShieldedStatus(walletId);
  const errorText = (e: unknown) => shieldedErrorText(e, fmt.credits, fmt.duffs, undefined, shieldedWait(status.data));
  const mainnet = network.kind === "mainnet";
  const rows = sheetRows(query.isSuccess ? withoutPendingShields(query.data, status.data?.pendingShields) : null, model.results);
  const failed = model.state.kind === "failed" ? model.state.error : null;
  const copy = sheetCopy(
    rows.map((r) => r.lock),
    mainnet,
  );
  return (
    <Sheet title={C.sheet.title} width="medium" testId="unfinished-sheet" onClose={onClose}>
      {review && <RestoreDestination locks={review} model={model} format={fmt.duffs} close={() => setReview(null)} />}
      {copy.intros.map((l) => (
        <p key={l.kind} className="sheet-text" data-testid="unfinished-intro-recover">
          {l.text}
        </p>
      ))}
      {query.data && query.data.unread.length > 0 && (
        <p className="field-hint" role="status" data-testid="unfinished-unread">
          {unreadText(query.data.unread)}
        </p>
      )}
      <dl className="detail-list card-l1" data-testid="unfinished-rows">
        {rows.map(({ lock, result }) => {
          const key = lockKey(lock);
          const recovered = model.results.get(key)?.recovered === true;
          const note = model.notes.get(key);
          const finished = result?.kind === "applied" || result?.kind === "reportedUsed" ? result.kind : null;
          const offHere = lock.state === "recoverable" && mainnet;
          const action = finished ? null : lock.state === "ready" ? "finish" : lock.state === "checking" ? "checkAgain" : lock.state === "recoverable" && !mainnet ? "recover" : null;
          const left = note?.kind === "tooSmall" ? note.credits : lock.state === "tooSmall" ? lock.remainingCredits : null;
          return (
            <div className="detail-row" key={key} data-testid="unfinished-row" data-state={finished ?? lock.state}>
              <dt className="detail-label">{C.sheet.kind[lock.kind]}</dt>
              <dd className="detail-value unfinished-row-value">
                <span>
                  {lock.remainingCredits !== null ? (
                    // What is left of the full value: the text follows the language, each amount left to right.
                    <span data-testid="unfinished-row-amount">
                      {tr.rich("onboarding.unfinished.sheet.rowLeft", {
                        left: <bdi dir="ltr">{fmt.duffs(creditsToDuffs(lock.remainingCredits))}</bdi>,
                        amount: <bdi dir="ltr">{fmt.duffs(lock.duffs)}</bdi>,
                      })}
                    </span>
                  ) : (
                    <bdi dir="ltr" data-testid="unfinished-row-amount">
                      {fmt.duffs(lock.duffs)}
                    </bdi>
                  )}{" "}
                  <span className="chip" data-testid="unfinished-row-state">
                    {offHere ? C.sheet.testNetworksOnly : C.sheet.state[lock.state]}
                  </span>
                </span>
                <CopyValue value={lock.txid} action={tr("home.unfinished.copyTxid")} mono truncate />
                {result && (
                  <p className={result.kind === "notApplied" ? "form-problem" : "field-hint"} role="status" data-testid="unfinished-row-result">
                    {resultText(result, errorText, recovered ? "platformAddress" : lock.kind)}
                  </p>
                )}
                {!finished && left !== null && (
                  <p className="field-hint" role="status" data-testid="unfinished-row-too-small">
                    {C.sheet.recoverTooSmall(fmt.duffs(creditsToDuffs(left)))}
                  </p>
                )}
                {!finished && note && note.kind !== "tooSmall" && (
                  <p className={note.kind === "failed" ? "form-problem" : "field-hint"} role="status" data-testid={`unfinished-row-recover-${note.kind}`}>
                    {recoverNoteText(note, fmt.duffs)}
                  </p>
                )}
                {action && (
                  <div>
                    <DashButton
                      variant="tintedBlue"
                      size="small"
                      data-testid={`unfinished-row-${action}`}
                      disabled={model.running}
                      onClick={() => void (action === "recover" ? model.askRecover(lock, fmt.duffs) : lock.recoveryPlan ? setReview([lock]) : model.finish(lock))}
                    >
                      {action === "finish" ? C.finish : action === "recover" ? C.recover : C.checkAgain}
                    </DashButton>
                  </div>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      {model.running && model.preparing.shown && (
        <p className="field-hint" role="status" data-testid="transfer-preparing">
          {preparingText()}
        </p>
      )}
      {failed !== null && rows.every((r) => r.result?.kind !== "notApplied") && (
        <p className="form-problem" role="alert" data-testid="unfinished-sheet-error">
          {errorText(failed)}
        </p>
      )}
      {copy.footers.map((l) => (
        <p key={l.kind} className="field-hint" data-testid="unfinished-footer-recover">
          {l.text}
        </p>
      ))}
      <div className="sheet-actions">
        <DashButton variant="tintedGray" size="large" data-testid="unfinished-close" onClick={onClose}>
          {C.sheet.close}
        </DashButton>
      </div>
    </Sheet>
  );
}

function RestoreDestination({ locks, model, format, close }: { locks: UnfinishedLock[]; model: RecoveryModel; format: (duffs: number) => string; close: () => void }) {
  const tr = useT();
  const amount = format(locks.filter((lock) => lock.recoveryPlan).reduce((total, lock) => total + lock.duffs, 0));
  return <QuestionSheet title={tr("pay.route.restoreTitle")} text={tr("pay.route.restoreText", { amount })} confirm={tr("pay.route.restoreConfirm")} testId="restore-destination" confirmTestId="restore-to-self" onClose={close} onConfirm={() => { close(); void model.checkAgain(locks); }} />;
}

/** MG's confirmation of a recover: the amount Platform's proved state showed left just now. */
function RecoverConfirmSheet({ model, format }: { model: RecoveryModel; format: (duffs: number) => string }) {
  useModel(model);
  const ask = model.asking;
  if (!ask) return null;
  return (
    <Sheet title={C.recoverConfirm.title} width="small" testId="recover-confirm" onClose={() => model.cancelRecover()}>
      <p className="sheet-text" data-testid="recover-confirm-text">
        {C.recoverConfirm.body(format(creditsToDuffs(ask.credits)))}
      </p>
      <div className="sheet-actions">
        <DashButton variant="tintedGray" size="large" data-testid="recover-confirm-cancel" onClick={() => model.cancelRecover()}>
          {C.recoverConfirm.cancel}
        </DashButton>
        <DashButton variant="tintedBlue" size="large" data-testid="recover-confirm-ok" onClick={() => void model.confirmRecover()}>
          {C.recoverConfirm.confirm}
        </DashButton>
      </div>
    </Sheet>
  );
}
