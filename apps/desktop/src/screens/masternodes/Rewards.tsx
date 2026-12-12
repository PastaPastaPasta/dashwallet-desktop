import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { GrantPurposeSpec, MasternodeRow, MnWithdrawal, MnWithdrawalKey, MnWithdrawalQuote, MnWithdrawalRequest, WalletSummary } from "../../api/generated/types";
import { hasCode } from "../../api/backend";
import { CREDITS_PER_DUFF, creditsToDuffs, creditsToDuffsUp } from "../../api/pending";
import { useBackend, useLockStatus, useReceiveAddress } from "../../api/queries";
import { ui } from "../../app/ui";
import { DashButton } from "../../components/basics";
import { Sheet } from "../../components/sheet";
import type { Display } from "../../format/display";
import { useT } from "../../i18n";
import { canAttach, formatCredits, keyRoles, MnText, mnErrorText, rowName } from "../../masternodes/model";
import { mnKeys, PLATFORM_REFRESH_MS, useEvonodeCredits } from "../../masternodes/queries";
import { destinationNote, expectedDuffs, keySource, ownerPayoutUnknownNote, payoutUnconfirmedRefusal, withdrawalRequest, withdrawUnverifiedText } from "../../masternodes/withdraw";
import { CredentialField, useCredential } from "./credential";
import { AddKeySheet } from "./tracking";

const P = "masternodes.withdraw";
type Props = { row: MasternodeRow; wallet: WalletSummary; shown: Display };

export function Rewards({ row, wallet, shown }: Props) {
  const t = useT();
  const [sheet, setSheet] = useState<"withdraw" | "unlock" | "add" | null>(null);
  const credits = useEvonodeCredits(row.proTxHash);
  useEffect(() => {
    if (sheet !== "unlock") return;
    setSheet(null);
    ui.set({ dialog: "unlock" });
  }, [sheet]);
  return (
    <div className="mg-notice-row" data-testid="mn-rewards">
      <DashButton variant="tintedBlue" size="small" data-testid="mn-withdraw-open" onClick={() => setSheet("withdraw")}>{t(`${P}.title`)}</DashButton>
      {credits.isSuccess && <span>{formatCredits(credits.data.credits, shown.withUnit)}</span>}
      {sheet === "withdraw" && <WithdrawalSheet row={row} wallet={wallet} shown={shown} onClose={() => setSheet(null)} proceed={setSheet} />}
      {sheet === "add" && row.tracked && <AddKeySheet row={row} onClose={() => setSheet(null)} onUnlock={() => setSheet("unlock")} onWithdraw={() => setSheet("withdraw")} />}
    </div>
  );
}

type SheetProps = Props & { onClose: () => void; proceed: (action: "unlock" | "add") => void };

