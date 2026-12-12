// Transaction detail sheet (UX-SPEC §4.9, C23 medium): iOS TxDetail header with the dash-qt
// facts (research 02 §4.6), the label editor, and Abandon / Resend where they apply (U-03 D15). With prices
// (MP-01), what the payment was worth when first seen (its stamp, rates-engine §6) and its value now.

import { DetailsSheet } from "../components/DetailsSheet";
import { SelectMenu } from "../components/SelectMenu";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage, hasCode, isAppError } from "../api/backend";
import type { NetworkKind, NetworkInfo, TaxCategoryName, TxCounterparty, TxDetailExtrasInfo, TxDetails, TxRow, TxStatusInfo, WalletSummary, TxFiat } from "../api/generated/types";
import { keys, useBackend, useDexOrders, usePlatformActivity, useTxDetail, useTxDetailExtras } from "../api/queries";
import { creditsToDuffs } from "../api/pending";
import { useRestoredGate } from "../api/restoreGate";
import { navigate, ui, useUi } from "../app/ui";
import { device } from "../app/device";
import { useCompact } from "../app/layout";
import { AmountText, DashButton, Icon } from "../components/basics";
import { CompactOnly } from "../components/adaptive";
import type { UsedIcon } from "../components/icons";
import { LoadingState } from "../components/history";
import { Sheet } from "../components/sheet";
import { CopyValue, DetailRow } from "../components/detail";
import { findContact, subtitle } from "../contacts/model";
import { AssetIcon } from "../dex/AssetIcon";
import { dexOrderRowTitle, dexOrdersByTxid, dexOrderSummary, normalizeDexTxid } from "../dex/link";
import { droppedLine, invalidSourceDetail, recipientOf } from "../history/dropped";
import { isPlatformFund, platformFundId } from "../history/sourceRows";
import { recordUnreadableText, unreadableWallet } from "../history/recordUnreadable";
import { contactListQuery, useContactsOwner } from "../contacts/queries";
import { importLegacyNotes, legacyNote, noteFits, forgetLegacyNote, MAX_NOTE_CHARS } from "../history/notes";
import { defaultTaxClass, TAX_CATEGORIES, taxClassTitle, txNotesKey, useTxNotes } from "../history/taxCategory";
import { FiatLine, timeText, useFiat } from "../fiat/rates";
import { useDisplay } from "../format/display";
import { heroDigits } from "../format/homeBalance";
import { t, useT } from "../i18n";
import { explorerUrl } from "../format/explorer";
import { fiatText } from "../format/fiat";
import { Avatar } from "./contacts/Avatar";
import { contactLetters, contactName, detailDate, detailWhat, detailWho, isProblem, rowDate, shortAddress, shownAmount, txIcon } from "../format/tx";
import { currentPage } from "../app/currentPage";

const confirmationsText = (n: number) => `${n} ${n === 1 ? "confirmation" : "confirmations"}`;

/** Plain-language status for the detail sheet; dash-qt's raw string stays in engine/CSV data. The
 * engine keeps `instantLocked` set once a block confirms the transaction, so only an unconfirmed
 * row reads as InstantSend (the activity row's word for it). A count of confirmations is technical
 * and stays in the folded details. */
export function statusText(s: TxStatusInfo): string {
  if (s.dropped) return t("activity.status.droppedLabel");
  switch (s.kind) {
    case "abandoned":
      return "Abandoned";
    case "conflicted":
      return "Conflicted";
    case "notAccepted":
      return "Not accepted";
    case "unconfirmed":
      return s.instantLocked ? "InstantSend" : "Waiting for confirmation";
    case "immature":
      return "Maturing";
    case "confirming":
    case "confirmed":
      return "Confirmed";
  }
}

/** Opens the transaction on Insight in the system browser. The app builds the URL from its own
 * network; this only asks, and only when this network has a page. A failure stays on the sheet. */
function ExplorerButton({ txid, kind, row = false }: { txid: string; kind: NetworkKind; row?: boolean }) {
  const backend = useBackend();
  const [problem, setProblem] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  if (!explorerUrl(kind, txid)) return null;
  const open = () => {
    setProblem(null);
    setOpening(true);
    void backend
      .openTxInExplorer(txid)
      .catch(() => setProblem("Could not open the explorer."))
      .finally(() => setOpening(false));
  };
  const label = opening ? "Opening the explorer…" : "View in explorer";
  return (
    <>
      {row ? (
        <button type="button" className="tx-detail-link" data-testid="tx-detail-explorer-row" disabled={opening} onClick={open}>
          {label}
          <Chevron />
        </button>
      ) : (
        <button type="button" className="tx-detail-explorer" data-testid="tx-detail-explorer" disabled={opening} onClick={open}>
          {label}
        </button>
      )}
      {problem && (
        <p className="field-error" role="alert" data-testid={row ? "tx-detail-explorer-row-error" : "tx-detail-explorer-error"}>
          {problem}
        </p>
      )}
    </>
  );
}

function Chevron() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="tx-detail-link-chevron">
      <path d="M6 3.5 10.5 8 6 12.5" />
    </svg>
  );
}

/** A phone's links under the facts: the explorer and the OS share sheet, each a row. A window keeps
 * the explorer link under the amount and has no share sheet. */
