// "Mix an amount" (coinjoin/mixAmount.ts): the amount form shared by
// Transfer (Dash wallet → Mixing) and the CoinJoin page. The bounds
// are said plainly under the amount before anything starts; Start
// mixing sets the target to cover the amount and starts the mixer,
// after the first-use explainer when the wallet has not seen it.

import { useId, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { NetworkInfo } from "../../api/generated/types";
import { keys, useBackend } from "../../api/queries";
import { useUi } from "../../app/ui";
import { ActionBar } from "../../components/ActionBar";
import { AmountInput, useKeepsKeypad } from "../../components/AmountInput";
import { DashButton } from "../../components/basics";
import { fieldAmount, useDisplay } from "../../format/display";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { MIX_AMOUNT_COPY, mixAmountCheck, mixAmountMax, otherWalletsMixing, type MixAmountFlow } from "../../coinjoin/mixAmount";
import { useCoinJoinLimits, useCoinJoinSettings, useCoinJoinStatus } from "../../coinjoin/queries";
import { TRANSFER_COPY as T } from "../../transfer/model";
import { CoinJoinExplainer, markExplainerSeen, useExplainerSeen } from "./CoinJoinExplainer";

const DUFFS_PER_DASH = 100_000_000;

export function MixAmountForm({
  flow: model,
  walletId,
  network,
  coreDuffs,
  pending = 0,
  intro,
  onStarted,
  onCancel,
  level,
  idleAction,
  keepIdleAction = false,
  idleNote,
  caveat,
}: {
  flow: MixAmountFlow;
  walletId: string;
  network: NetworkInfo;
  /** The spendable Core figure the amount is bounded by; `null` while it is not read. */
  coreDuffs: number | null;
  pending?: number;
  intro?: string;
  onStarted?: () => void;
  onCancel?: () => void;
  /** The mixing level, chosen before Start (the CoinJoin page). */
  level?: ReactNode;
  /** The page's own action (Start, Stop, Try again), shown in Start's place while no amount is
   * typed, so the page has one primary button. Told whether an amount's Start is running. */
  idleAction?: (busy: boolean) => ReactNode;
  /** Keep the page's action beside Start even with an amount typed (Stop, while mixing). */
  keepIdleAction?: boolean;
  /** Under the page's action while it stands in for Start (what an empty Start does). */
  idleNote?: ReactNode;
  /** One line under the button: what stops mixing, when it applies. */
  caveat?: ReactNode;
}) {
  const tr = useT();
  const b = useBackend();
  const flow = useModel(model);
  const client = useQueryClient();
  const shown = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  const fmt = (duffs: number) => (discreet ? shown.masked() : `${shown.exact(duffs)} ${shown.name}`);
  const id = useId();
  // Max fills the amount without closing the keypad under it.
  const keepsKeypad = useKeepsKeypad();
  const coinjoin = useCoinJoinStatus(walletId).data;
  const settings = useCoinJoinSettings().data;
  const limits = useCoinJoinLimits().data;
  // A hint only: Start reads it again before anything changes, so an old or failed read never holds Start.
  const otherMixers = useQuery({ queryKey: [...keys.coinjoinOthersMixing, walletId], queryFn: () => otherWalletsMixing(b, walletId), staleTime: 0, refetchOnMount: "always" });
  const others = otherMixers.data ?? false;
  const seen = useExplainerSeen(walletId);
  const [explaining, setExplaining] = useState(false);
  const startButton = useRef<HTMLButtonElement>(null);
  const text = flow.text.trim();
  const most = coreDuffs !== null && coinjoin && settings && limits && !otherMixers.isPending
    ? mixAmountMax(coreDuffs, coinjoin, settings, limits, others)
    : null;
  const [maxProblem, setMaxProblem] = useState<string | null>(null);
  const fillMax = () => {
    if (most === null || coreDuffs === null || !coinjoin || !settings || !limits) return;
    const result = mixAmountCheck(most, coreDuffs, coinjoin, settings, limits, fmt, others);
    if ("ok" in result) {
      setMaxProblem(null);
      flow.setText(fieldAmount(shown, most), true);
    } else {
      setMaxProblem(result.text);
    }
  };
  // Max's figure is what the mixer can take from Core: in discreet mode it shows masked until it is typed over.
  const mask = shown.masked();
  const hidden = discreet && flow.text !== "" && flow.maxText === flow.text;
  const parsed = useQuery({ queryKey: ["parseAmount", shown.unit, text], queryFn: () => b.parseAmount(text, shown.unit), enabled: text !== "", staleTime: Infinity });
  const amount = text === "" ? null : parsed.isPending ? undefined : typeof parsed.data === "number" && parsed.data > 0 ? parsed.data : null;
  const check = amount != null && coinjoin && settings && limits && coreDuffs !== null ? mixAmountCheck(amount, coreDuffs, coinjoin, settings, limits, fmt, others, pending) : null;
  const plan = check && "ok" in check ? check.ok : null;
  const problem = maxProblem ?? (text !== "" && amount === null ? T.invalidAmount : check && !("ok" in check) ? check.text : flow.problem);
  const ready = amount != null && plan !== null && !flow.busy && maxProblem === null;
  const line =
    problem ??
    (flow.started && coinjoin?.state !== "idle"
      ? MIX_AMOUNT_COPY.started
      : plan
        ? `${MIX_AMOUNT_COPY.targetLine(fmt(plan.targetDash * DUFFS_PER_DASH))} ${MIX_AMOUNT_COPY.maxCore(fmt(plan.maxCoreDuffs))}`
        : most === null
          ? T.loading
          : "");
  const start = () => {
    if (!ready || amount == null || coreDuffs === null) return;
    void flow.start(amount, coreDuffs, fmt).then(async (ok) => {
      await client.invalidateQueries({ queryKey: keys.coinjoinAll });
      if (ok && flow.started) onStarted?.();
    });
  };
  const showStart = !idleAction || text !== "" || flow.busy;
  const Actions = onCancel ? PlainActions : ActionBar;
  return (
    <div className="topup-form">
    <form
      id={`${id}-form`}
      className="mix-amount-fields"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        if (seen) start();
        else setExplaining(true);
      }}
    >
      {explaining && (
        <CoinJoinExplainer
          returnFocus={() => startButton.current}
          onClose={() => {
            markExplainerSeen(walletId);
            setExplaining(false);
          }}
          onStart={() => {
            markExplainerSeen(walletId);
            setExplaining(false);
            start();
          }}
        />
      )}
      {intro && (
        <p className="sheet-text" data-testid="mix-amount-intro">
          {intro}
        </p>
      )}
      <div className="transfer-amount-row">
        <label className="form-field">
          {tr("transfer.amountIn", { unit: shown.name })}
          <AmountInput
            data-testid="mix-amount-amount"
            data-autofocus
            placeholder={shown.placeholder}
            value={hidden ? mask : flow.text}
            disabled={flow.busy}
            aria-invalid={problem !== null}
            aria-describedby={`${id}-line`}
            onFocus={(e) => hidden && e.target.select()}
            onValue={(next) => {
              setMaxProblem(null);
              flow.setText(hidden ? next.split(mask).join("") : next);
            }}
          />
        </label>
        {!discreet && (
          <DashButton {...keepsKeypad} variant="tintedBlue" size="medium" data-testid="mix-amount-max" disabled={flow.busy || most === null || coreDuffs === 0} why={most === null ? T.loading : null} whyId={problem ? `${id}-loading` : `${id}-line`} onClick={fillMax}>
            {T.max}
          </DashButton>
        )}
      </div>
      <p className={problem ? "form-problem" : "field-hint"} id={`${id}-line`} role="status" data-testid="mix-amount-line">
        {line}
      </p>
      {problem && most === null && (
        <span className="sr-only" id={`${id}-loading`}>
          {T.loading}
        </span>
      )}
    </form>
      {/* Outside the form, so Enter on a level never submits it; Start submits it by `form`. */}
      {level}
      {/* On the CoinJoin page (no Cancel) the start or stop pins above the tab bar on a phone. */}
      <Actions className="sheet-actions">
        {onCancel && (
          <DashButton variant="tintedGray" size="large" type="button" data-testid="mix-amount-cancel" disabled={flow.busy} onClick={onCancel}>
            {T.cancel}
          </DashButton>
        )}
        {idleAction && (keepIdleAction || !showStart) && idleAction(flow.busy)}
        {showStart && (
          <DashButton ref={startButton} variant="filledBlue" size="large" type="submit" form={`${id}-form`} data-testid="mix-amount-start" disabled={!ready} why={problem ?? (amount == null ? T.why.amount : null)} whyId={problem ? `${id}-line` : undefined}>
            {MIX_AMOUNT_COPY.start}
          </DashButton>
        )}
      </Actions>
      {!showStart && idleNote}
      {caveat}
    </div>
  );
}

function PlainActions({ className, children }: { className: string; children: ReactNode }) {
  return <div className={className}>{children}</div>;
}
