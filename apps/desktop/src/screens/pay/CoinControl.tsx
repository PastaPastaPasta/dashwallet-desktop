// Advanced: coin control in Pay (U-03 D7, QT-067…075). Which coins pay (any, fully mixed only,
// or a selection with dash-qt's summary), the fee (a confirmation target or a custom rate) and
// where change goes. Collapsed by default; nothing changes until the user picks something.

import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { errorMessage } from "../../api/backend";
import type { FeePolicy } from "../../api/generated/FeePolicy";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import { useBackend, useFeePolicy, useUtxos } from "../../api/queries";
import { useDebounced } from "../../app/useDebounced";
import { CoinSummary, CoinTable } from "../../components/coins";
import { LoadingState } from "../../components/history";
import { full } from "../../format/amount";
import { useDisplay } from "../../format/display";
import { t as tr, useT } from "../../i18n";
import { DEFAULT_TARGET_BLOCKS, feeMode, outpointOf, type Advanced, type CoinChoice } from "./model";

/** Dash's target block interval: 2.5 minutes. */
const BLOCK_MINUTES = 2.5;

const COIN_CHOICES: { id: CoinChoice; readonly title: string }[] = (["any", "mixed", "selected"] as const).map((id) => ({
  id,
  get title() {
    return tr(`pay.coins.choice.${id}`);
  },
}));

export function targetTitle(blocks: number): string {
  const minutes = blocks * BLOCK_MINUTES;
  const hours = +(minutes / 60).toFixed(1);
  const time = minutes < 60 ? tr("pay.coins.minutes", { minutes, count: minutes }) : tr("pay.coins.hours", { hours, count: hours });
  return tr("pay.coins.target", { time, blocks: String(blocks), count: blocks });
}

/** Why a typed custom rate cannot be used, or `null` when it can. */
function rateProblem(rate: number | null | undefined, policy: FeePolicy, unit: string): string | null {
  if (rate === null || rate === undefined) return tr("pay.coins.rateMissing");
  if (rate < policy.minRelayPerKb) return tr("pay.coins.rateMin", { rate: full(policy.minRelayPerKb, false), unit });
  if (rate > policy.maxCustomPerKb) return tr("pay.coins.rateMax", { rate: full(policy.maxCustomPerKb, false), unit });
  return null;
}

function Coins({ walletId, network, advanced, onChange, payAmount }: Props) {
  const t = useT();
  const b = useBackend();
  const utxos = useUtxos(walletId, true);
  const selected = new Set(advanced.selected);
  const fee = feeMode(advanced);
  const summary = useQuery({
    queryKey: ["coins", walletId, "summary", advanced.selected, payAmount, fee] as const,
    queryFn: () => b.coinSelectionSummary(walletId, advanced.selected.map(outpointOf), payAmount === null ? [] : typeof payAmount === "number" ? (payAmount ? [payAmount] : []) : payAmount, fee!),
    enabled: advanced.selected.length > 0 && !!fee,
  });
  const toggle = (key: string, on: boolean) =>
    onChange({ ...advanced, selected: on ? [...advanced.selected, key] : advanced.selected.filter((k) => k !== key) });
  const shown = useDisplay(network);
  if (utxos.isPending) return <LoadingState testId="coins-loading" text={t("pay.coins.loading")} />;
  if (utxos.isError) return <p className="form-problem">{t("pay.coins.loadFailed", { error: errorMessage(utxos.error) })}</p>;
  if (utxos.data.length === 0) return <p className="placeholder-note">{t("pay.coins.none")}</p>;
  const s = summary.data;
  return (
    <>
      <CoinTable coins={utxos.data} shown={shown} selected={selected} onToggle={toggle} />
      {s && <CoinSummary summary={s} shown={shown} />}
      {s?.insufficientFunds && (
        <p className="form-problem" data-testid="coin-insufficient">
          {t("pay.coins.insufficient")}
        </p>
      )}
    </>
  );
}