function WithdrawalSheet({ row, wallet, shown, onClose, proceed }: SheetProps) {
  const t = useT();
  const backend = useBackend();
  const client = useQueryClient();
  const lock = useLockStatus();
  const { walletId } = wallet;
  const hash = row.proTxHash;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<MnWithdrawal | null>(null);
  const [retry, setRetry] = useState<MnWithdrawal | null>(null);
  const records = useQuery({
    queryKey: mnKeys.withdrawals(hash), queryFn: () => backend.mnWithdrawals(hash),
    refetchInterval: PLATFORM_REFRESH_MS, refetchOnMount: "always",
  });
  const quote = useQuery({
    queryKey: mnKeys.quote(walletId, hash), queryFn: () => backend.mnWithdrawalQuote(walletId, hash),
    refetchInterval: PLATFORM_REFRESH_MS, refetchOnMount: "always", gcTime: 0, retry: false,
  });
  const current = quote.isSuccess ? quote.data : null;
  const history = records.data ?? [];
  const open = history.find((record) => ["signed", "sent", "refused", "couldnt_confirm"].includes(record.state)) ?? current?.open;
  const selected = submitted ?? retry ?? open;
  const result = selected && (history.find((record) => record.id === selected.id) ?? selected);
  const retrying = retry && result?.state === "refused" && current?.open?.id === retry.id && current.open.state === "refused";
  const snapshot = JSON.stringify(current);
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (current && previous.current && previous.current !== snapshot && !busy && !submitted && (!open || retrying)) setError(t(`${P}.changed`));
    previous.current = current ? snapshot : null;
  }, [snapshot, current, busy, submitted, open, retrying, t]);
  const locked = !lock.isSuccess || !canAttach(lock.data.state);
  const refresh = async () => {
    await Promise.all([records.refetch(), quote.refetch(), client.invalidateQueries({ queryKey: mnKeys.credits(hash) })]);
  };
  const update: Update = async (call, key) => {
    setBusy(true);
    setError(null);
    try {
      const record = await call();
      client.setQueryData<MnWithdrawal[]>(mnKeys.withdrawals(hash), (rows = []) => [...rows.filter((item) => item.id !== record.id), record]);
      if (key !== "history") {
        setSubmitted(record);
        setRetry(null);
      }
    } catch (failure) {
      const fresh = hasCode(failure, "masternodes.withdrawal_destination_checking") ? (await quote.refetch()).data : null;
      const destination = key === "owner" ? fresh?.ownerDestination : fresh?.payoutDestination;
      setError(payoutUnconfirmedRefusal(failure, destination)?.join(" ") ?? withdrawUnverifiedText(failure, destination) ?? mnErrorText(failure));
    } finally {
      await refresh();
      setBusy(false);
    }
  };
  const reviewAgain = async (refused: MnWithdrawal | null) => {
    setBusy(true);
    setError(null);
    await refresh();
    setRetry(refused);
    setSubmitted(null);
    setBusy(false);
  };
  const held = current?.ownerKey || current?.payoutKey;
  const waiting = !quote.isFetchedAfterMount || !records.isFetchedAfterMount;
  return (
    <Sheet title={t(`${P}.title`)} testId="mn-withdraw" width="small" onClose={onClose} closable={!busy} focusKey={busy ? "busy" : result?.state ?? "entry"}>
      <div className="mg-sheet-body form-stack">
        <p className="mg-muted mg-small mg-flush">{rowName(row)}</p>
        {error && <p role="alert" className="mg-field-error">{error}</p>}
        {!result && history.some((record) => record.state === "marked_not_received") && <p role="alert">{t(`${P}.markWarning`)}</p>}
        {waiting ? <p role="status">{t(`${P}.loading`)}</p> : result && !retrying ? (
          <>
            <RecordStatus record={result} history={history} shown={shown} busy={busy} update={update} />
            {result.state === "refused" && <DashButton variant="tintedBlue" size="medium" disabled={busy} onClick={() => void reviewAgain(result)}>{MnText.tryAgain}</DashButton>}
          </>
        ) : quote.isError || records.isError ? (
          <div className="mg-notice-row"><span role="alert">{mnErrorText(quote.error ?? records.error)}</span>
            <DashButton variant="tintedBlue" size="small" disabled={busy} onClick={() => void reviewAgain(retry)}>{MnText.tryAgain}</DashButton>
          </div>
        ) : wallet.watchOnly ? <p>{t(`${P}.watchOnly`)}</p> : locked ? (
          <div className="mg-notice-row"><span>{t(`${P}.unlock`)}</span>
            <DashButton variant="tintedBlue" size="small" onClick={() => proceed("unlock")}>{MnText.unlock}</DashButton>
          </div>
        ) : !held || !current ? (
          <>
            <p data-testid="mn-withdraw-missing">{t(`${P}.missing`)} {!row.tracked && t(`${P}.trackFirst`)}</p>
            {row.tracked && keyRoles(row).some((view) => view.role !== "voting") && <DashButton variant="tintedBlue" size="medium" data-testid="mn-withdraw-add" onClick={() => proceed("add")}>{t("masternodes.myMasternodes.keys.menu")}</DashButton>}
          </>
        ) : current.claimableCredits === "0" ? (
          <p>{t(`${P}.belowMinimum`, { min: formatCredits(current.minCredits, shown.withUnit) })}</p>
        ) : (
          <WithdrawalForm key={snapshot} quote={current} retryId={retry?.id ?? null} walletId={walletId} shown={shown} busy={busy}
            setBusy={setBusy} setError={setError} update={update} recheck={async () => {
              const fresh = await quote.refetch({ throwOnError: true });
              if (JSON.stringify(fresh.data) === snapshot) return true;
              await records.refetch();
              return false;
            }} />
        )}
        {history.length > 0 && <details>
          <summary>{t(`${P}.history`)}</summary>
          {history.slice().reverse().map((record) => <RecordStatus key={record.id} record={record} history={history} shown={shown} busy={busy} update={update} historical />)}
        </details>}
      </div>
    </Sheet>
  );
}