function DetailLinks({ txid, kind }: { txid: string; kind: NetworkKind }) {
  const t = useT();
  const url = explorerUrl(kind, txid);
  const canShare = device.info.capabilities.share;
  if (!url && !canShare) return null;
  return (
    <ul className="compact-only tx-detail-links card-l1" role="list" data-testid="tx-detail-links">
      {url && (
        <li>
          <ExplorerButton txid={txid} kind={kind} row />
        </li>
      )}
      {canShare && (
        <li>
          <button
            type="button"
            className="tx-detail-link"
            data-testid="tx-detail-share"
            onClick={() => void device.share({ title: t("activity.detail.shareTitle"), text: txid, url: url ?? undefined })}
          >
            {t("activity.detail.share")}
            <Chevron />
          </button>
        </li>
      )}
    </ul>
  );
}

/** The confirmation count, for the folded details. Nothing while there are none, so the sheet
 * never says "0" or "unconfirmed". */
export function confirmationDetail(s: TxStatusInfo): string | null {
  if (s.kind !== "confirming" && s.kind !== "confirmed" && s.kind !== "immature") return null;
  if (s.confirmations === 0) return s.kind === "immature" && s.maturesIn !== null ? `Available in ${s.maturesIn} more blocks` : null;
  const conf = confirmationsText(s.confirmations);
  return s.kind === "immature" && s.maturesIn !== null ? `${conf}, available in ${s.maturesIn} more blocks` : conf;
}

const STAMP_SOURCE = { ctx: "rates.ctx.com", bitPayDashCentral: "BitPay and DashCentral" } as const;

/** "$12.34 when received": the amount at the price it was first seen with, in that price's own
 * currency; nothing when it has no stamp. */
function FiatThen({ stamp, duffs, sent, internal, locale }: { stamp: TxFiat; duffs: number; sent: boolean; internal: boolean; locale: string | undefined }) {
  const text = fiatText(duffs, stamp.price, stamp.currency, locale);
  if (text === null) return null;
  const when = internal ? "at the time" : sent ? "when sent" : "when received";
  const date = new Date(stamp.rateAt * 1000).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
  return (
    <span className="tx-detail-fiat-then" data-testid="tx-detail-fiat-then" title={`Price from ${date}, ${timeText(stamp.rateAt, locale)}, from ${STAMP_SOURCE[stamp.source]}`}>
      {text} {when}
    </span>
  );
}

/** The transaction's label (QT-093): saved on Save, cleared when empty. */
function LabelEditor({ walletId, txid, label }: { walletId: string; txid: string; label: string | null }) {
  const t = useT();
  const b = useBackend();
  // A phone edits in place: the field saves when it loses focus or on Done, with no Save button.
  const inPlace = useCompact();
  const client = useQueryClient();
  const id = useId();
  // What is typed, over the stored label: a label saved as the sheet closed reads back when it reopens.
  const [draft, setText] = useState<string | null>(null);
  const text = draft ?? label ?? "";
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const changed = text.trim() !== (label ?? "");
  // A phone's sheet can close (back, Escape) with no blur: what was typed is saved then.
  const pending = useRef<(() => void) | null>(null);
  pending.current = inPlace && changed && !busy ? () => void save() : null;
  useEffect(() => () => pending.current?.(), []);
  const save = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await b.setTxLabel(walletId, txid, text.trim() || null);
      await client.invalidateQueries({ queryKey: keys.historyAll(walletId) });
      await client.invalidateQueries({ queryKey: keys.txDetail(walletId, txid) });
      device.haptic("success");
    } catch (e) {
      setProblem(errorMessage(e));
      device.haptic("error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="tx-notes-field"
      data-testid="tx-detail-label"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed && !busy) void save();
      }}
    >
      {/* A phone has one note on a transaction: this label (Activity's title, search, exports). */}
      <label htmlFor={id}>{inPlace ? t("activity.label.note") : t("activity.label.title")}</label>
      <input
        id={id}
        data-testid="tx-label-input"
        value={text}
        autoComplete="off"
        enterKeyHint="done"
        placeholder={inPlace ? t("activity.label.notePlaceholder") : t("activity.label.placeholder")}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => inPlace && changed && !busy && void save()}
      />
      <DashButton type="submit" variant="tintedBlue" size="small" data-testid="tx-label-save" disabled={!changed || busy}>
        {t("activity.label.save")}
      </DashButton>
      {problem && (
        <span className="field-error" role="alert">
          {problem}
        </span>
      )}
    </form>
  );
}

/** The private note, kept in the wallet's store and its backups. A note the web view still holds
 * from an earlier version moves in as the sheet opens (history/notes.ts), never over a stored one. */