function Fee({ advanced, onChange, network }: Props) {
  const t = useT();
  const b = useBackend();
  const policy = useFeePolicy();
  const [text, setText] = useState("");
  const custom = useDebounced(text.trim(), 300);
  const id = useId();
  const parsed = useQuery({ queryKey: ["parseAmount", "dash", custom], queryFn: () => b.parseAmount(custom, "dash"), enabled: custom !== "", staleTime: Infinity });
  const p = policy.data;
  const rate = parsed.data;
  const problem = advanced.fee.kind !== "custom" || custom === "" || parsed.isPending || !p ? null : rateProblem(rate, p, network.unitName);
  // Still typing (`text` ahead of the debounced `custom`) or parsing: the old rate must not be
  // the one Review confirms.
  const settled = custom === text.trim() && !parsed.isPending;
  const good = settled && rate !== null && rate !== undefined && problem === null && custom !== "" ? rate : null;
  // The parsed rate goes up once it settles; `null` holds the payment until it is valid.
  useEffect(() => {
    if (advanced.fee.kind === "custom" && advanced.fee.duffsPerKb !== good) onChange({ ...advanced, fee: { kind: "custom", duffsPerKb: good } });
  }, [advanced, good, onChange]);
  const targets = p?.targets ?? [{ targetBlocks: DEFAULT_TARGET_BLOCKS, duffsPerKb: 0 }];
  return (
    <fieldset className="radio-group" data-testid="fee-choice">
      <legend>{t("pay.coins.fee")}</legend>
      <label className="radio-row">
        <input
          type="radio"
          name={`${id}-fee`}
          checked={advanced.fee.kind === "recommended"}
          onChange={() => onChange({ ...advanced, fee: { kind: "recommended", targetBlocks: DEFAULT_TARGET_BLOCKS } })}
        />
        {t("pay.coins.recommended")}
      </label>
      {advanced.fee.kind === "recommended" && (
        <label className="inline-field">
          {t("pay.coins.targetLabel")}
          <select
            data-testid="fee-target"
            value={advanced.fee.targetBlocks}
            onChange={(e) => onChange({ ...advanced, fee: { kind: "recommended", targetBlocks: Number(e.target.value) } })}
          >
            {targets.map((t) => (
              <option key={t.targetBlocks} value={t.targetBlocks}>
                {targetTitle(t.targetBlocks)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="radio-row">
        <input
          type="radio"
          name={`${id}-fee`}
          data-testid="fee-custom"
          checked={advanced.fee.kind === "custom"}
          onChange={() => onChange({ ...advanced, fee: { kind: "custom", duffsPerKb: good } })}
        />
        {t("pay.coins.custom")}
      </label>
      {advanced.fee.kind === "custom" && (
        <span className="inline-field-column">
          <label className="inline-field" htmlFor={`${id}-rate`}>
            {t("pay.coins.rate", { unit: network.unitName })}
          </label>
          <input
            id={`${id}-rate`}
            data-testid="fee-rate"
            value={text}
            inputMode="decimal"
            placeholder={p ? full(p.minRelayPerKb, false) : ""}
            aria-invalid={!!problem}
            aria-describedby={problem ? `${id}-rate-error` : undefined}
            onChange={(e) => setText(e.target.value)}
          />
          {problem && (
            <span id={`${id}-rate-error`} className="field-error">
              {problem}
            </span>
          )}
        </span>
      )}
    </fieldset>
  );
}

function Change({ advanced, onChange }: Props) {
  const t = useT();
  const id = useId();
  const custom = advanced.changeAddress !== null;
  return (
    <div className="change-choice">
      <label className="checkbox-row">
        <input
          type="checkbox"
          data-testid="change-custom"
          checked={custom}
          onChange={(e) => onChange({ ...advanced, changeAddress: e.target.checked ? "" : null })}
        />
        {t("pay.coins.customChange")}
      </label>
      {custom && (
        <span className="inline-field-column">
          <label className="sr-only" htmlFor={id}>
            {t("pay.coins.changeAddress")}
          </label>
          <input
            id={id}
            data-testid="change-address"
            value={advanced.changeAddress ?? ""}
            placeholder={t("pay.coins.changePlaceholder")}
            spellCheck={false}
            onChange={(e) => onChange({ ...advanced, changeAddress: e.target.value })}
          />
        </span>
      )}
    </div>
  );
}

interface Props {
  walletId: string;
  network: NetworkInfo;
  advanced: Advanced;
  onChange: (a: Advanced) => void;
  /** The amount being paid, duffs, when it parses, or each recipient's (one output each): coin
   * control's summary pays it. */
  payAmount: number | number[] | null;
}

export function CoinControl(props: Props) {
  const t = useT();
  const { advanced, onChange } = props;
  const id = useId();
  // Open from the start when the form came with coins (Coin Selection, U-05 D19); after that the
  // user opens and closes it.
  const [startOpen] = useState(advanced.selected.length > 0);
  return (
    <details className="disclosure card-l1 coin-control" data-testid="pay-advanced" open={startOpen || undefined}>
      <summary>{t("pay.coins.summary")}</summary>
      <div className="coin-control-body">
        <fieldset className="radio-group" data-testid="coin-choice">
          <legend>{t("pay.coins.payWith")}</legend>
          {COIN_CHOICES.map((c) => (
            <label key={c.id} className="radio-row">
              <input
                type="radio"
                name={`${id}-coins`}
                data-testid={`coin-choice-${c.id}`}
                checked={advanced.coins === c.id}
                onChange={() => onChange({ ...advanced, coins: c.id })}
              />
              {c.title}
            </label>
          ))}
        </fieldset>
        {advanced.coins === "selected" && <Coins {...props} />}
        <Fee {...props} />
        <Change {...props} />
      </div>
    </details>
  );
}