type Update = (call: () => Promise<MnWithdrawal>, action?: MnWithdrawalKey | "history") => Promise<void>;

function RecordStatus({ record, history, shown, busy, update, historical = false }: { record: MnWithdrawal; history: MnWithdrawal[]; shown: Display; busy: boolean; update: Update; historical?: boolean }) {
  const t = useT();
  const backend = useBackend();
  const pending = record.state === "sent" || record.state === "signed" || record.state === "couldnt_confirm";
  const [confirm, setConfirm] = useState(false);
  const winner = history.find((item) => item.id === record.lateProofLink);
  const settling = record.state === "done" && !["complete", "expired", "failed"].includes(record.documentStatus ?? "unknown");
  return (
    <div className="mg-notice mg-notice-info" data-testid={`mn-withdraw-${record.state}`}>
      <strong role="status">{t(`${P}.status.${record.state}`)}{record.documentStatus && ` · ${t(`${P}.document.${record.documentStatus}`)}`}</strong>
      <p>{shown.withUnit(record.expectedDuffs)} → <bdi className="mono">{record.paidTo ?? record.destination}</bdi></p>
      {record.state === "refused" && <p>{record.stateReason}</p>}
      {record.paidTo && record.paidTo !== record.destination && <p>{t(`${P}.redirected`)}</p>}
      {record.lateProofLink && <p>{record.lateProofLink === record.id ? t(`${P}.lateSelf`) : t(`${P}.lateProof`, {
        payment: winner ? `${shown.withUnit(winner.expectedDuffs)} → ${winner.paidTo ?? winner.destination ?? winner.id}` : record.lateProofLink,
      })}</p>}
      {pending && !historical && <p>{t(`${P}.duplicate`)}</p>}
      {(settling || (!historical && (pending || record.state === "refused"))) && (
        <DashButton variant="tintedBlue" size="small" disabled={busy} onClick={() => void update(() => backend.mnRecheckWithdrawal(record.id), historical ? "history" : undefined)}>{t(`${P}.recheck`)}</DashButton>
      )}
      {!historical && record.state === "couldnt_confirm" && <>
          <p>{t(`${P}.markWarning`)}</p>
          <div className="mg-actions">
            {confirm ? <>
              <DashButton variant="tintedBlue" size="small" disabled={busy} onClick={() => setConfirm(false)}>{t(`${P}.keepChecking`)}</DashButton>
              <DashButton variant="plainRed" data-testid="mn-withdraw-release" size="small" disabled={busy} onClick={() => void update(() => backend.mnMarkWithdrawal(record.id, "not_received"))}>{t(`${P}.release`)}</DashButton>
            </> : <>
              <DashButton variant="tintedBlue" size="small" disabled={busy} onClick={() => void update(() => backend.mnMarkWithdrawal(record.id, "received"))}>{t(`${P}.arrived`)}</DashButton>
              <DashButton variant="tintedGray" size="small" disabled={busy} onClick={() => setConfirm(true)}>{t(`${P}.notArrived`)}</DashButton>
            </>}
          </div>
      </>}
    </div>
  );
}

