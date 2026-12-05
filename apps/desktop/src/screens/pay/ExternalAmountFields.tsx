import { useEffect, useId, useRef, useState, type Ref } from "react";
import { errorMessage } from "../../api/backend";
import type { DexAsset } from "../../api/generated/DexAsset";
import type { DexCatalog } from "../../api/generated/DexCatalog";
import { useBackend } from "../../api/queries";
import { useDebounced } from "../../app/useDebounced";
import { DashButton } from "../../components/basics";
import { ENTRY_TEXT } from "../../fiat/entryText";
import { useFiat } from "../../fiat/rates";
import type { Display } from "../../format/display";
import { minorUnits } from "../../format/fiat";
import { useT } from "../../i18n";
import {
  assetAmountToDuffs,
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
import { availableLabel, coinSource, DEFAULT_ADVANCED, feeMode, sendErrorText } from "./model";

/** Fee reserve matched to DexPage's Sell `fillMax` (`dex_prepare_sell_draft` never subtracts fee). */
const DEX_MAX_FEE_RESERVE = 2_000;

export interface ExternalPayAmount {
  unit: ExternalUnit;
  activeUnitLabel: string;
  value: string;
  duffs: number | null;
  normalizedAssetAmount: string | null;
  error: string | null;
  shownError: string | null;
  waitingForPrice: boolean;
  pricing: ExternalPricing;
  fiatReady: boolean;
  assetReady: boolean;
  fiatDisabledReason: string | null;
  assetDisabledReason: string | null;
  placeholder: string;
  secondary: string | null;
  availableText: string | null;
  maxError: string | null;
  maxDisabled: boolean;
  selectUnit: (next: ExternalUnit) => void;
  onChange: (text: string) => void;
  onMax: () => Promise<void>;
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
  offerMax,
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
  offerMax: (max: number) => number;
}): ExternalPayAmount {
  const t = useT();
  const b = useBackend();
  const fiat = useFiat();
  const pricing = buildExternalPricing({ fiat, catalog, asset, assetSymbol, discreet });

  const fiatReady = pricing.fiatPrice !== null;
  const assetReady = isMainnet && pricing.dashPriceUsd !== null && pricing.assetPriceUsd !== null;

  const assetKey = assetId || assetSymbol;
  const [prevKey, setPrevKey] = useState<string | null>(externalKey);
  const [prevAssetKey, setPrevAssetKey] = useState<string>(assetKey);
  const [prevFiatCurrency, setPrevFiatCurrency] = useState<string>(pricing.fiatCurrency);
  const [unit, setUnit] = useState<ExternalUnit>(() => (initialExternalAmount ? "asset" : "dash"));
  const [text, setText] = useState<string>(() => initialExternalAmount ?? carryDashText);
  const [pinned, setPinned] = useState<{ duffs: number; mode: "round" | "floor" } | null>(null);
  const [maxError, setMaxError] = useState<string | null>(null);

  const activeKeyRef = useRef<string | null>(externalKey);
  const maxSeqRef = useRef(0);
  const lastValidDuffsRef = useRef<number | null>(null);

  if (prevKey !== externalKey) {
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
    setPrevAssetKey(assetKey);
    if (unit === "asset" && pinned === null) {
      setText("");
      setMaxError(null);
    }
  } else if (prevFiatCurrency !== pricing.fiatCurrency) {
    setPrevFiatCurrency(pricing.fiatCurrency);
    if (unit === "fiat" && pinned === null) {
      setText("");
      setMaxError(null);
    }
  }

  useEffect(() => {
    activeKeyRef.current = externalKey;
    maxSeqRef.current += 1;
    lastValidDuffsRef.current = null;
  }, [externalKey]);

  const rawValue = pinned !== null ? duffsToUnitInput(pinned.duffs, unit, shown, pricing, pinned.mode) : text;
  const value = rawValue;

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
    const parsed = parseAssetAmount(text, pricing.assetDecimals);
    if (parsed.kind === "zero") {
      error = t("pay.error.invalidAmount");
      typingPrefix = true;
    } else if (parsed.kind === "invalid") {
      error = t("pay.external.invalidAssetAmount", { symbol: pricing.assetSymbol });
      typingPrefix = text.trim() === ".";
    } else if (parsed.kind === "ok") {
      normalizedAssetAmount = parsed.normalized;
      if (pricing.dashPriceUsd === null || pricing.assetPriceUsd === null) {
        waitingForPrice = catalogPending && isMainnet;
      } else {
        const converted = assetAmountToDuffs(parsed.normalized, pricing.assetPriceUsd, pricing.dashPriceUsd);
        if (converted.kind === "ok") duffs = converted.duffs;
        else if (converted.kind === "tooSmall") error = t("pay.external.amountTooSmall");
        else error = ENTRY_TEXT.tooLarge;
      }
    }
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
        setText(preserved !== null && preserved > 0 ? shown.full(preserved) : "");
      }
    } else if (unit === "asset" && !catalogPending && !assetReady) {
      setUnit("dash");
      if (pinned === null) {
        const preserved = lastValidDuffsRef.current;
        setText(preserved !== null && preserved > 0 ? shown.full(preserved) : "");
      }
    } else if (pinned !== null && value === "" && unit !== "dash") {
      setUnit("dash");
    }
  }, [externalKey, unit, catalogPending, fiatReady, assetReady, pinned, value, shown]);

  const settledText = useDebounced(text.trim(), SETTLE_MS);
  const shownError = error && (!typingPrefix || settledText === text.trim()) ? error : null;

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
        : t("pay.external.priceUnavailable", { unit: pricing.assetSymbol });

  const selectUnit = (next: ExternalUnit) => {
    if (next === unit) return;
    if (next === "fiat" && !fiatReady) return;
    if (next === "asset" && !assetReady) return;
    maxSeqRef.current += 1;
    setMaxError(null);
    if (duffs !== null && duffs > 0) {
      const mode = pinned?.mode ?? "round";
      const nextText = duffsToUnitInput(duffs, next, shown, pricing, mode);
      if (nextText !== "") {
        setPinned({ duffs, mode });
      } else {
        setPinned(null);
        setText("");
      }
    } else {
      setPinned(null);
      setText("");
    }
    setUnit(next);
  };

  const onChange = (next: string) => {
    maxSeqRef.current += 1;
    setMaxError(null);
    setPinned(null);
    setText(next);
  };

  const defaultFee = feeMode(DEFAULT_ADVANCED);
  const onMax = async () => {
    setMaxError(null);
    if (!defaultFee || externalKey === null) return;
    const startedKey = externalKey;
    const seq = ++maxSeqRef.current;
    try {
      const grossMax = offerMax(await b.maxSpendable(walletId, coinSource(DEFAULT_ADVANCED), defaultFee));
      if (activeKeyRef.current !== startedKey || maxSeqRef.current !== seq) return;
      const usable = Math.max(0, grossMax - DEX_MAX_FEE_RESERVE);
      if (usable > 0) {
        const formatted = duffsToUnitInput(usable, unit, shown, pricing, "floor");
        if (formatted === "" && unit !== "dash") setUnit("dash");
        setPinned({ duffs: usable, mode: "floor" });
      } else {
        setPinned(null);
        setText("");
        if (grossMax > 0) setMaxError(t("pay.external.amountTooSmall"));
      }
    } catch (e) {
      if (activeKeyRef.current !== startedKey || maxSeqRef.current !== seq) return;
      setMaxError(sendErrorText(e, shown.chain, shown.amountUnit)?.text ?? errorMessage(e));
    }
  };

  const secondary = formatExternalSecondary(duffs, unit, shown, pricing, b.locale);
  const availableText = available !== undefined
    ? t("pay.external.available", {
      label: availableLabel(DEFAULT_ADVANCED.coins),
      amount: formatExternalAvailable(available, unit, shown, pricing, b.locale),
    })
    : null;

  return {
    unit,
    activeUnitLabel,
    value,
    duffs,
    normalizedAssetAmount,
    error,
    shownError,
    waitingForPrice,
    pricing,
    fiatReady,
    assetReady,
    fiatDisabledReason,
    assetDisabledReason,
    placeholder,
    secondary,
    availableText,
    maxError,
    maxDisabled: !defaultFee,
    selectUnit,
    onChange,
    onMax,
  };
}