function NoteEditor({ walletId, txid }: { walletId: string; txid: string }) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const id = useId();
  const inPlace = useCompact();
  const notes = useTxNotes(walletId);
  const stored = notes.data?.get(txid)?.note ?? "";
  const [legacy, setLegacy] = useState(() => legacyNote(walletId, txid));
  const [draft, setDraft] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const loaded = notes.data !== undefined;
  const legacyMoves = legacy !== null && !stored && noteFits(legacy);
  // A note the wallet will not take stays on this device: shown as it is, never written over.
  const earlier = loaded && legacy?.trim() && legacy !== stored && !legacyMoves ? legacy : null;
  const text = draft ?? (loaded ? stored || (legacyMoves ? legacy : "") : "");
  useEffect(() => {
    if (!loaded || !legacyMoves) return;
    void importLegacyNotes(b, walletId, () => Promise.resolve(true), txid)
      .then(() => client.invalidateQueries({ queryKey: txNotesKey(walletId) }))
      .catch(() => undefined);
  }, [b, client, walletId, txid, loaded, legacyMoves]);
  const changed = loaded && text.trim() !== stored;
  const canSave = changed && state !== "saving";
  const persist = (value: string) =>
    b.setTxNote(walletId, txid, value.trim() || null).then(() => client.invalidateQueries({ queryKey: txNotesKey(walletId) }));
  const save = async (value: string) => {
    setState("saving");
    try {
      await persist(value);
      setDraft((d) => (d === value ? null : d));
      setState("saved");
      device.haptic("success");
    } catch {
      setState("failed");
      device.haptic("error");
    }
  };
  // A phone's sheet can close (back, Escape) with no blur: what was typed is saved then.
  const pending = useRef<(() => void) | null>(null);
  pending.current = inPlace && canSave ? () => void persist(text).catch(() => undefined) : null;
  useEffect(() => () => pending.current?.(), []);
  // A phone edits one note, the label; a private note already written shows here as it is.
  if (inPlace) {
    if (!text.trim()) return null;
    return (
      <div className="tx-notes-field" data-testid="tx-detail-note">
        <span className="tx-notes-head">{t("activity.note.title")}</span>
        <p className="tx-note-readonly" data-testid="tx-note-text">
          {text}
        </p>
      </div>
    );
  }
  return (
    <form
      className="tx-notes-field"
      data-testid="tx-detail-note"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) void save(text);
      }}
    >
      <span className="tx-notes-head">
        <label htmlFor={id}>{t("activity.note.title")}</label>
        {state === "saved" && !changed && (
          <span className="placeholder-note" role="status" data-testid="tx-note-saved">
            {t("activity.note.saved")}
          </span>
        )}
      </span>
      <textarea
        id={id}
        data-testid="tx-note-input"
        value={text}
        disabled={!loaded}
        maxLength={MAX_NOTE_CHARS}
        placeholder={t("activity.note.placeholder")}
        rows={3}
        onChange={(e) => {
          setDraft(e.target.value);
          setState("idle");
        }}
        onBlur={() => {
          if (inPlace && canSave) void save(text);
        }}
      />
      <DashButton type="submit" variant="tintedBlue" size="small" data-testid="tx-note-save" disabled={!canSave}>
        {t("activity.note.save")}
      </DashButton>
      {(state === "failed" || notes.isError) && (
        <span className="field-error" role="alert" data-testid="tx-note-error">
          {t("activity.note.failed")}
        </span>
      )}
      {earlier !== null && (
        <div className="tx-note-earlier" data-testid="tx-note-earlier">
          <span className="tx-notes-head">{t("activity.note.earlier")}</span>
          <p className="tx-note-earlier-text">{earlier}</p>
          <DashButton
            type="button"
            variant="tintedGray"
            size="small"
            data-testid="tx-note-earlier-remove"
            onClick={() => {
              forgetLegacyNote(walletId, txid);
              setLegacy(null);
            }}
          >
            {t("activity.note.removeEarlier")}
          </DashButton>
        </div>
      )}
    </form>
  );
}

/** The tax category: Automatic follows what the transaction did (history/taxCategory.ts); a choice is
 * kept with the private note. */
