import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { isAppError } from "../../api/backend";
import type { CtxAccount } from "../../api/generated/CtxAccount";
import type { CtxOrder } from "../../api/generated/CtxOrder";
import type { GiftAccount } from "../../api/generated/GiftAccount";
import type { GiftOrder } from "../../api/generated/GiftOrder";
import type { GiftStoredAccount } from "../../api/generated/GiftStoredAccount";
import type { WalletSummary } from "../../api/generated/WalletSummary";
import { useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { LoadingState } from "../../components/history";
import { useT } from "../../i18n";
import { FormField } from "../pay/form";
import { CtxAccountPanel, PiggyAccountPanel } from "./AccountForms";
import { MerchantLogo } from "./MerchantLogo";
import {
  chipDollars,
  computeDiscountBreakdown,
  discountedCents,
  dollars,
  formatDiscountBps,
  parseCents,
  pickOffersForAmount,
  presetAmountsForRange,
  resolveAmountOptions,
  savingsCents,
  type ProviderId,
  type UnifiedMerchant,
} from "./model";

function problem(error: unknown, fallback: string): string {
  return isAppError(error) ? error.message : fallback;
}

export function PurchasePane({
  merchant,
  wallet,
  networkDir,
  piggyCatalogReady,
  ctxAccount,
  piggyAccount,
  piggyStored,
  onClose,
  onOrderCreated,
}: {
  merchant: UnifiedMerchant;
  wallet: WalletSummary;
  networkDir: string;
  piggyCatalogReady: boolean;
  ctxAccount: CtxAccount | null;
  piggyAccount: GiftAccount | null;
  piggyStored: readonly GiftStoredAccount[];
  onClose: () => void;
  onOrderCreated: (created: {
    provider: ProviderId;
    id: string;
    preview: { merchantName: string; cents: number };
    initialPiggyOrder?: GiftOrder;
    initialCtxOrder?: CtxOrder;
  }) => void;
}) {
  const t = useT();
  const b = useBackend();
  const ctxSignedIn = ctxAccount?.kind === "signedIn";
  const piggySignedIn = piggyAccount?.kind === "signedIn";

  const ctxDetailQueries = useQueries({
    queries: merchant.ctxOffers.map((listing) => ({
      queryKey: ["ctxGiftCards", wallet.walletId, "merchant", listing.id] as const,
      queryFn: () => b.ctxGiftCardMerchant(wallet.walletId, listing.id),
      enabled: ctxSignedIn,
      staleTime: 60_000,
      retry: false,
    })),
  });

  const piggyProducts = useQuery({
    queryKey: ["giftCards", wallet.walletId, "products", merchant.piggy?.brand.id],
    queryFn: () => b.giftCardProducts(wallet.walletId, merchant.piggy!.brand.id),
    enabled: merchant.piggy !== null && piggySignedIn,
    staleTime: 60_000,
    retry: false,
  });

  const piggyFailed = merchant.piggy !== null && piggySignedIn && piggyProducts.isError;
  const failedCtxQuery = ctxSignedIn ? ctxDetailQueries.find((q) => q.isError) ?? null : null;
  const ctxAnyFailed = failedCtxQuery !== null;
  const ctxOffers = useMemo(() => {
    if (!ctxSignedIn) return merchant.ctxOffers;
    return merchant.ctxOffers.flatMap((listing, idx) => {
      const q = ctxDetailQueries[idx];
      if (q?.isError) return [];
      return [q?.data ?? listing];
    });
  }, [ctxSignedIn, merchant.ctxOffers, ctxDetailQueries]);
  const products = piggyFailed ? null : (piggyProducts.data ?? null);
  const comparingPiggy =
    merchant.piggy !== null && piggySignedIn && (piggyProducts.isPending || piggyProducts.isFetching);
  const comparingCtx =
    ctxSignedIn && ctxDetailQueries.some((q) => q.isPending || q.isFetching);
  const comparingRates = comparingPiggy || comparingCtx;
  const comparisonIncomplete =
    (piggyFailed && ctxOffers.length > 0) ||
    (ctxAnyFailed && (ctxOffers.length > 0 || products !== null));
  const loading =
    (comparingPiggy && ctxOffers.length === 0) ||
    (comparingCtx &&
      merchant.ctxOffers.length > 0 &&
      merchant.ctxOffers.every((m) => m.values.length === 0 && m.min === null) &&
      products === null);

  const options = useMemo(
    () => resolveAmountOptions(ctxOffers, products),
    [ctxOffers, products],
  );

  const hasFixed = options.fixedValues.length > 0;
  const hasRange = options.range !== null;
  const presets = useMemo(
    () =>
      options.range
        ? presetAmountsForRange(options.range.min, options.range.max).filter(
            (c) =>
              pickOffersForAmount(
                c,
                ctxOffers,
                merchant.piggy?.brand.id ?? null,
                products,
                { ctx: ctxSignedIn, piggy: piggySignedIn },
              ).length > 0,
          )
        : [],
    [options.range, ctxOffers, merchant.piggy?.brand.id, products, ctxSignedIn, piggySignedIn],
  );
  const discounts = useMemo(
    () =>
      computeDiscountBreakdown(
        options,
        presets,
        ctxOffers,
        merchant.piggy?.brand.id ?? null,
        products,
        { ctx: ctxSignedIn, piggy: piggySignedIn },
      ),
    [options, presets, ctxOffers, merchant.piggy?.brand.id, products, ctxSignedIn, piggySignedIn],
  );

  const [mode, setMode] = useState<"fixed" | "custom">(() => (hasFixed ? "fixed" : "custom"));
  const userPickedMode = useRef(false);
  const [fixedCents, setFixedCents] = useState<number | null>(null);
  const [customInput, setCustomInput] = useState("");
  const [authNeeded, setAuthNeeded] = useState<ProviderId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);

  // Sync mode when options load, preferring the higher-discount mode until the user picks manually.
  useEffect(() => {
    if (hasFixed && !hasRange) {
      setMode("fixed");
    } else if (hasRange && !hasFixed) {
      setMode("custom");
    } else if (hasFixed && hasRange && !userPickedMode.current) {
      setMode(discounts.fixedMaxBps > discounts.rangeMaxBps ? "fixed" : "custom");
    }
  }, [hasFixed, hasRange, discounts.fixedMaxBps, discounts.rangeMaxBps]);

  // Auto-select if there is exactly one fixed denomination.
  useEffect(() => {
    if (mode === "fixed" && options.fixedValues.length === 1) {
      setFixedCents(options.fixedValues[0]);
    } else if (mode === "fixed" && fixedCents !== null && !options.fixedValues.includes(fixedCents)) {
      setFixedCents(null);
    }
  }, [mode, options.fixedValues, fixedCents]);

  const activeMode = hasFixed && hasRange ? mode : hasFixed ? "fixed" : "custom";
  const cents = activeMode === "fixed" ? fixedCents : parseCents(customInput);

  const offers = useMemo(() => {
    if (cents === null || cents <= 0) return [];
    return pickOffersForAmount(
      cents,
      ctxOffers,
      merchant.piggy?.brand.id ?? null,
      products,
      { ctx: ctxSignedIn, piggy: piggySignedIn },
    );
  }, [cents, ctxOffers, merchant.piggy?.brand.id, products, ctxSignedIn, piggySignedIn]);

  const chosen = offers[0] ?? null;

  // Clear inline auth prompt once the user signs in or switches to an amount handled by another provider.
  useEffect(() => {
    if (authNeeded === "ctx" && (ctxSignedIn || chosen?.provider !== "ctx")) setAuthNeeded(null);
    if (authNeeded === "piggy" && (piggySignedIn || chosen?.provider !== "piggy")) setAuthNeeded(null);
  }, [authNeeded, ctxSignedIn, piggySignedIn, chosen?.provider]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosen || cents === null || working.current || wallet.watchOnly || comparingRates) return;
    if (!chosen.signedIn) {
      setAuthNeeded(chosen.provider);
      return;
    }
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      if (chosen.provider === "ctx") {
        const order = await b.ctxGiftCardPurchase(wallet.walletId, chosen.merchantId, cents);
        onOrderCreated({
          provider: "ctx",
          id: order.id,
          preview: { merchantName: merchant.name, cents },
          initialCtxOrder: order,
        });
      } else {
        const order = await b.giftCardCreateOrder(wallet.walletId, chosen.brandId, chosen.productId, cents);
        onOrderCreated({
          provider: "piggy",
          id: order.id,
          preview: { merchantName: merchant.name, cents },
          initialPiggyOrder: order,
        });
      }
    } catch (err) {
      setError(problem(err, t(chosen.provider === "ctx" ? "giftCards.ctx.providerError" : "giftCards.providerError")));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  const [showAllFixed, setShowAllFixed] = useState(false);
  const maxDiscountBps =
    piggyFailed || ctxAnyFailed
      ? options.bestDiscountBps
      : Math.max(options.bestDiscountBps, merchant.bestDiscountBps);
  const activeDiscountBps = chosen && chosen.discountBps > 0 ? chosen.discountBps : 0;
  const headerDiscountBps = activeDiscountBps > 0 ? activeDiscountBps : maxDiscountBps;
  const loadError =
    piggyFailed && ctxOffers.length === 0
      ? problem(piggyProducts.error, t("giftCards.providerError"))
      : ctxAnyFailed && ctxOffers.length === 0 && products === null
        ? problem(failedCtxQuery.error, t("giftCards.ctx.providerError"))
        : null;
  const noStock =
    !loading &&
    !loadError &&
    !hasFixed &&
    !hasRange &&
    (merchant.piggy === null || piggySignedIn);
  const needsPiggyOnlySignIn =
    !loading && !hasFixed && !hasRange && merchant.ctx === null && merchant.piggy !== null && !piggySignedIn;

  return (
    <aside className="gift-detail-pane" aria-label={merchant.name} data-testid="gift-purchase-pane">
      <DashButton variant="plainBlue" size="small" className="gift-back" onClick={onClose} data-testid="gift-back">
        ← {t("giftCards.backToMerchants")}
      </DashButton>
      <div className="gift-detail-head">
        <MerchantLogo
          walletId={wallet.walletId}
          networkDir={networkDir}
          merchant={merchant}
          piggySignedIn={piggySignedIn}
          piggyCatalogReady={piggyCatalogReady}
          large
        />
        <div className="gift-detail-title-group">
          <h2>{merchant.name}</h2>
          {headerDiscountBps > 0 && (
            <span className="gift-discount-pill" data-testid="gift-detail-discount">
              {t(activeDiscountBps > 0 ? "giftCards.saveBadge" : "giftCards.saveUpTo", {
                percent: formatDiscountBps(headerDiscountBps),
              })}
            </span>
          )}
        </div>
        <button
          type="button"
          className="gift-icon-close gift-close"
          onClick={onClose}
          aria-label={t("giftCards.closeDetail")}
        >
          ✕
        </button>
      </div>

      {loading && <LoadingState testId="gift-products-loading" text={t("giftCards.loadingProducts")} />}
      {loadError && <p className="form-problem" role="alert">{loadError}</p>}
      {noStock && <p className="field-hint">{t("giftCards.noProducts")}</p>}

      {needsPiggyOnlySignIn && piggyAccount && (
        <PiggyAccountPanel walletId={wallet.walletId} status={piggyAccount} stored={piggyStored} compact />
      )}

      {!loading && (hasFixed || hasRange) && (
        <form className="gift-panel" style={{ padding: 0 }} onSubmit={(e) => void submit(e)}>
          {hasFixed && hasRange && (
            <div className="segmented" role="group" aria-label={t("giftCards.value")} data-testid="gift-amount-mode">
              <button
                type="button"
                className="segment gift-mode-segment"
                aria-pressed={activeMode === "fixed"}
                data-testid="gift-mode-fixed"
                onClick={() => { userPickedMode.current = true; setMode("fixed"); setError(null); }}
              >
                <span>{t("giftCards.fixedAmount")}</span>
                {discounts.modeDiscountsVary && discounts.fixedMaxBps > 0 && (
                  <span className="gift-mini-discount" data-testid="gift-mode-fixed-discount">
                    {formatDiscountBps(discounts.fixedMaxBps)}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="segment gift-mode-segment"
                aria-pressed={activeMode === "custom"}
                data-testid="gift-mode-custom"
                onClick={() => { userPickedMode.current = true; setMode("custom"); setError(null); }}
              >
                <span>{t("giftCards.customAmount")}</span>
                {discounts.modeDiscountsVary && discounts.rangeMaxBps > 0 && (
                  <span className="gift-mini-discount" data-testid="gift-mode-custom-discount">
                    {formatDiscountBps(discounts.rangeMaxBps)}
                  </span>
                )}
              </button>
            </div>
          )}

          {activeMode === "fixed" && hasFixed && (
            <FormField label={t("giftCards.value")}>
              {() => {
                const visibleFixed = showAllFixed ? options.fixedValues : options.fixedValues.slice(0, 24);
                return (
                  <>
                    <div className="gift-chips" role="group" aria-label={t("giftCards.value")} data-testid="gift-fixed-chips">
                      {visibleFixed.map((c) => {
                        const selected = fixedCents === c;
                        const chipBps = discounts.fixedBps.get(c) ?? 0;
                        const showChipDiscount = discounts.fixedDiscountsVary && chipBps > 0;
                        return (
                          <button
                            key={c}
                            type="button"
                            className={`gift-chip-btn${selected ? " is-selected" : ""}${discounts.fixedDiscountsVary ? " has-sub" : ""}`}
                            aria-pressed={selected}
                            data-testid={`gift-amount-${c}`}
                            onClick={() => {
                              setFixedCents(c);
                              setError(null);
                            }}
                          >
                            <span>{chipDollars(c)}</span>
                            {showChipDiscount && (
                              <span className="gift-mini-discount" data-testid={`gift-amount-${c}-discount`}>
                                -{formatDiscountBps(chipBps)}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                    {!showAllFixed && options.fixedValues.length > 24 && (
                      <DashButton
                        variant="plainBlue"
                        size="small"
                        onClick={() => setShowAllFixed(true)}
                      >
                        {t("giftCards.showAllAmounts", { count: options.fixedValues.length })}
                      </DashButton>
                    )}
                  </>
                );
              }}
            </FormField>
          )}

          {activeMode === "custom" && options.range && (
            <FormField
              label={t("giftCards.value")}
              hint={t(options.range.wholeDollarsOnly ? "giftCards.wholeDollarsOnly" : "giftCards.range", {
                min: dollars(options.range.min),
                max: dollars(options.range.max),
              })}
            >
              {(p) => (
                <>
                  <div className="gift-amount-input-wrap">
                    <span className="gift-amount-currency" aria-hidden="true">$</span>
                    <input
                      {...p}
                      inputMode={options.range!.wholeDollarsOnly ? "numeric" : "decimal"}
                      placeholder={t("giftCards.amountPlaceholder")}
                      value={customInput}
                      maxLength={8}
                      data-testid="gift-custom-input"
                      onChange={(e) => {
                        setCustomInput(e.target.value);
                        setError(null);
                      }}
                    />
                  </div>
                  {presets.length > 0 && (
                    <div className="gift-presets" data-testid="gift-custom-presets">
                      {presets.map((c) => {
                        const presetBps = discounts.presetBps.get(c) ?? 0;
                        const showPresetDiscount = discounts.presetDiscountsVary && presetBps > 0;
                        return (
                          <button
                            key={c}
                            type="button"
                            className={`gift-preset-btn${cents === c ? " is-selected" : ""}`}
                            data-testid={`gift-preset-${c}`}
                            onClick={() => {
                              setCustomInput(options.range!.wholeDollarsOnly ? String(c / 100) : dollars(c));
                              setError(null);
                            }}
                          >
                            <span>{chipDollars(c)}</span>
                            {showPresetDiscount && (
                              <span className="gift-mini-discount" data-testid={`gift-preset-${c}-discount`}>
                                -{formatDiscountBps(presetBps)}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </FormField>
          )}

          {chosen && cents !== null && (
            <>
              <dl className="gift-summary" data-testid="gift-summary">
                <div className="gift-summary-row">
                  <dt>{t("giftCards.cardValue")}</dt>
                  <dd>${dollars(cents)}</dd>
                </div>
                {chosen.discountBps > 0 && (
                  <div className="gift-summary-row is-discount">
                    <dt>{t("giftCards.discountRow", { percent: formatDiscountBps(chosen.discountBps) })}</dt>
                    <dd>-${dollars(savingsCents(cents, chosen.discountBps))}</dd>
                  </div>
                )}
                <div className="gift-summary-row is-total">
                  <dt>{t("giftCards.youPayApprox")}</dt>
                  <dd>${dollars(discountedCents(cents, chosen.discountBps))} USD</dd>
                </div>
              </dl>

              {offers.length > 1 && !comparingRates && !comparisonIncomplete && (
                <div className="gift-provider-note" data-testid="gift-provider-note" data-provider={chosen.provider}>
                  <span className="gift-provider-dot" aria-hidden="true" />
                  <p>{t("giftCards.bestRateSelected")}</p>
                </div>
              )}
              {comparisonIncomplete && (
                <p className="field-hint" role="status" data-testid="gift-comparison-incomplete">
                  {t("giftCards.comparisonIncomplete")}
                </p>
              )}
            </>
          )}

          {wallet.watchOnly && <p className="field-hint">{t("giftCards.watchOnly")}</p>}
          {error && <p className="form-problem" role="alert">{error}</p>}

          <DashButton
            type="submit"
            variant="filledBlue"
            size="large"
            className="gift-cta-full"
            disabled={busy || comparingRates || !chosen || wallet.watchOnly}
            why={
              !busy && !comparingRates && !wallet.watchOnly && activeMode === "custom" && customInput.trim() !== "" && !chosen && options.range
                ? t(options.range.wholeDollarsOnly ? "giftCards.wholeDollarsOnly" : "giftCards.range", {
                    min: `$${dollars(options.range.min)}`,
                    max: `$${dollars(options.range.max)}`,
                  })
                : undefined
            }
            data-testid="gift-quote-submit"
          >
            {busy ? t("giftCards.gettingQuote") : comparingRates ? t("giftCards.comparingRates") : t("giftCards.quote")}
          </DashButton>
        </form>
      )}

      {authNeeded === "ctx" && ctxAccount && !ctxSignedIn && (
        <CtxAccountPanel
          walletId={wallet.walletId}
          status={ctxAccount}
          compact
          onSignedIn={() => setAuthNeeded(null)}
        />
      )}

      {authNeeded === "piggy" && piggyAccount && !piggySignedIn && (
        <PiggyAccountPanel
          walletId={wallet.walletId}
          status={piggyAccount}
          stored={piggyStored}
          compact
          onSignedIn={() => setAuthNeeded(null)}
        />
      )}
    </aside>
  );
}
