import { useEffect, useId, useMemo, useRef, useState, type Ref } from "react";
import { AmountInput, useKeepsKeypad } from "../../components/AmountInput";
import { isAppError } from "../../api/backend";
import type { DexAsset, DexCatalog } from "../../api/generated/types";
import { useBackend, useSellEstimate } from "../../api/queries";
import { useDebounced } from "../../app/useDebounced";
import { DashButton } from "../../components/basics";
import { ENTRY_TEXT } from "../../fiat/entryText";
import { useFiat } from "../../fiat/rates";
import { fieldAmount, type Display } from "../../format/display";
import { minorUnits } from "../../format/fiat";
import { useT } from "../../i18n";
import { dashStringToDuffs } from "../../dex/amount";
import { quoteSellMax, sellMaxError } from "../../dex/max";
import { pendingShortfall } from "../../format/spendable";
import {
  buildExternalPricing,
  duffsToUnitInput,
  fiatAmountToDuffs,
  formatExternalAvailable,
  formatExternalSecondary,
  parseAssetAmount,
  parseDisplayUnitAmount,
  type ExternalPricing,
  type ExternalUnit,
} from "./externalAmount";
import { SETTLE_MS } from "./form";
import { availableLabel, DEFAULT_ADVANCED } from "./model";

interface ExternalAmountEntry {
  unit: ExternalUnit;
  activeUnitLabel: string;
  value: string;
  shownError: string | null;
  pricing: ExternalPricing;
  fiatReady: boolean;
  assetReady: boolean;
  fiatDisabledReason: string | null;
  assetDisabledReason: string | null;
  placeholder: string;
  secondary: string | null;
  availableText: string | null;
  pendingText: string | null;
  maxError: string | null;
  maxDisabled: boolean;
  selectUnit: (next: ExternalUnit) => void;
  onChange: (text: string) => void;
  onMax: () => void;
}

export interface ExternalPayAmount extends ExternalAmountEntry {
  duffs: number | null;
  normalizedAssetAmount: string | null;
  max: boolean;
  error: string | null;
  waitingForPrice: boolean;
}

type Spend = { duffs: number; mode: "round" | "floor" };

export function useDenominationSwitch() {
  const [original, setOriginal] = useState<Spend | { target: string } | null>(null);
  return {
    reset: () => setOriginal(null),
    toAsset(spend: Spend | null, estimate: string) {
      setOriginal(spend);
      return original && "target" in original ? original.target : estimate;
    },
    toSpend(target: string) {
      setOriginal(target ? { target } : null);
      return original && "duffs" in original ? original : null;
    },
  };
}

export function useExternalUnits({
  unit, shown, pricing, assetReady, available, pending, discreet, catalogPending, isMainnet,
}: {
  unit: ExternalUnit;
  shown: Display;
  pricing: ExternalPricing;
  assetReady: boolean;
  available: number | undefined;
  pending: number;
  discreet: boolean;
  catalogPending: boolean;
  isMainnet: boolean;
}) {
  const t = useT();
  const { locale } = useBackend();
  const fiatReady = pricing.fiatPrice !== null;
  const activeUnitLabel = unit === "dash" ? shown.name : unit === "fiat" ? pricing.fiatCurrency : pricing.assetSymbol;
  const placeholder = unit === "dash"
    ? shown.placeholder
    : unit === "fiat"
      ? (minorUnits(pricing.fiatCurrency) === 0 ? "0" : "0.00")
      : (pricing.assetDecimals === 0 ? "0" : "0.00");

  const fiatDisabledReason = fiatReady
    ? null
    : discreet
      ? t("pay.external.hiddenDiscreet")
      : catalogPending && isMainnet
        ? t("pay.external.loadingPrice", { unit: pricing.fiatCurrency })
        : t("pay.external.priceUnavailable", { unit: pricing.fiatCurrency });

  const assetDisabledReason = assetReady
    ? null
    : !isMainnet
      ? t("pay.external.mainnetOnly")
      : catalogPending
        ? t("pay.external.loadingPrice", { unit: pricing.assetSymbol })
        : t("dex.sell.inputOnly");

  const availableText = available !== undefined
    ? t("pay.external.available", {
      label: availableLabel(DEFAULT_ADVANCED.coins),
      amount: formatExternalAvailable(available, unit, shown, pricing, locale),
    })
    : null;

  return {
    unit, activeUnitLabel, pricing, fiatReady, assetReady, fiatDisabledReason, assetDisabledReason, placeholder, availableText,
    pendingText: pending > 0 ? t("common.pendingAmount", { amount: shown.withUnit(pending) }) : null,
  };
}