function TaxCategoryField({ walletId, txid, row }: { walletId: string; txid: string; row: Pick<TxRow, "txType" | "amount"> }) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const id = useId();
  const notes = useTxNotes(walletId);
  const chosen = notes.data?.get(txid)?.category ?? null;
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState(false);
  const pick = async (value: string) => {
    const category = value === "" ? null : (value as TaxCategoryName);
    setBusy(true);
    setProblem(false);
    try {
      await b.setTxTaxCategory(walletId, txid, category);
      await client.invalidateQueries({ queryKey: txNotesKey(walletId) });
      device.haptic("selection");
    } catch {
      setProblem(true);
      device.haptic("error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="tx-notes-field tx-tax-field" data-testid="tx-detail-tax">
      <label id={id}>{t("activity.tax.title")}</label>
      <SelectMenu<string>
        className="tx-tax-menu"
        testId="tx-tax-select"
        label={t("activity.tax.title")}
        labelledBy={id}
        align="end"
        value={chosen ?? ""}
        disabled={busy || notes.data === undefined}
        onChange={(v) => void pick(v)}
        options={[
          { value: "", label: t("activity.tax.automatic", { category: taxClassTitle(defaultTaxClass(row)) }), testId: "tx-tax-select-automatic" },
          ...TAX_CATEGORIES.map((c) => ({ value: c, label: taxClassTitle(c) })),
        ]}
      />
      {problem && (
        <span className="field-error" role="alert">
          {t("activity.tax.failed")}
        </span>
      )}
    </div>
  );
}

/** The abandon confirmation. Whether the wallet spent inputs decides it (`totalDebit`, the engine's
 * `from_me`), not the amount's sign: a payment to yourself nets only the fee but spends this wallet's
 * coins. An unknown debit takes the spending text. A debit of none with an input whose coin the
 * engine holds no record of (`inputsUnresolved`) may still be a payment sent from this wallet on
 * another device, so it says what sending it again would do. */
export function abandonQuestion(x: Pick<TxDetailExtrasInfo, "totalDebit" | "inputsUnresolved">): string {
  if (x.totalDebit !== 0) return t("activity.abandon.spending");
  return x.inputsUnresolved ? t("activity.abandon.unknownInputs") : t("activity.abandon.notSpending");
}

/** MG's line above the abandon confirm while the payment still holds its hold from before a restore
 * (Q92 H2); abandoning ends the hold, so a later confirm shows none. */
export const abandonHint = (x: TxDetailExtrasInfo): string | null => (x.restoreHeld ? t("activity.abandon.restoredHint") : null);

/** What the sheet offers for one action the engine says applies: the action, nothing, the action
 * disabled while RESTORED is not known yet (`undefined`), or, while the restored wallet data is still
 * being checked, the money gate's refusal in its place. */
export function actionOffer(applies: boolean, walletRestored: boolean | undefined): "offer" | "waiting" | "gated" | "none" {
  if (!applies) return "none";
  if (walletRestored === undefined) return "waiting";
  return walletRestored ? "gated" : "offer";
}

/** What a failed Abandon or Resend says: the engine's message, but the steps of a `rescanFirst`
 * refusal, why a `settledDescendant` or `platformFunding` one can't be abandoned, which open wallet (of `wallets`)
 * a `recordUnreadable` one names, and that an Abandon refused while the wallet catches up can be
 * tried once it has, from the catalog. */
export function actionProblem(e: unknown, what: "abandon" | "resend", wallets: readonly WalletSummary[] = []): string {
  const unreadable = unreadableWallet(e);
  if (unreadable !== undefined) return recordUnreadableText(unreadable, wallets);
  if (what === "abandon" && hasCode(e, "rescan_in_progress")) return t("activity.abandon.catchingUp");
  if (isAppError(e) && e.data?.kind === "txAction") {
    if (e.data.refusal === "rescanFirst") return t("activity.abandon.rescanFirst");
    if (e.data.refusal === "settledDescendant") return t("activity.abandon.settledChild");
    if (e.data.refusal === "platformFunding") return t("activity.abandon.platformFunding");
    if (e.data.refusal === "restored") return t("activity.abandon.restoredGate");
  }
  return errorMessage(e);
}

/** Whether the engine withholds an output of this transaction: it, or a payment it was built on,
 * may never confirm, so its coin is pending (`coins.pendingUnproven`). */
export const withholds = (x: Pick<TxDetailExtrasInfo, "withheldOutputs"> | undefined): boolean => (x?.withheldOutputs.length ?? 0) > 0;

/** The pending coin's line, under the status, while the engine withholds it. */
export function PendingUnprovenLine({ x }: { x: Pick<TxDetailExtrasInfo, "withheldOutputs"> | undefined }) {
  if (!withholds(x)) return null;
  return (
    <p className="tx-detail-dropped" data-testid="tx-detail-pending-unproven">
      {t("coins.pendingUnproven")}
    </p>
  );
}

/** Abandon's hint on a payment whose coin is pending, while Abandon is offered. */
export function UnprovenAbandonHint({ x }: { x: Pick<TxDetailExtrasInfo, "withheldOutputs" | "canAbandon"> }) {
  if (!x.canAbandon || !withholds(x)) return null;
  return (
    <p className="tx-actions-question" data-testid="tx-abandon-unproven-hint">
      {t("activity.abandon.unprovenParentHint")}
    </p>
  );
}

/** An abandoned payment's line while the engine's rescan checks a coin it spent before giving it
 * back; it goes when the engine reports the check done. */
export function CheckingSpentCoinsLine({ x }: { x: Pick<TxDetailExtrasInfo, "abandoned" | "checkingSpentCoins"> | undefined }) {
  if (!x?.abandoned || !x.checkingSpentCoins) return null;
  return (
    <p className="tx-detail-dropped" data-testid="tx-detail-checking-spent-coins">
      {t("activity.abandon.checkingSpentCoins")}
    </p>
  );
}

function CoinLines({ walletId, txid }: { walletId: string; txid: string }) {
  const x = useTxDetailExtras(walletId, txid).data;
  return (
    <>
      <PendingUnprovenLine x={x} />
      <CheckingSpentCoinsLine x={x} />
    </>
  );
}

/** Abandon and Resend (QT-091), shown only when the engine says they apply. */
export function Actions({ walletId, txid, problem = false }: { walletId: string; txid: string; problem?: boolean }) {
  const b = useBackend();
  const client = useQueryClient();
  const extras = useTxDetailExtras(walletId, txid);
  const [confirming, setConfirming] = useState<"abandon" | "sweep" | null>(null);
  const [note, setNote] = useState<{ text: string; problem: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const x = extras.data;
  const walletRestored = useRestoredGate();
  const compact = useCompact();
  // A phone does not offer Abandon on money coming in that is simply on its way (live, nothing of
  // this wallet's spent, nothing held back): dropping it is not something a person does there. A
  // payment that failed, is held, or left the network keeps it, as a window always does.
  const arriving = x !== undefined && x.totalDebit === 0 && x.net > 0 && !problem && !withholds(x) && x.inMempool !== false;
  const abandon = actionOffer(!!x?.canAbandon && !(compact && arriving), walletRestored);
  const resend = actionOffer(!!x?.canResend, walletRestored);
  useEffect(() => {
    if (confirming === "abandon" && abandon !== "offer") setConfirming(null);
    if (confirming === "sweep" && (resend !== "offer" || !x?.abandoned)) setConfirming(null);
  }, [abandon, resend, x?.abandoned, confirming]);
  const shown = (a: typeof abandon) => a === "offer" || a === "waiting";
  const can = shown(abandon) || shown(resend);
  const gated = abandon === "gated" || resend === "gated";
  // After an abandon the actions go, but its note stays.
  if (!x || (!can && !gated && !note)) return null;
  const run = async (what: "abandon" | "resend") => {
    setBusy(true);
    setNote(null);
    const restartingSweep = what === "resend" && x.abandoned;
    try {
      if (what === "abandon") await b.abandonTransaction(walletId, txid);
      else await b.resendTransaction(walletId, txid);
      setNote({ text: what === "abandon" ? "The transaction was abandoned." : "The transaction was sent to the network again.", problem: false });
      setConfirming(null);
      await client.invalidateQueries({ queryKey: keys.txDetailAll(walletId) });
      await client.invalidateQueries({ queryKey: keys.historyAll(walletId) });
    } catch (e) {
      const wallets = await b.listWallets().catch(() => []);
      if (what === "abandon" && hasCode(e, "rescan_in_progress")) setConfirming(null);
      if (restartingSweep) {
        setConfirming(null);
        await client.invalidateQueries({ queryKey: keys.txDetailAll(walletId) });
        await client.invalidateQueries({ queryKey: keys.historyAll(walletId) });
      }
      const pending = restartingSweep && hasCode(e, "send.broadcast_unknown");
      setNote({ text: pending ? t("activity.abandon.sweepResendUnknown") : actionProblem(e, what, wallets), problem: !pending });
    } finally {
      setBusy(false);
    }
  };
  const hint = abandonHint(x);
  return (
    <section className="tx-actions" aria-label="Actions" data-testid="tx-detail-actions">
      {gated && (
        <p className="placeholder-note" role="status" data-testid="tx-restored-gate">
          {abandon === "gated" ? t("activity.abandon.restoredGate") : t("storeUpgrade.restore.banner")}
        </p>
      )}
      {x.abandoned && shown(resend) && confirming !== "sweep" && (
        <p className="placeholder-note" data-testid="tx-sweep-resend-hint">
          {t("activity.abandon.sweepResendHint")}
        </p>
      )}
      {!confirming && <UnprovenAbandonHint x={x} />}
      {confirming === "sweep" && resend === "offer" ? (
        <>
          <p className="tx-actions-question" data-testid="tx-sweep-resend-question">
            {t("activity.abandon.sweepResendQuestion")}
          </p>
          <div className="sheet-actions">
            <DashButton variant="tintedGray" size="large" disabled={busy} onClick={() => setConfirming(null)}>
              {t("activity.abandon.sweepResendCancel")}
            </DashButton>
            <DashButton variant="tintedBlue" size="large" data-testid="tx-sweep-resend-confirm" disabled={busy} onClick={() => void run("resend")}>
              {t("activity.abandon.sweepResendConfirm")}
            </DashButton>
          </div>
        </>
      ) : confirming === "abandon" && abandon === "offer" ? (
        <>
          {hint && (
            <p className="tx-actions-question" data-testid="tx-abandon-restored-hint">
              {hint}
            </p>
          )}
          <p className="tx-actions-question">
            {abandonQuestion(x)}
          </p>
          <div className="sheet-actions">
            <DashButton variant="tintedGray" size="large" disabled={busy} onClick={() => setConfirming(null)}>
              Keep it
            </DashButton>
            <DashButton variant="plainRed" size="large" data-testid="tx-abandon-confirm" disabled={busy} onClick={() => void run("abandon")}>
              Abandon transaction
            </DashButton>
          </div>
        </>
      ) : (
        can && (
          <div className="sheet-actions">
            {shown(resend) && (
              <DashButton variant="tintedBlue" size="large" data-testid="tx-resend" disabled={busy || resend === "waiting"} onClick={() => (x.abandoned ? setConfirming("sweep") : void run("resend"))}>
                Resend
              </DashButton>
            )}
            {shown(abandon) && (
              <DashButton variant="plainRed" size="large" data-testid="tx-abandon" disabled={busy || abandon === "waiting"} onClick={() => setConfirming("abandon")}>
                Abandon transaction
              </DashButton>
            )}
          </div>
        )
      )}
      {note && (
        <p className={note.problem ? "form-problem" : "placeholder-note"} role={note.problem ? "alert" : "status"} data-testid="tx-action-note">
          {note.text}
        </p>
      )}
    </section>
  );
}

/** Whether the main identity's Contacts lists `contact` (DP3-07 D4), in any section, from the
 * query Contacts' unfiltered list reads: only then does its pane open on it. */
function useListed(walletId: string, contact: string): boolean {
  const b = useBackend();
  const { owner } = useContactsOwner(walletId);
  const identity = owner.kind === "identity" ? owner.identity : null;
  const sort = useUi((s) => s.contactSort);
  const list = useQuery({ ...contactListQuery(b, walletId, identity ?? "", sort, ""), enabled: identity !== null });
  return identity !== null && findContact(list.data, contact) !== null;
}

/** Where focus goes once View contact closed the sheet, whose opener left with its page (D4): the
 * contact's row, else the Contacts heading. */
function contactsFocus(): HTMLElement | null {
  const page = currentPage();
  const row = page?.querySelector<HTMLElement>('[aria-current="true"]');
  if (row) return row;
  const heading = page?.querySelector<HTMLElement>("h1") ?? null;
  if (heading && !heading.hasAttribute("tabindex")) heading.tabIndex = -1;
  return heading;
}

/** The DashPay contact of the record the sheet shows (DP3-02 D24): its avatar, name and
 * `@username` (D6), and View contact, which opens its pane, when Contacts lists it (D4). */
function ContactFact({
  walletId,
  counterparty: c,
  name,
  sent,
  onView,
}: {
  walletId: string;
  counterparty: TxCounterparty;
  name: string;
  sent: boolean;
  onView: () => void;
}) {
  const listed = useListed(walletId, c.identity);
  const sub = subtitle({ alias: null, displayName: c.displayName, username: c.username, contact: c.identity });
  const letters = contactLetters(c);
  return (
    <DetailRow label={sent ? "Sent to contact" : "Received from contact"} testId="tx-detail-contact">
      <span className="tx-detail-contact">
        {letters !== null && <Avatar letters={letters} identity={c.identity} />}
        <span className="tx-detail-contact-names">
          <span className="tx-detail-contact-name">{name}</span>
          {sub && <span className="contact-row-username">{sub}</span>}
        </span>
        {listed && (
          <DashButton
            variant="tintedBlue"
            size="small"
            data-testid="tx-detail-view-contact"
            onClick={() => {
              onView();
              navigate("contacts", { contact: c.identity, addContact: null, contactPrefill: null });
            }}
          >
            View contact
          </DashButton>
        )}
      </span>
    </DetailRow>
  );
}

/** `text` split as Home's balance draws it, the smaller decimals without trailing zeros. */
function phoneDigits(text: string): { major: string; minor: string } {
  const { major, minor } = heroDigits(text);
  return { major, minor: minor.replace(/0+$/, "") };
}

function Body({ d, network, walletId, onViewContact }: { d: TxDetails; network: NetworkInfo; walletId: string; onViewContact: () => void }) {
  const t = useT();
  const backend = useBackend();
  const row = d.rows[0];
  const fundId = row && platformFundId(row);
  const platform = usePlatformActivity(walletId, !!fundId);
  const fund = fundId ? platform.data?.find((record) => record.id === fundId && isPlatformFund(record)) : undefined;
  const pendingFund = fund?.state === "pending" && !isProblem(d.status) && !d.status.dropped;
  const amount = d.rows.reduce((sum, r) => sum + r.amount, 0);
  const dexOrdersQuery = useDexOrders(walletId, network.kind === "mainnet");
  const dexOrders = useMemo(() => dexOrdersByTxid(dexOrdersQuery.data), [dexOrdersQuery.data]);
  const dexOrder = dexOrders.get(normalizeDexTxid(d.txid));
  const icon = row ? txIcon(row.txType, d.status, amount) : "received";
  const headerIcon: UsedIcon = icon === "error" ? "txDetailError" : fund ? "txInternalTransfer" : amount < 0 ? "txDetailSent" : "txDetailReceived";
  const date = rowDate(d);
  // The row's address; else, received: our own output, sent: the first output that is not ours.
  const counterparty =
    row?.address ?? d.outputs.find((o) => (amount >= 0 ? o.isMine : !o.isMine) && !o.isChange)?.address ?? null;
  const shown = shownAmount(amount, fund ? "platformTransfer" : row?.txType ?? "other");
  const own = d.outputs.some((o) => o.isMine && o.address === counterparty);
  const display = useDisplay(network);
  const compact = useCompact();
  const unit = display.name;
  // The DashPay contact of the record whose title and address the sheet shows (DP3-02 D24).
  const contact = contactName(row?.counterparty);
  const what = fund && !isProblem(d.status) && !d.status.dropped
    ? t(fund.state === "done" ? "transfer.outcome.movedToPlatform" : "transfer.routeNames.coreToPlatform")
    : dexOrder ? dexOrderRowTitle(dexOrder) : row ? detailWhat({ ...row, amount }) : "Transaction";
  const who = row ? detailWho({ ...row, address: counterparty }) : null;
  const sub =
    contact && who === contact && row?.counterparty
      ? subtitle({ alias: null, displayName: row.counterparty.displayName, username: row.counterparty.username, contact: row.counterparty.identity })
      : null;
  const fiat = useFiat();
  const discreet = useUi((s) => s.discreet);
  const now = discreet ? null : fiat.text(shown.duffs);
  // A stamp is history, shown while prices are on, today's price or not; off hides every value.
  const stamp = !discreet && fiat.view && fiat.view.state.kind !== "off" ? row?.fiatThen : undefined;
  const recipient = row ? recipientOf({ ...row, address: counterparty }) : null;
  // A phone draws the decimals past the second smaller, as Home's balance, and leaves off trailing zeros.
  const exact = display.full(shown.duffs, shown.signed);
  const digits = compact ? phoneDigits(exact) : { major: exact, minor: "" };
  return (
    <>
      <div className="tx-detail-summary" data-testid="tx-detail-summary" data-direction={amount < 0 ? "sent" : isProblem(d.status) ? undefined : "received"}>
        {dexOrder && !isProblem(d.status) ? <AssetIcon symbol={dexOrder.symbol} chain={dexOrder.chain} size={46} /> : <Icon id={headerIcon} size={50} />}
        <div className="tx-detail-heading">
          <h3 className="tx-detail-title" title={what} data-testid="tx-detail-title">
            {what}
          </h3>
          {who && who !== what && (
            <p className="tx-detail-who" title={sub ? `${who} ${sub}` : who} data-address={(counterparty !== null && (who === counterparty || who === shortAddress(counterparty))) || undefined} data-testid="tx-detail-who">
              <span className="tx-detail-who-name">{who}</span>
              {sub && <span className="tx-detail-who-user"> {sub}</span>}
            </p>
          )}
        </div>
        <AmountText className="tx-detail-amount" testId="tx-detail-amount" text={digits.major} minor={digits.minor} unitName={unit} glyphFactor={0.8} />
        <CompactOnly>
          <FiatLine fiat={fiat} duffs={shown.duffs} hidden={discreet} className="tx-detail-fiat" testId="tx-detail-fiat" />
        </CompactOnly>
        <div className="tx-detail-status">
          {stamp && <FiatThen stamp={stamp} duffs={shown.duffs} sent={amount < 0} internal={!shown.signed} locale={backend.locale} />}
          {date && (
            <span className="tx-detail-date" data-testid="tx-detail-when">
              {detailDate(date, backend.locale)}
            </span>
          )}
          <span className={isProblem(d.status) ? "tx-detail-state is-problem" : "tx-detail-state"} data-state={d.status.dropped ? "dropped" : d.status.kind} data-testid="tx-detail-status">
            {pendingFund ? t("activity.sourceDetail.status.pending") : statusText(d.status)}
          </span>
        </div>
        {d.status.dropped && (
          <p className="tx-detail-dropped" data-testid="tx-detail-dropped">
            {invalidSourceDetail(d.status.dropped) && recipient && amount < 0
              ? t("activity.invalidSource.detail", { recipient })
              : droppedLine(d.status.dropped)}
          </p>
        )}
        <CoinLines walletId={walletId} txid={d.txid} />
        <ExplorerButton txid={d.txid} kind={network.kind} />
      </div>
      <dl className="detail-list card-l1" data-testid="tx-detail-facts">
        {pendingFund && <DetailRow label={t("transfer.pools.core")}>{statusText(d.status)}</DetailRow>}
        {fund?.state === "done" && (
          <DetailRow label={t("transfer.pools.platform")} testId="tx-detail-platform-credit">
            <AmountText text={`${fund.estimated ? "≈ " : ""}${display.full(creditsToDuffs(fund.credits))}`} unitName={unit} glyph={false} />
          </DetailRow>
        )}
        {fund?.address && (
          <DetailRow label={t("activity.sourceDetail.platformAddress")}>
            <CopyValue value={fund.address} action={t("activity.sourceDetail.copyAddress")} mono truncate />
          </DetailRow>
        )}
        {dexOrder && (
          <DetailRow label={t("dex.history.rowLabel")} testId="tx-detail-swap">
            <span className="tx-detail-contact">
              <AssetIcon symbol={dexOrder.symbol} chain={dexOrder.chain} size={24} />
              <span className="tx-detail-contact-names">
                <span className="tx-detail-contact-name">{dexOrderSummary(dexOrder)}</span>
                <span className="contact-row-username">
                  {dexOrder.provider === "near" ? t("dex.route.near") : t("dex.route.maya")} · {t(`dex.order.status.${dexOrder.status}`)}
                </span>
              </span>
              <DashButton
                variant="tintedBlue"
                size="small"
                data-testid="tx-detail-view-swap"
                onClick={() => navigate("swap", { dexOrderId: dexOrder.id })}
              >
                {t("dex.history.viewSwap")}
              </DashButton>
            </span>
          </DetailRow>
        )}
        {contact && row?.counterparty && <ContactFact walletId={walletId} counterparty={row.counterparty} name={contact} sent={amount < 0} onView={onViewContact} />}
        {counterparty && (
          <DetailRow label={amount < 0 ? t("activity.detail.to") : t("activity.detail.receivedWith")}>
            <CopyValue value={counterparty} label="address" truncate />
            {/* Money in comes to an own address anyway: a phone says it only for a payment to yourself. */}
            {own && !(compact && amount >= 0) && <span className="detail-note">{` ${t("activity.detail.ownAddress")}`}</span>}
          </DetailRow>
        )}
        {now !== null && (
          <DetailRow label="Value now" testId="tx-detail-value-now">
            <FiatLine fiat={fiat} duffs={shown.duffs} testId="tx-detail-value-now-text" />
          </DetailRow>
        )}
        {d.message && <DetailRow label="Message">{d.message}</DetailRow>}
      </dl>
      <div className="tx-notes card-l1">
        <LabelEditor key={`label-${d.txid}`} walletId={walletId} txid={d.txid} label={d.label} />
        {row && <TaxCategoryField key={`tax-${d.txid}`} walletId={walletId} txid={d.txid} row={{ txType: row.txType, amount }} />}
        <NoteEditor key={`note-${d.txid}`} walletId={walletId} txid={d.txid} />
      </div>
      <DetailLinks txid={d.txid} kind={network.kind} />
      {!compact && <Actions key={`actions-${d.txid}`} walletId={walletId} txid={d.txid} />}
      <DetailsSheet label="Details" testId="tx-detail-technical" className="card-l1">
        <TxTechnical d={d} network={network} walletId={walletId} />
      </DetailsSheet>
    </>
  );
}

/** What a transaction's Details sheet holds: the fee, confirmations, block, id, size, the raw
 * transaction, inputs and outputs, and on a phone Abandon and Resend. */
export function TxTechnical({ d, network, walletId }: { d: TxDetails; network: NetworkInfo; walletId: string }) {
  const t = useT();
  const backend = useBackend();
  const display = useDisplay(network);
  const compact = useCompact();
  const unit = display.name;
  const confirmations = confirmationDetail(d.status);
  return (
    <>
        <dl className="detail-list">
          {d.fee !== null && (
            <DetailRow label="Network fee">
              <AmountText text={display.full(d.fee)} unitName={unit} glyph={false} />
            </DetailRow>
          )}
          {confirmations && <DetailRow label="Confirmations">{confirmations}</DetailRow>}
          {d.blockHeight !== null && <DetailRow label="Block">{d.blockHeight.toLocaleString(backend.locale)}</DetailRow>}
          <DetailRow label="Transaction ID" testId="tx-detail-txid">
            <CopyValue value={d.txid} label="transaction ID" mono truncate />
          </DetailRow>
          <DetailRow label="Size">{`${d.sizeBytes} bytes`}</DetailRow>
          {d.rawHex && (
            <DetailRow label={t("activity.detail.rawTransaction")} testId="tx-detail-raw">
              <CopyValue value={d.rawHex} action={t("activity.detail.copyRawTransaction")} mono line />
            </DetailRow>
          )}
        </dl>
        <p className="io-heading">Inputs ({d.inputs.length})</p>
        <ul role="list" className="io-list" data-testid="tx-detail-inputs">
          {d.inputs.map((i) => (
            <li key={`${i.previousTxid}:${i.previousVout}`} className="io-row">
              <span className="mono io-ref">
                <CopyValue value={i.previousTxid} suffix={`:${i.previousVout}`} label="transaction ID" mono truncate />
              </span>
              <span>{i.address ? <CopyValue value={i.address} label="address" truncate /> : "—"}</span>
              {i.amount !== null ? <AmountText text={display.full(i.amount)} unitName={unit} glyph={false} /> : <span title="Not a wallet input">—</span>}
            </li>
          ))}
        </ul>
        <p className="io-heading">Outputs ({d.outputs.length})</p>
        <ul role="list" className="io-list" data-testid="tx-detail-outputs">
          {d.outputs.map((o) => (
            <li key={o.vout} className="io-row">
              <span className="mono io-ref">#{o.vout}</span>
              <span>
                {o.address ? <CopyValue value={o.address} label="address" truncate /> : "—"}
                {o.isChange ? " (change)" : o.isMine ? ` ${t("activity.detail.ownAddress")}` : ""}
              </span>
              <AmountText text={display.full(o.amount)} unitName={unit} glyph={false} />
            </li>
          ))}
        </ul>
        {/* A phone keeps Abandon and Resend with the technical details, not as a headline row. */}
        {compact && <Actions key={`actions-${d.txid}`} walletId={walletId} txid={d.txid} problem={isProblem(d.status)} />}
    </>
  );
}

export function TxDetailSheet({ walletId, txid, network }: { walletId: string; txid: string; network: NetworkInfo }) {
  const detail = useTxDetail(walletId, txid);
  // View contact closed the sheet: its opener (a row) went with the page (D4).
  const viewed = useRef(false);
  return (
    <Sheet
      title="Transaction details"
      width="medium"
      testId="tx-detail"
      onClose={() => ui.set({ detail: null })}
      returnFocus={() => (viewed.current ? contactsFocus() : null)}
    >
      {detail.data ? (
        <Body d={detail.data} network={network} walletId={walletId} onViewContact={() => (viewed.current = true)} />
      ) : detail.isError ? (
        <p role="alert">{errorMessage(detail.error)}</p>
      ) : (
        <LoadingState testId="tx-detail-loading" text="Loading transaction" />
      )}
    </Sheet>
  );
}
