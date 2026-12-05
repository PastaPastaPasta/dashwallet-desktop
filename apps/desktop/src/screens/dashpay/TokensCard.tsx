// My Profile's Tokens card: each token on the wallet's list with the identity's proved balance,
// a token's sheet with its details and transfers, and the sheet that adds a token by its ID.
// Read-only: nothing here signs. The view model is dashpay/tokens.ts.

import { useId, useState, type FormEvent } from "react";
import type { TokenBalance } from "../../api/generated/TokenBalance";
import type { TokenTransfer } from "../../api/generated/TokenTransfer";
import { DashButton } from "../../components/basics";
import { CopyValue, DetailRow, middleTruncate } from "../../components/detail";
import { Sheet } from "../../components/sheet";
import { showToast } from "../../components/toast";
import { addErrorText, addProblem, balanceText, formatTokenAmount, MAX_TOKEN_TRANSFERS, rowName, tokenName, useAddToken, useRemoveToken, useTokenBalances, useTokenHistory } from "../../dashpay/tokens";
import { useT } from "../../i18n";

export interface TokenShow {
  discreet: boolean;
  masked: string;
  date: (secs: number) => string;
}

export function TokensCard({ walletId, identity, show }: { walletId: string; identity: string; show: TokenShow }) {
  const t = useT();
  const id = useId();
  const read = useTokenBalances(walletId, identity);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const rows = read.data ?? [];
  const opened = rows.find((r) => r.tokenId === open) ?? null;
  return (
    <section className="card-l1 profile-tokens" data-testid="profile-tokens" data-state={read.isPending ? "loading" : read.isError ? "error" : rows.length === 0 ? "empty" : "ready"} aria-labelledby={`${id}-title`}>
      <h2 className="card-title" id={`${id}-title`}>
        {t("tokens.title")}
      </h2>
      {read.isPending && (
        <p className="profile-credits-line" role="status">
          {t("tokens.loading")}
        </p>
      )}
      {read.isError && (
        <div className="profile-row" data-testid="tokens-error">
          <p className="profile-credits-line" role="alert">
            {t("tokens.error")}
          </p>
          <DashButton variant="tintedGray" size="small" data-testid="tokens-retry" onClick={() => void read.refetch()}>
            {t("tokens.retry")}
          </DashButton>
        </div>
      )}
      {read.isSuccess && rows.length === 0 && (
        <div className="tokens-empty" data-testid="tokens-empty">
          <p className="profile-row-title">{t("tokens.empty")}</p>
          <p className="profile-credits-line">{t("tokens.emptyText")}</p>
        </div>
      )}
      {rows.length > 0 && (
        <ul className="tokens-list" data-testid="tokens-list">
          {rows.map((r) => (
            <li key={r.tokenId}>
              <button type="button" className="tokens-row" data-testid="tokens-row" data-token={r.tokenId} data-unreadable={r.token === null || undefined} aria-label={t("tokens.open", { name: rowName(r) })} onClick={() => setOpen(r.tokenId)}>
                <span className="tokens-row-name">
                  <bdi>{rowName(r)}</bdi>
                  {r.source === "added" && <span className="identity-badge">{t("tokens.added")}</span>}
                </span>
                <span className="tokens-row-balance" data-testid="tokens-row-balance" data-unproved={r.balance === null || undefined}>
                  <bdi dir="ltr">{balanceText(r, show.discreet, show.masked)}</bdi>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="profile-credits-line" data-testid="tokens-why">
        {t("tokens.why")}
      </p>
      <div className="profile-credits-actions">
        <DashButton variant="tintedBlue" data-testid="tokens-add" disabled={!read.isSuccess} onClick={() => setAdding(true)}>
          {t("tokens.add")}
        </DashButton>
      </div>
      {opened && <TokenSheet walletId={walletId} identity={identity} row={opened} show={show} onClose={() => setOpen(null)} />}
      {adding && <AddTokenSheet walletId={walletId} rows={rows} onClose={() => setAdding(false)} />}
    </section>
  );
}

function TransferRow({ transfer, decimals, show }: { transfer: TokenTransfer; decimals: number; show: TokenShow }) {
  const t = useT();
  const sent = transfer.direction === "sent";
  const who = middleTruncate(transfer.counterparty);
  const amount = show.discreet ? show.masked : `${sent ? "−" : "+"}${formatTokenAmount(transfer.amount, decimals)}`;
  return (
    <li className="tokens-transfer" data-testid="tokens-transfer" data-direction={transfer.direction}>
      <span className="tokens-transfer-main">
        <span className="profile-row-title">{sent ? t("tokens.detail.sent") : t("tokens.detail.received")}</span>
        <span className="profile-credits-line">
          <bdi dir="ltr" className="mono">
            {sent ? t("tokens.detail.to", { who }) : t("tokens.detail.from", { who })}
          </bdi>
        </span>
        {transfer.publicNote && !show.discreet && <span className="profile-credits-line">{t("tokens.detail.note", { note: transfer.publicNote })}</span>}
      </span>
      <span className="tokens-transfer-side">
        <bdi dir="ltr" className="tokens-transfer-amount" data-sent={sent || undefined}>
          {amount}
        </bdi>
        <span className="profile-credits-line">{transfer.createdAtMs === null ? t("tokens.detail.noDate") : show.date(Math.floor(transfer.createdAtMs / 1000))}</span>
      </span>
    </li>
  );
}

function TokenTransfers({ history, decimals, show }: { history: ReturnType<typeof useTokenHistory>; decimals: number; show: TokenShow }) {
  const t = useT();
  const transfers = history.data?.transfers ?? [];
  return (
    <>
      <h3 className="tokens-history-title">{t("tokens.detail.history")}</h3>
      <div className="tokens-history" data-testid="token-history" data-state={history.isPending ? "loading" : history.isError ? "error" : !history.data?.kept ? "notKept" : transfers.length === 0 ? "empty" : "ready"}>
        {history.isPending && (
          <p className="profile-credits-line" role="status">
            {t("tokens.detail.historyLoading")}
          </p>
        )}
        {history.isError && (
          <div className="profile-row-actions">
            <p className="profile-credits-line" role="alert">
              {t("tokens.detail.historyError")}
            </p>
            <DashButton variant="tintedGray" size="small" data-testid="token-history-retry" onClick={() => void history.refetch()}>
              {t("tokens.retry")}
            </DashButton>
          </div>
        )}
        {history.data && !history.data.kept && <p className="profile-credits-line">{t("tokens.detail.historyNotKept")}</p>}
        {history.data?.kept && transfers.length === 0 && <p className="profile-credits-line">{t("tokens.detail.historyNone")}</p>}
        {transfers.length > 0 && (
          <ul className="tokens-transfers">
            {transfers.map((tr) => (
              <TransferRow key={tr.id} transfer={tr} decimals={decimals} show={show} />
            ))}
          </ul>
        )}
        {transfers.length >= MAX_TOKEN_TRANSFERS && <p className="profile-credits-line">{t("tokens.detail.historyLimit", { count: MAX_TOKEN_TRANSFERS })}</p>}
      </div>
    </>
  );
}

function TokenSheet({ walletId, identity, row, show, onClose }: { walletId: string; identity: string; row: TokenBalance; show: TokenShow; onClose: () => void }) {
  const t = useT();
  const token = row.token;
  const history = useTokenHistory(walletId, identity, token ? token.tokenId : null);
  const remove = useRemoveToken(walletId);
  const name = rowName(row);
  const onRemove = () =>
    remove.mutate(row.tokenId, {
      onSuccess: () => {
        showToast(t("tokens.detail.removed", { name }));
        onClose();
      },
    });
  return (
    <Sheet title={name} width="medium" testId="token-sheet" onClose={onClose}>
      <dl className="detail-list">
        <DetailRow label={t("tokens.detail.balance")} testId="token-balance">
          <bdi dir="ltr">{balanceText(row, show.discreet, show.masked)}</bdi>
        </DetailRow>
        <DetailRow label={t("tokens.detail.tokenId")} testId="token-id">
          <CopyValue value={row.tokenId} label={t("tokens.detail.tokenId")} mono truncate />
        </DetailRow>
        {token && (
          <>
            <DetailRow label={t("tokens.detail.contract")} testId="token-contract">
              <CopyValue value={token.contractId} label={t("tokens.detail.contract")} mono truncate />
            </DetailRow>
            <DetailRow label={t("tokens.detail.position")}>{String(token.position)}</DetailRow>
            <DetailRow label={t("tokens.detail.decimals")} testId="token-decimals">
              {String(token.decimals)}
            </DetailRow>
          </>
        )}
        <DetailRow label={t("tokens.detail.listed")} testId="token-listed">
          {row.source === "default" ? t("tokens.detail.listedDefault") : t("tokens.detail.listedAdded")}
        </DetailRow>
      </dl>
      {token ? <TokenTransfers history={history} decimals={token.decimals} show={show} /> : (
        <p className="profile-credits-line" role="status" data-testid="token-unreadable" data-reason={row.unreadable ?? undefined}>
          {row.unreadable === "notFound" ? t("tokens.detail.unreadable") : t("tokens.detail.unverified")}
        </p>
      )}
      {remove.isError && (
        <p className="form-problem" role="alert" data-testid="token-remove-error">
          {t("tokens.detail.removeFailed")}
        </p>
      )}
      <div className="sheet-actions">
        {row.source === "added" && (
          <DashButton variant="plainRed" size="large" data-testid="token-remove" disabled={remove.isPending} onClick={onRemove}>
            {remove.isPending ? t("tokens.detail.removing") : t("tokens.detail.remove")}
          </DashButton>
        )}
        <DashButton variant="filledBlue" size="large" data-testid="token-close" onClick={onClose}>
          {t("tokens.detail.close")}
        </DashButton>
      </div>
    </Sheet>
  );
}

function AddTokenSheet({ walletId, rows, onClose }: { walletId: string; rows: readonly TokenBalance[]; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const [text, setText] = useState("");
  const add = useAddToken(walletId);
  const problem = addProblem(text, rows);
  const ready = text.trim() !== "" && problem === null && !add.isPending;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    add.mutate(text, {
      onSuccess: (info) => {
        showToast(t("tokens.addSheet.done", { name: tokenName(info) }));
        onClose();
      },
    });
  };
  const shown = problem ?? (add.isError ? addErrorText(add.error) : null);
  return (
    <Sheet title={t("tokens.addSheet.title")} width="small" testId="token-add-sheet" closable={!add.isPending} onClose={onClose}>
      <form className="tokens-add-form" onSubmit={submit}>
        <label className="form-field">
          {t("tokens.addSheet.label")}
          <input
            data-testid="token-add-input"
            className="mono"
            spellCheck={false}
            autoComplete="off"
            value={text}
            aria-invalid={shown !== null}
            aria-describedby={`${id}-hint ${id}-problem`}
            onChange={(e) => {
              add.reset();
              setText(e.target.value);
            }}
          />
        </label>
        <p className="field-hint" id={`${id}-hint`}>
          {t("tokens.addSheet.hint")}
        </p>
        <p className="form-problem" id={`${id}-problem`} role="alert" data-testid="token-add-problem">
          {shown}
        </p>
        <div className="sheet-actions">
          <DashButton variant="tintedGray" size="large" type="button" data-testid="token-add-cancel" disabled={add.isPending} onClick={onClose}>
            {t("tokens.addSheet.cancel")}
          </DashButton>
          <DashButton variant="filledBlue" size="large" type="submit" data-testid="token-add-submit" disabled={!ready}>
            {add.isPending ? t("tokens.addSheet.adding") : t("tokens.addSheet.submit")}
          </DashButton>
        </div>
      </form>
    </Sheet>
  );
}