export function useExternalPayAmount({
  walletId,
  externalKey,
  initialExternalAmount,
  carryDashText,
  shown,
  catalog,
  catalogPending,
  asset,
  assetId,
  assetSymbol,
  isMainnet,
  discreet,
  available,
  maxBudget,
  address,
  pending,
}: {
  walletId: string;
  externalKey: string | null;
  initialExternalAmount: string | null;
  carryDashText: string;
  shown: Display;
  catalog: DexCatalog | undefined;
  catalogPending: boolean;
  asset: DexAsset | null;
  assetId: string;
  assetSymbol: string;
  isMainnet: boolean;
  discreet: boolean;
  available: number | undefined;
  maxBudget: number | null;
  address: string | null;
  pending: number;
}): ExternalPayAmount {
  const t = useT();
  const b = useBackend();
  const fiat = useFiat();
  const pricing = buildExternalPricing({ fiat, catalog, asset, assetSymbol, discreet });

  const fiatReady = pricing.fiatPrice !== null;
  const assetReady = isMainnet && !!asset?.nearAssetId && !asset.halted;

  const assetKey = assetId || assetSymbol;
  const [prevKey, setPrevKey] = useState<string | null>(externalKey);
  const [prevAssetKey, setPrevAssetKey] = useState<string>(assetKey);
  const [prevFiatCurrency, setPrevFiatCurrency] = useState<string>(pricing.fiatCurrency);
  const [unit, setUnit] = useState<ExternalUnit>(() => (initialExternalAmount ? "asset" : "dash"));
  const [text, setText] = useState<string>(() => initialExternalAmount ?? carryDashText);
  const [pinned, setPinned] = useState<Spend | null>(null);
  const switcher = useDenominationSwitch();
  const [maxError, setMaxError] = useState<string | null>(null);

  const maxScope = useMemo(() => ({ walletId, externalKey, assetKey, isMainnet, maxBudget }), [walletId, externalKey, assetKey, isMainnet, maxBudget]);
  const activeMaxScope = useRef(maxScope);
  activeMaxScope.current = maxScope;
  const maxSeqRef = useRef(0);
  const lastValidDuffsRef = useRef<number | null>(null);

  if (prevKey !== externalKey) {
    switcher.reset();
    setPrevKey(externalKey);
    setPrevAssetKey(assetKey);
    setPrevFiatCurrency(pricing.fiatCurrency);
    if (externalKey === null) {
      setUnit("dash");
      setText("");
      setPinned(null);
      setMaxError(null);
    } else if (initialExternalAmount) {
      setUnit("asset");
      setText(initialExternalAmount);
      setPinned(null);
      setMaxError(null);
    } else {
      setUnit("dash");
      setText(carryDashText);
      setPinned(null);
      setMaxError(null);
    }
  } else if (prevAssetKey !== assetKey) {
    switcher.reset();
    setPrevAssetKey(assetKey);
    setMaxError(null);
    if (pinned?.mode === "floor" || (unit === "asset" && pinned === null)) {
      setPinned(null);
      setText("");
    }
  } else if (prevFiatCurrency !== pricing.fiatCurrency) {
    setPrevFiatCurrency(pricing.fiatCurrency);
    if (unit === "fiat" && pinned === null) {
      setText("");
      setMaxError(null);
    }
  }

  useEffect(() => {
    maxSeqRef.current += 1;
    lastValidDuffsRef.current = null;
  }, [externalKey]);

  const value = pinned !== null ? duffsToUnitInput(pinned.duffs, unit, shown, pricing, pinned.mode) : text;

  let duffs: number | null = null;
  let error: string | null = null;
  let typingPrefix = false;
  let waitingForPrice = false;
  let normalizedAssetAmount: string | null = null;

  if (pinned !== null) {
    // Guard against blank input submitting non-zero duffs when a tiny amount rounds/floors to "".
    duffs = value !== "" ? pinned.duffs : null;
  } else if (unit === "dash") {
    const parsed = parseDisplayUnitAmount(text, shown.unit);
    if (parsed.kind === "ok") duffs = parsed.duffs;
    else if (parsed.kind === "zero") {
      error = t("pay.error.invalidAmount");
      typingPrefix = true;
    } else if (parsed.kind === "invalid") {
      error = shown.invalidAmount;
      typingPrefix = text.trim() === ".";
    }
  } else if (unit === "fiat") {
    if (!pricing.fiatPrice) {
      waitingForPrice = catalogPending && isMainnet && !discreet;
    } else {
      const parsed = fiatAmountToDuffs(text, pricing.fiatPrice, pricing.fiatCurrency);
      if (parsed.kind === "ok") duffs = parsed.duffs;
      else if (parsed.kind === "zero") {
        error = t("pay.error.invalidAmount");
        typingPrefix = true;
      } else if (parsed.kind === "tooSmall") error = t("pay.external.amountTooSmall");
      else if (parsed.kind === "invalid") {
        error = ENTRY_TEXT.invalid(pricing.fiatCurrency);
        typingPrefix = text.trim() === ".";
      } else if (parsed.kind === "tooLarge") error = ENTRY_TEXT.tooLarge;
    }
  } else {
    const parsed = parseAssetAmount(value, pricing.assetDecimals);
    if (parsed.kind === "zero") {
      error = t("pay.error.invalidAmount");
      typingPrefix = true;
    } else if (parsed.kind === "invalid") {
      error = t("pay.external.invalidAssetAmount", { symbol: pricing.assetSymbol });
      typingPrefix = text.trim() === ".";
    } else if (parsed.kind === "ok") {
      normalizedAssetAmount = parsed.normalized;
    }
  }

  const settledTarget = useDebounced(normalizedAssetAmount, SETTLE_MS);
  const target = externalKey && assetReady && settledTarget === normalizedAssetAmount ? settledTarget : null;
  const dryAddress = asset?.exampleAddress ? null : address;
  const quote = useSellEstimate(walletId, asset?.id, target, dryAddress, true);
  if (normalizedAssetAmount !== null) {
    if (target && quote.isSuccess && !quote.isFetching) duffs = dashStringToDuffs(quote.data.fromAmount);
    if (!assetReady && !catalogPending) error = t("dex.sell.inputOnly");
    else if (quote.isError) error = isAppError(quote.error) ? quote.error.message : t("dex.sell.quoteError");
    else if (target && quote.isSuccess && !quote.isFetching && duffs === null) error = t("dex.sell.quoteError");
    else if (duffs === null) waitingForPrice = true;
  }

  useEffect(() => {
    if (duffs !== null && duffs > 0) lastValidDuffsRef.current = duffs;
    else if (text.trim() === "" && pinned === null) lastValidDuffsRef.current = null;
  }, [duffs, text, pinned]);

  useEffect(() => {
    if (externalKey === null) return;
    if (unit === "fiat" && !catalogPending && !fiatReady) {
      setUnit("dash");
      if (pinned === null) {
        const preserved = lastValidDuffsRef.current;
        setText(preserved !== null && preserved > 0 ? fieldAmount(shown, preserved) : "");
      }
    } else if (pinned !== null && value === "" && unit !== "dash") {
      setUnit("dash");
    }
  }, [externalKey, unit, catalogPending, fiatReady, pinned, value, shown]);

  const settledText = useDebounced(text.trim(), SETTLE_MS);
  const shownError = error && (!typingPrefix || settledText === text.trim()) ? error : null;

  const selectUnit = (next: ExternalUnit) => {
    if (next === unit) return;
    if (next === "fiat" && !fiatReady) return;
    if (next === "asset" && !assetReady) return;
    maxSeqRef.current += 1;
    setMaxError(null);
    const spend: Spend | null = duffs === null ? null : { duffs, mode: pinned?.mode ?? "round" };
    if (next === "asset") {
      const estimate = spend ? duffsToUnitInput(spend.duffs, next, shown, pricing, spend.mode) : "";
      setText(switcher.toAsset(spend, estimate));
      setPinned(null);
    } else {
      const nextSpend = unit === "asset" ? switcher.toSpend(normalizedAssetAmount ?? "") ?? spend : spend;
      const visible = nextSpend && duffsToUnitInput(nextSpend.duffs, next, shown, pricing, nextSpend.mode);
      setPinned(visible ? nextSpend : null);
      if (!visible) setText("");
    }
    setUnit(next);
  };

  const onChange = (next: string) => {
    maxSeqRef.current += 1;
    switcher.reset();
    setMaxError(null);
    setPinned(null);
    setText(next);
  };

  const onMax = async () => {
    setMaxError(null);
    if (!asset || !address || !isMainnet) return;
    const seq = ++maxSeqRef.current;
    try {
      const quote = await quoteSellMax(b, walletId, asset, address, null, maxBudget);
      if (activeMaxScope.current !== maxScope || maxSeqRef.current !== seq) return;
      const usable = quote ? dashStringToDuffs(quote.fromAmount) : null;
      if (usable !== null) {
        switcher.reset();
        const formatted = duffsToUnitInput(usable, unit, shown, pricing, "floor");
        if (unit === "asset" || formatted === "") setUnit("dash");
        setPinned({ duffs: usable, mode: "floor" });
      } else {
        setMaxError(pendingShortfall(1, 0, pending, shown.withUnit) ?? t("common.noSpendable"));
      }
    } catch (e) {
      if (activeMaxScope.current !== maxScope || maxSeqRef.current !== seq) return;
      setMaxError(sellMaxError(e, shown.withUnit));
    }
  };

  const secondary = formatExternalSecondary(duffs, unit, shown, pricing, b.locale);
  const units = useExternalUnits({ unit, shown, pricing, assetReady, available, pending, discreet, catalogPending, isMainnet });
  return {
    ...units,
    value,
    duffs,
    normalizedAssetAmount,
    max: pinned?.mode === "floor",
    error,
    shownError,
    waitingForPrice,
    secondary,
    maxError,
    maxDisabled: !asset || asset.halted || !address || !isMainnet,
    selectUnit,
    onChange,
    onMax,
  };
}

