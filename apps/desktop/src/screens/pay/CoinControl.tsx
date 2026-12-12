// Advanced: coin control in Pay (U-03 D7, QT-067…075). Which coins pay (any, fully mixed only,
// or a selection with dash-qt's summary), the fee (a confirmation target or a custom rate) and
// where change goes. Pay's "Advanced" folds it away; nothing changes until the user picks something.
// No choice moves what is around it: the coin list opens as its own sheet, and the fee's and the
// change's fields are always in place, off until their choice is made. A phone shows each of the
// three as a row with its value, opening its own sheet.

import { useEffect, useId, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { errorMessage } from "../../api/backend";
import type { FeePolicy, NetworkInfo } from "../../api/generated/types";
import { useBackend, useFeePolicy, useUtxos } from "../../api/queries";
import { device } from "../../app/device";
import { useCompact } from "../../app/layout";
import { AddressLine } from "../../components/AddressLine";
import { Chevron, ChoiceOnPhone } from "../../components/adaptive";
import { DashButton } from "../../components/basics";
import { Sheet } from "../../components/sheet";
import { useDebounced } from "../../app/useDebounced";
import { CoinSummary, CoinTable } from "../../components/coins";
import { LoadingState } from "../../components/history";
import { full } from "../../format/amount";
import { useDisplay } from "../../format/display";
import { t as tr, useT } from "../../i18n";
import { phoneFee, usePhoneFiat } from "./form";
import { DEFAULT_TARGET_BLOCKS, feeMode, outpointKey, outpointOf, type Advanced, type CoinChoice } from "./model";
import { SelectMenu } from "../../components/SelectMenu";
import { PasteButton } from "../../components/PasteButton";

/** Dash's target block interval: 2.5 minutes. */
const BLOCK_MINUTES = 2.5;

const COIN_CHOICES: { id: CoinChoice; readonly title: string }[] = (["any", "mixed", "selected"] as const).map((id) => ({
  id,
  get title() {
    return tr(`pay.coins.choice.${id}`);
  },
}));

/** How long a confirmation target waits ("15 minutes"). */
function targetTime(blocks: number): string {
  const minutes = blocks * BLOCK_MINUTES;
  const hours = +(minutes / 60).toFixed(1);
  return minutes < 60 ? tr("pay.coins.minutes", { minutes, count: minutes }) : tr("pay.coins.hours", { hours, count: hours });
}

export function targetTitle(blocks: number): string {
  return tr("pay.coins.target", { time: targetTime(blocks), blocks: String(blocks), count: blocks });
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

/** The chosen coins in a few words ("3 coins · 1.20 DASH"), `null` before any is chosen. */
function useChosenCoins(walletId: string, network: NetworkInfo, keys: readonly string[]): string | null {
  const utxos = useUtxos(walletId, keys.length > 0);
  const shown = useDisplay(network);
  if (keys.length === 0 || !utxos.data) return null;
  const chosen = new Set(keys);
  const coins = utxos.data.filter((u) => chosen.has(outpointKey(u.outpoint)));
  if (coins.length === 0) return null;
  const duffs = coins.reduce((sum, u) => sum + u.amount, 0);
  return tr("pay.coins.chosen", { count: coins.length, amount: `${shown.brief(duffs)} ${shown.name}` });
}

/** The coin list as its own sheet, full height on a phone; Done closes it. */
function CoinsSheet(props: Props & { onClose: () => void }) {
  const t = useT();
  return (
    <Sheet title={t("pay.coins.choose")} width="large" testId="coins-sheet" onClose={props.onClose}>
      <div className="coins-sheet-body">
        <Coins {...props} />
      </div>
      <div className="sheet-actions">
        <DashButton variant="filledBlue" size="large" data-testid="coins-done" onClick={props.onClose}>
          {t("pay.coins.done")}
        </DashButton>
      </div>
    </Sheet>
  );
}

function FeeFields({ advanced, onChange, network, onSettled }: Props & { onSettled?: (settled: boolean) => void }) {
  const t = useT();
  const b = useBackend();
  const policy = useFeePolicy();
  // A sheet mounts this anew each time it opens: the rate already chosen comes back.
  const [text, setText] = useState(() => (advanced.fee.kind === "custom" && advanced.fee.duffsPerKb !== null ? full(advanced.fee.duffsPerKb, false) : ""));
  const custom = useDebounced(text.trim(), 300);
  const id = useId();
  const parsed = useQuery({ queryKey: ["parseAmount", "dash", custom], queryFn: () => b.parseAmount(custom, "dash"), enabled: custom !== "", staleTime: Infinity });
  const p = policy.data;
  const rate = parsed.data;
  const isCustom = advanced.fee.kind === "custom";
  const rangeProblem = custom === "" || parsed.isPending || !p ? null : rateProblem(rate, p, network.unitName);
  const problem = isCustom ? rangeProblem : null;
  // Still typing (`text` ahead of the debounced `custom`) or parsing: the old rate must not be
  // the one Review confirms.
  const settled = custom === text.trim() && !parsed.isPending;
  const good = settled && rate !== null && rate !== undefined && rangeProblem === null && custom !== "" ? rate : null;
  // The parsed rate goes up once it settles; `null` holds the payment until it is valid.
  useEffect(() => {
    if (advanced.fee.kind === "custom" && advanced.fee.duffsPerKb !== good) onChange({ ...advanced, fee: { kind: "custom", duffsPerKb: good } });
  }, [advanced, good, onChange]);
  // A phone's Done waits for a rate that can be used.
  useEffect(() => onSettled?.(!isCustom || good !== null), [onSettled, isCustom, good]);
  const targets = p?.targets ?? [{ targetBlocks: DEFAULT_TARGET_BLOCKS, duffsPerKb: 0 }];
  return (
    <fieldset className="radio-group fee-fields" data-testid="fee-choice">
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
      <span className="inline-field fee-fields-detail">
        <span id={`${id}-target`}>{t("pay.coins.targetLabel")}</span>
        <SelectMenu
          label={t("pay.coins.targetLabel")}
          labelledBy={`${id}-target`}
          testId="fee-target"
          disabled={isCustom}
          value={advanced.fee.kind === "recommended" ? advanced.fee.targetBlocks : DEFAULT_TARGET_BLOCKS}
          options={targets.map((c) => ({ value: c.targetBlocks, label: targetTitle(c.targetBlocks) }))}
          onChange={(targetBlocks) => onChange({ ...advanced, fee: { kind: "recommended", targetBlocks } })}
        />
      </span>
      <label className="radio-row">
        <input
          type="radio"
          name={`${id}-fee`}
          data-testid="fee-custom"
          checked={isCustom}
          onChange={() => onChange({ ...advanced, fee: { kind: "custom", duffsPerKb: good } })}
        />
        {t("pay.coins.custom")}
      </label>
      <span className="inline-field-column fee-fields-detail">
        <label className="inline-field" htmlFor={`${id}-rate`}>
          {t("pay.coins.rate", { unit: network.unitName })}
        </label>
        <input
          id={`${id}-rate`}
          data-testid="fee-rate"
          value={text}
          disabled={!isCustom}
          inputMode="decimal"
          placeholder={p ? full(p.minRelayPerKb, false) : ""}
          aria-invalid={!!problem}
          aria-describedby={problem ? `${id}-rate-error` : undefined}
          onChange={(e) => setText(e.target.value)}
        />
        <span className="field-error-slot">
          {problem && (
            <span id={`${id}-rate-error`} className="field-error">
              {problem}
            </span>
          )}
        </span>
      </span>
    </fieldset>
  );
}

function ChangeFields({ advanced, onChange, paste = false }: Props & { paste?: boolean }) {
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
      <span className="inline-field-column change-choice-field">
        <label className="sr-only" htmlFor={id}>
          {t("pay.coins.changeAddress")}
        </label>
        <input
          id={id}
          className="verbatim"
          data-testid="change-address"
          disabled={!custom}
          value={advanced.changeAddress ?? ""}
          placeholder={t("pay.coins.changePlaceholder")}
          spellCheck={false}
          onChange={(e) => onChange({ ...advanced, changeAddress: e.target.value })}
        />
        {paste && (device.info.capabilities.pasteText || device.info.capabilities.pasteButton) && (
          <PasteButton
            className="dash-button dash-button-tintedBlue dash-button-small"
            data-testid="change-paste"
            disabled={!custom}
            onText={(text) => text !== null && onChange({ ...advanced, changeAddress: text })}
          >
            {t("pay.coins.paste")}
          </PasteButton>
        )}
      </span>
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

function CoinChoices(props: Props & { chosen: string | null; onChoose: () => void }) {
  const t = useT();
  const { advanced, onChange, chosen, onChoose } = props;
  const id = useId();
  return (
    <fieldset className="radio-group" data-testid="coin-choice">
      <legend>{t("pay.coins.payWith")}</legend>
      {COIN_CHOICES.map((c) => (
        <span key={c.id} className="coin-choice-row">
          {/* A press on the choice (its dot or its words) opens the coins; arrow keys and the click a
              label passes to its radio (detail 0) only choose (Choose coins opens them). */}
          <label className="radio-row" onClick={(e) => c.id === "selected" && e.detail > 0 && onChoose()}>
            <input
              type="radio"
              name={`${id}-coins`}
              data-testid={`coin-choice-${c.id}`}
              checked={advanced.coins === c.id}
              onChange={() => onChange({ ...advanced, coins: c.id })}
            />
            {c.title}
          </label>
          {c.id === "selected" && (
            <span className="coin-choice-chosen" data-hidden={advanced.coins !== "selected" || undefined}>
              {chosen && <span data-testid="coin-chosen">{chosen}</span>}
              <DashButton variant="tintedGray" size="small" data-testid="coin-choose" disabled={advanced.coins !== "selected"} onClick={onChoose}>
                {t("pay.coins.choose")}
              </DashButton>
            </span>
          )}
        </span>
      ))}
    </fieldset>
  );
}

/** A phone's row of Advanced: the choice's name, its value, a chevron; it opens its sheet. */
function SheetRow({ title, value, testId, onOpen, disabled = false }: { title: string; value: ReactNode; testId: string; onOpen: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      className="settings-row choice-row"
      data-testid={testId}
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={() => {
        device.haptic("selection");
        onOpen();
      }}
    >
      <span className="choice-row-title">{title}</span>
      <span className="choice-row-value">{value}</span>
      <Chevron className="choice-row-chevron" />
    </button>
  );
}

function feeValue(advanced: Advanced, unit: string): string {
  if (advanced.fee.kind === "recommended") return targetTime(advanced.fee.targetBlocks);
  return advanced.fee.duffsPerKb === null ? tr("pay.coins.custom") : tr("pay.coins.feeCustom", { rate: full(advanced.fee.duffsPerKb, false).replace(/\.?0+$/, ""), unit });
}

function PhoneAdvanced(props: Props & { fee: number | null }) {
  const t = useT();
  const { walletId, network, advanced, onChange } = props;
  const shown = useDisplay(network);
  const fiat = usePhoneFiat(true);
  const [open, setOpen] = useState<"coins" | "fee" | "change" | null>(null);
  const [feeSettled, setFeeSettled] = useState(true);
  const chosen = useChosenCoins(walletId, network, advanced.selected);
  const close = () => setOpen(null);
  return (
    <div className="coin-control coin-control-rows" data-testid="pay-advanced">
      <ChoiceOnPhone
        title={t("pay.coins.payWith")}
        choices={COIN_CHOICES.map((c) => ({ value: c.id, label: c.title, testId: `coin-choice-${c.id}` }))}
        current={advanced.coins}
        testId="coin-choice-row"
        onPick={(coins) => {
          onChange({ ...advanced, coins });
          if (coins === "selected") setOpen("coins");
        }}
      >
        {null}
      </ChoiceOnPhone>
      <SheetRow title={t("pay.coins.coinsRow")} value={advanced.coins === "selected" ? (chosen ?? "") : ""} testId="coin-choose" disabled={advanced.coins !== "selected"} onOpen={() => setOpen("coins")} />
      <SheetRow title={t("pay.coins.feeRow")} value={feeValue(advanced, network.unitName)} testId="fee-row" onOpen={() => setOpen("fee")} />
      <SheetRow
        title={t("pay.coins.changeAddress")}
        value={advanced.changeAddress === null ? t("pay.coins.changeAutomatic") : advanced.changeAddress.trim() === "" ? t("pay.coins.custom") : <AddressLine address={advanced.changeAddress.trim()} />}
        testId="change-row"
        onOpen={() => setOpen("change")}
      />
      {open === "coins" && <CoinsSheet {...props} onClose={close} />}
      {open === "fee" && (
        <Sheet title={t("pay.coins.fee")} width="small" testId="fee-sheet" onClose={close}>
          <FeeFields {...props} onSettled={setFeeSettled} />
          <p className="fee-sheet-line" data-testid="fee-sheet-line">
            {props.fee === null ? "" : t("pay.form.networkFee", { amount: phoneFee(props.fee, shown, fiat) })}
          </p>
          <div className="sheet-actions">
            <DashButton variant="filledBlue" size="large" data-testid="fee-done" disabled={!feeSettled} onClick={close}>
              {t("pay.coins.done")}
            </DashButton>
          </div>
        </Sheet>
      )}
      {open === "change" && (
        <Sheet title={t("pay.coins.changeAddress")} width="small" testId="change-sheet" onClose={close}>
          <ChangeFields {...props} paste />
          <div className="sheet-actions">
            <DashButton variant="filledBlue" size="large" data-testid="change-done" onClick={close}>
              {t("pay.coins.done")}
            </DashButton>
          </div>
        </Sheet>
      )}
    </div>
  );
}

function WindowAdvanced(props: Props) {
  const [choosing, setChoosing] = useState(false);
  const chosen = useChosenCoins(props.walletId, props.network, props.advanced.selected);
  return (
    <div className="coin-control" data-testid="pay-advanced">
      <CoinChoices {...props} chosen={chosen} onChoose={() => setChoosing(true)} />
      {choosing && <CoinsSheet {...props} onClose={() => setChoosing(false)} />}
      <FeeFields {...props} />
      <ChangeFields {...props} />
    </div>
  );
}

/** `fee`: what the payment's fee comes to now (duffs), said under a phone's fee choice. */
export function CoinControl(props: Props & { fee?: number | null }) {
  const compact = useCompact();
  return compact ? <PhoneAdvanced {...props} fee={props.fee ?? null} /> : <WindowAdvanced {...props} />;
}