export function ExternalAmountFields({
  shown,
  amount,
  inputRef,
}: {
  shown: Display;
  amount: ExternalPayAmount;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const t = useT();
  const id = useId();
  const fieldError = amount.shownError ?? amount.maxError;
  const described = fieldError ? `${id}-error` : amount.availableText ? `${id}-hint` : undefined;

  return (
    <div className="form-field">
      <div className="pay-external-amount-head">
        <label htmlFor={id}>{t("pay.form.amount", { unit: amount.activeUnitLabel })}</label>
        <div
          className="segmented pay-unit-segmented"
          role="group"
          aria-label={t("pay.external.denomination")}
          data-testid="pay-external-unit"
        >
          <button
            type="button"
            className="segment"
            aria-pressed={amount.unit === "dash"}
            data-testid="pay-unit-dash"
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
            data-testid="pay-unit-fiat"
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
            data-testid="pay-unit-asset"
            onClick={() => amount.selectUnit("asset")}
          >
            {amount.pricing.assetSymbol}
          </button>
        </div>
      </div>
      <span className="amount-entry">
        <input
          id={id}
          ref={inputRef}
          data-testid="pay-amount"
          value={amount.value}
          inputMode="decimal"
          autoComplete="off"
          placeholder={amount.placeholder}
          aria-invalid={!!fieldError}
          aria-describedby={described}
          onChange={(e) => amount.onChange(e.target.value)}
        />
        <DashButton
          variant="tintedBlue"
          size="small"
          data-testid="pay-max"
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
          <span className="amount-secondary" data-testid="pay-amount-other">
            {amount.secondary ?? ""}
          </span>
        )}
      </div>
      {amount.availableText && (
        <span id={`${id}-hint`} className="field-hint" data-testid="pay-external-available">
          {amount.availableText}
        </span>
      )}
    </div>
  );
}