export function ExternalAmountFields({
  shown,
  amount,
  inputRef,
  prefix = "pay",
  maxPending,
}: {
  shown: Display;
  amount: ExternalAmountEntry;
  inputRef?: Ref<HTMLInputElement>;
  prefix?: "pay" | "dex-sell";
  maxPending?: boolean;
}) {
  const t = useT();
  const id = useId();
  // Max fills the amount without closing the keypad under it.
  const keepsKeypad = useKeepsKeypad();
  const fieldError = amount.maxError ?? amount.shownError;
  const described = fieldError ? `${id}-error` : amount.availableText ? `${id}-hint` : undefined;

  return (
    <div className="form-field">
      <div className="pay-external-amount-head">
        <label htmlFor={id}>{t("pay.form.amount", { unit: amount.activeUnitLabel })}</label>
        <div
          className="segmented pay-unit-segmented"
          role="group"
          aria-label={t("pay.external.denomination")}
          data-testid={`${prefix}-external-unit`}
        >
          <button
            type="button"
            className="segment"
            aria-pressed={amount.unit === "dash"}
            data-testid={`${prefix}-unit-dash`}
            onClick={() => amount.selectUnit("dash")}
          >
            {shown.name}
          </button>
          <button
            type="button"
            className="segment"
            aria-pressed={amount.unit === "fiat"}
            disabled={!amount.fiatReady}
            title={amount.fiatDisabledReason ?? undefined}
            data-testid={`${prefix}-unit-fiat`}
            onClick={() => amount.selectUnit("fiat")}
          >
            {amount.pricing.fiatCurrency}
          </button>
          <button
            type="button"
            className="segment"
            aria-pressed={amount.unit === "asset"}
            disabled={!amount.assetReady}
            title={amount.assetDisabledReason ?? undefined}
            data-testid={`${prefix}-unit-asset`}
            onClick={() => amount.selectUnit("asset")}
          >
            {amount.pricing.assetSymbol}
          </button>
        </div>
      </div>
      <span className="amount-entry">
        {/* A phone's own keypad; a computer's plain field. */}
        <AmountInput
          id={id}
          inputRef={inputRef}
          data-testid={`${prefix}-amount`}
          value={amount.value}
          autoComplete="off"
          placeholder={amount.placeholder}
          aria-invalid={!!amount.shownError}
          aria-describedby={described}
          onValue={(next) => amount.onChange(next)}
        />
        <DashButton
          {...keepsKeypad}
          variant="tintedBlue"
          size="small"
          data-testid={`${prefix}-max`}
          aria-busy={maxPending}
          onClick={() => void amount.onMax()}
          disabled={amount.maxDisabled}
        >
          {t("pay.form.max")}
        </DashButton>
      </span>
      <div className="pay-external-feedback">
        {fieldError ? (
          <span id={`${id}-error`} className="field-error" role="alert">
            {fieldError}
          </span>
        ) : (
          <span className="amount-secondary" data-testid={`${prefix}-amount-other`}>
            {amount.secondary ?? ""}
          </span>
        )}
      </div>
      {amount.availableText && (
        <span id={`${id}-hint`} className="field-hint" data-testid={`${prefix}-external-available`}>
          {amount.availableText}
          {amount.pendingText && <> · {amount.pendingText}</>}
        </span>
      )}
    </div>
  );
}
