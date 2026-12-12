import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { NetworkInfo } from "../api/generated/types";
import { errorMessage } from "../api/backend";
import { keys, useBackend, useDroppedNotices } from "../api/queries";
import { navigate, ui, useUi } from "../app/ui";
import { AmountText, DashButton } from "../components/basics";
import { VectorIcon } from "../components/icons/vector";
import { useDisplay } from "../format/display";
import { recipientOf } from "../history/dropped";
import { useT } from "../i18n";

/** Home's one line for payments DashPay Desktop dropped because the Dash they used came from an
 * incoming transaction that was never valid: that they didn't go through, and Details (the payment,
 * or Activity when there are several), which says the rest. The engine lists only those whose coins
 * are back; the × hides them for good. */
export function DroppedNoticeBanner({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const tr = useT();
  const b = useBackend();
  const client = useQueryClient();
  const notices = useDroppedNotices(walletId);
  const display = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const rows = (notices.data ?? []).filter((n) => recipientOf(n) !== null);
  if (rows.length === 0) return null;
  const txids = [...new Set(rows.map((n) => n.txid))];
  // A payment to several payees has a row for each: one notice names them all, with its total.
  const one = txids.length === 1 ? { txid: txids[0], amount: rows.reduce((sum, n) => sum + n.amount, 0) } : null;
  const amount = (duffs: number) => <AmountText text={discreet ? display.masked() : display.exact(duffs, false)} unitName={display.name} glyph={false} />;
  const dismiss = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await b.dismissDroppedNotices(walletId, txids);
      await client.invalidateQueries({ queryKey: keys.droppedNotices(walletId) });
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="protocol-advisory-banner is-line card-l1" data-testid="dropped-notice" aria-label={tr("activity.status.droppedLabel")}>
      <svg className="protocol-advisory-icon" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" />
        <path d="M10 6v5M10 13.5v.5" />
      </svg>
      <div className="protocol-advisory-body" role="status">
        <p className="protocol-advisory-text" data-testid="dropped-notice-text">
          {one
            ? tr.rich("activity.invalidSource.line", { amount: amount(one.amount) })
            : tr("activity.invalidSource.lineSeveral", { count: txids.length })}
        </p>
        {problem && (
          <p className="field-error" role="alert" data-testid="dropped-notice-error">
            {problem}
          </p>
        )}
      </div>
      <div className="protocol-advisory-actions">
        <DashButton
          variant="tintedBlue"
          size="small"
          data-testid="dropped-notice-details"
          onClick={() => (one ? ui.set({ detail: one.txid }) : navigate("activity"))}
        >
          {tr("activity.invalidSource.details")}
        </DashButton>
        <button type="button" className="notice-dismiss" data-testid="dropped-notice-dismiss" aria-label={tr("activity.invalidSource.dismiss")} disabled={busy} onClick={() => void dismiss()}>
          <VectorIcon name="close" size={16} />
        </button>
      </div>
    </section>
  );
}