interface FormProps {
  quote: MnWithdrawalQuote;
  retryId: string | null;
  walletId: string;
  shown: Display;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (error: string | null) => void;
  update: Update;
  recheck: () => Promise<boolean>;
}

function WithdrawalForm({ quote, retryId, walletId, shown, busy, setBusy, setError, update, recheck }: FormProps) {
  const t = useT();
  const backend = useBackend();
  const [key, setKey] = useState<MnWithdrawalKey>(quote.payoutKey ? "payout" : "owner");
  const [amount, setAmount] = useState("");
  const [to, setTo] = useState(quote.payoutDestination?.kind === "fixed" ? quote.payoutDestination.address : "");
  const [ack, setAck] = useState(false);
  const [review, setReview] = useState<{ request: MnWithdrawalRequest; purpose: GrantPurposeSpec } | null>(null);
  const charge = review?.purpose.kind === "masternodeWithdraw" ? creditsToDuffsUp(review.purpose.maxCredits) : null;
  const credential = useCredential(walletId, t(`${P}.passphrase`), charge, !!review);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const owner = key === "owner";
  const source = owner ? quote.ownerKey : quote.payoutKey;
  const destination = owner ? quote.ownerDestination : quote.payoutDestination;
  const note = owner ? ownerPayoutUnknownNote(quote) : null;
  const available = formatCredits(quote.claimableCredits, shown.withUnit);
  const check = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const duffs = await backend.parseAmount(amount.trim(), shown.unit);
      const credits = duffs && duffs > 0 ? String(BigInt(duffs) * CREDITS_PER_DUFF) : "0";
      const request = withdrawalRequest(quote, key, credits, to, ack);
      if (!request) return setError(t(`${P}.range`, { min: formatCredits(quote.minCredits, shown.withUnit), max: available }));
      if (!await recheck()) return setError(t(`${P}.changed`));
      const purpose = await backend.mnReviewWithdrawal(request);
      if (live.current) setReview({ request, purpose });
    } catch (failure) {
      setError(hasCode(failure, "invalid_argument") ? t(`${P}.invalid`) : mnErrorText(failure));
    } finally {
      setBusy(false);
    }
  };
  const send = async () => {
    if (busy || !review || !credential.ready) return;
    setBusy(true);
    setError(null);
    try {
      const grant = await credential.authorize(review.purpose);
      if (!grant) return;
      try {
        if (!live.current || !await recheck() || !live.current) return setError(t(`${P}.changed`));
        setReview(null);
        await update(() => backend.mnWithdrawCredits(walletId, review.request, retryId, grant.id), key);
      } finally {
        void backend.revokeGrant(grant.id).catch(() => null);
      }
    } catch (failure) {
      setError(mnErrorText(failure));
    } finally {
      setBusy(false);
    }
  };
  if (review) {
    const { credits, target } = review.request;
    const expected = expectedDuffs(quote, credits);
    return <>
      <section className="card-l1 mg-change-review" data-testid="mn-withdraw-review">
        <h3 className="mg-section-title">{t(`${P}.review`)}</h3>
        <dl className="mg-facts">
          <dt>{t(`${P}.amountLabel`)}</dt><dd>{formatCredits(credits, shown.withUnit)}</dd>
          <dt>{t(`${P}.fee`)}</dt><dd>{shown.withUnit(creditsToDuffsUp(quote.feeCredits))}</dd>
          {expected !== null && <><dt>{t(`${P}.expected`)}</dt><dd>{shown.withUnit(expected)}</dd></>}
          <dt>{t(`${P}.signedWith`)}</dt><dd>{source && keySource(source)}</dd>
          <dt>{t(`${P}.${owner ? "fixed" : "to"}`)}</dt><dd className="mono" dir="ltr">{target.key === "owner" ? target.reviewedAddress : target.destination}</dd>
        </dl>
      </section>
      {owner && <p className="mg-small">{note && t(`${P}.acknowledged`)} {t(`${P}.ownerWarning`)}</p>}
      <CredentialField c={credential} busy={busy} testId="mn-withdraw" />
      <footer className="mg-sheet-footer">
        <DashButton variant="tintedGray" size="medium" disabled={busy} onClick={() => setReview(null)}>{t(`${P}.edit`)}</DashButton>
        <DashButton variant="filledBlue" size="medium" data-testid="mn-withdraw-send" disabled={busy || !credential.ready} onClick={() => void send()}>{t(`${P}.confirm`)}</DashButton>
      </footer>
    </>;
  }
  if (busy) return <p role="status">{t(`${P}.sent`)}</p>;
  return <>
    <div className="mg-notice-row"><span>{t(`${P}.available`)}</span><strong>{available}</strong></div>
    <div className="segmented" role="group" aria-label={t(`${P}.signedWith`)}>
      {(["owner", "payout"] as const).map((choice) => (choice === "owner" ? quote.ownerKey : quote.payoutKey) && (
        <button type="button" className="segment" key={choice} data-testid={`mn-withdraw-${choice}`} aria-pressed={key === choice}
          onClick={() => { setKey(choice); setAck(false); setError(null); }}>{t(`masternodes.myMasternodes.keys.name.${choice}`)}</button>
      ))}
    </div>
    {source && <span className="mg-small mg-muted">{keySource(source)}</span>}
    {destination?.kind !== "fixed" ? (
      <p role="status">{destinationNote(destination) ?? t(`${P}.${destination ? "waiting" : "noPayout"}`)}</p>
    ) : <>
      <div className="mg-notice-row">
        <label className="mg-field">{t(`${P}.amount`, { unit: shown.name })}
          <input inputMode="decimal" data-testid="mn-withdraw-amount" value={amount} placeholder={shown.placeholder} onChange={(event) => setAmount(event.target.value)} />
        </label>
        <DashButton variant="tintedBlue" size="small" data-testid="mn-withdraw-max" onClick={() => setAmount(shown.full(creditsToDuffs(quote.claimableCredits)))}>{t(`${P}.max`)}</DashButton>
      </div>
      {owner ? <div className="mg-field">{t(`${P}.fixed`)}<bdi className="mono">{destination.address}</bdi></div>
        : <PayoutAddress walletId={walletId} to={to} setTo={(value) => { setTo(value); setError(null); }} />}
      {note && <div className="mg-notice mg-notice-info mg-small">
        <p>{note.note}</p>
        <label><input type="checkbox" data-testid="mn-withdraw-ack" checked={ack} onChange={(event) => setAck(event.target.checked)} /> {note.confirm}</label>
      </div>}
      <DashButton variant="filledBlue" size="medium" data-testid="mn-withdraw-next" disabled={!amount.trim() || (!owner && !to.trim()) || (!!note && !ack)} onClick={() => void check()}>{t(`${P}.review`)}</DashButton>
    </>}
  </>;
}

function PayoutAddress({ walletId, to, setTo }: { walletId: string; to: string; setTo: (to: string) => void }) {
  const t = useT();
  const receive = useReceiveAddress(walletId);
  return <>
    <label className="mg-field">{t(`${P}.to`)}
      <input className="mono" dir="ltr" data-testid="mn-withdraw-to" value={to} autoComplete="off" spellCheck={false} onChange={(event) => setTo(event.target.value)} />
    </label>
    {receive.data && <DashButton variant="tintedBlue" size="small" data-testid="mn-withdraw-wallet" onClick={() => setTo(receive.data.address)}>{t(`${P}.useWallet`)}</DashButton>}
  </>;
}
