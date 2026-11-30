// "Mix an amount" (coinjoin/mixAmount.ts): the amount form shared by
// Transfer (Dash wallet → Mixing) and the CoinJoin page. The bounds
// are said plainly under the amount before anything starts; Start
// mixing raises the target to cover the amount and starts the mixer.

import { useId } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import { keys, useBackend } from "../../api/queries";
import { useUi } from "../../app/ui";
import { DashButton } from "../../components/basics";
import { useDisplay } from "../../format/display";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { MIX_AMOUNT_COPY, mixAmountCheck, mixAmountFor } from "../../coinjoin/mixAmount";
import { useCoinJoinLimits, useCoinJoinSettings, useCoinJoinStatus } from "../../coinjoin/queries";
import { TRANSFER_COPY as T } from "../../transfer/model";

const DUFFS_PER_DASH = 100_000_000;

export function MixAmountForm({
  walletId,
  network,
  coreDuffs,
  intro,
  onStarted,
  onCancel,
}: {
  walletId: string;
  network: NetworkInfo;
  /** The spendable Core figure the amount is bounded by; `null` while it is not read. */
  coreDuffs: number | null;
  intro: string;
  onStarted?: () => void;
  onCancel?: () => void;
}) {
  const tr = useT();
  const b = useBackend();
  const flow = useModel(mixAmountFor(b, walletId));
  const client = useQueryClient();
  const shown = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  const fmt = (duffs: number) => (discreet ? shown.masked() : `${shown.full(duffs)} ${shown.name}`);
  const id = useId();
  const coinjoin = useCoinJoinStatus(walletId).data;
  const settings = useCoinJoinSettings().data;
  const limits = useCoinJoinLimits().data;
  const text = flow.text.trim();
  const parsed = useQuery({ queryKey: ["parseAmount", shown.unit, text], queryFn: () => b.parseAmount(text, shown.unit), enabled: text !== "", staleTime: Infinity });
  const amount = text === "" ? null : parsed.isPending ? undefined : typeof parsed.data === "number" && parsed.data > 0 ? parsed.data : null;
  const check = amount != null && coinjoin && settings && limits && coreDuffs !== null ? mixAmountCheck(amount, coreDuffs, coinjoin, settings, limits, fmt) : null;
  const plan = check && "ok" in check ? check.ok : null;
  const problem = text !== "" && amount === null ? T.invalidAmount : check && !("ok" in check) ? check.text : flow.problem;
  const ready = amount != null && plan !== null && !flow.busy;
  const line =
    problem ??
    (flow.started
      ? MIX_AMOUNT_COPY.started
      : plan && settings
        ? [MIX_AMOUNT_COPY.targetLine(fmt(plan.targetDash * DUFFS_PER_DASH)), ...(plan.roundedUpDuffs > 0 && plan.targetDash > settings.targetAmountDash ? [MIX_AMOUNT_COPY.wholeDash(fmt(plan.targetDash * DUFFS_PER_DASH))] : [])].join(" ")
        : "");
  return (
    <form
      className="topup-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || amount == null || coreDuffs === null) return;
        void flow.start(amount, coreDuffs, fmt).then(async (ok) => {
          await client.invalidateQueries({ queryKey: keys.coinjoinAll });
          if (ok) onStarted?.();
        });
      }}
    >
      <p className="sheet-text" data-testid="mix-amount-intro">
        {intro}
      </p>
      <div className="transfer-amount-row">
        <label className="form-field">
          {tr("transfer.amountIn", { unit: shown.name })}
          <input
            data-testid="mix-amount-amount"
            data-autofocus
            inputMode="decimal"
            placeholder={shown.placeholder}
            value={flow.text}
            disabled={flow.busy}
            aria-invalid={problem !== null}
            aria-describedby={`${id}-line`}
            onChange={(e) => flow.setText(e.target.value)}
          />
        </label>
        {!discreet && (
          <DashButton variant="tintedBlue" size="medium" data-testid="mix-amount-max" disabled={flow.busy || !coreDuffs} why={coreDuffs === null ? T.loading : null} onClick={() => coreDuffs && flow.setText(shown.full(coreDuffs))}>
            {T.max}
          </DashButton>
        )}
      </div>
      <p className={problem ? "form-problem" : "field-hint"} id={`${id}-line`} role="status" data-testid="mix-amount-line">
        {line}
      </p>
      <div className="sheet-actions">
        {onCancel && (
          <DashButton variant="tintedGray" size="large" type="button" data-testid="mix-amount-cancel" onClick={onCancel}>
            {T.cancel}
          </DashButton>
        )}
        <DashButton variant="filledBlue" size="large" type="submit" data-testid="mix-amount-start" disabled={!ready} why={problem ?? (amount == null ? T.why.amount : null)} whyId={problem ? `${id}-line` : undefined}>
          {MIX_AMOUNT_COPY.start}
        </DashButton>
      </div>
    </form>
  );
}
