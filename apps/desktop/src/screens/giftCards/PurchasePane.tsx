import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { isAppError, type Backend } from "../../api/backend";
import type { BitrefillAccount, BitrefillOrder, CardsRelayAccount, CardsRelayOrder, CtxAccount, CtxOrder, GiftAccount, GiftOrder, GiftStoredAccount, NetworkInfo, WalletSummary } from "../../api/generated/types";
import { useBackend, usePlainSpendable } from "../../api/queries";
import { useBackHandler } from "../../app/navigation";
import { ActionBar } from "../../components/ActionBar";
import { DashButton } from "../../components/basics";
import { LoadingState } from "../../components/history";
import { useRateCurrencies, useRates } from "../../fiat/rates";
import { useT } from "../../i18n";
import { FormField } from "../pay/form";
import { CardsRelayAccountPanel, CtxAccountPanel, PiggyAccountPanel, useBitrefillAuth } from "./AccountForms";
import { InsufficientNote } from "./InsufficientNote";
import { MerchantLogo } from "./MerchantLogo";
import { MerchantProviders, ProviderIdentity, ProviderOfferPicker, QuoteProviderRow, useProviderName } from "./ProviderIdentity";
import {
  amountProblem,
  chipMoney,
  chooseOffer,
  computeDiscountBreakdown,
  estimateDuffs,
  formatDiscountBps,
  formatMoney,
  formatMoneyWithCode,
  formatPlainAmount,
  parseCents,
  pickOffersForAmount,
  presetAmountsForRange,
  providerCatalogs,
  quoteBlocker,
  quotedShortfall,
  resolveAmountOptions,
  savingsCents,
  shortfall,
  type ProviderId,
  type ProviderOffer,
  type Shortfall,
  type UnifiedMerchant,
} from "./model";

function problem(error: unknown, fallback: string): string {
  return isAppError(error) ? error.message : fallback;
}

const REFUSALS = {
  ctx: { message: "CTX refused access. Sign in again.", key: "ctxGiftCards" },
  piggy: { message: "PiggyCards refused access. Check your code or sign in again.", key: "giftCards" },
  cardsrelay: { message: "CardsRelay refused access. Sign in again.", key: "cardsrelayGiftCards" },
} as const;

export interface CreatedOrder {
  provider: ProviderId;
  id: string;
  preview: { merchantName: string; cents: number; currency?: string };
  initialPiggyOrder?: GiftOrder;
  initialCtxOrder?: CtxOrder;
  initialBitrefillOrder?: BitrefillOrder;
  initialCardsRelayOrder?: CardsRelayOrder;
}

/** Places the order with the provider of the offer the quote shows, and only that provider. */
export async function placeGiftOrder(
  b: Backend,
  walletId: string,
  chosen: ProviderOffer,
  cents: number,
  merchantName: string,
  guestEmail: string,
): Promise<CreatedOrder> {
  if (chosen.provider === "ctx") {
    const order = await b.ctxGiftCardPurchase(walletId, chosen.merchantId, cents);
    return { provider: "ctx", id: order.id, preview: { merchantName, cents, currency: "USD" }, initialCtxOrder: order };
  }
  if (chosen.provider === "cardsrelay") {
    const order = await b.cardsrelayGiftCardPurchase(walletId, chosen.merchantId, merchantName, cents);
    return { provider: "cardsrelay", id: order.id, preview: { merchantName, cents, currency: "USD" }, initialCardsRelayOrder: order };
  }
  if (chosen.provider === "bitrefill") {
    const isGuest = !chosen.accountSignedIn;
    const order = await b.bitrefillGiftCardPurchase(walletId, {
      merchantId: chosen.merchantId,
      merchantName,
      currency: chosen.currency,
      packageValue: chosen.packageValue,
      faceMinor: cents,
      paymentMinor: chosen.paymentCents,
      email: isGuest ? guestEmail.trim() : null,
      guest: isGuest,
    });
    return {
      provider: "bitrefill",
      id: order.id,
      preview: { merchantName, cents, currency: chosen.currency },
      initialBitrefillOrder: order,
    };
  }
  const order = await b.giftCardCreateOrder(walletId, chosen.brandId, chosen.productId, cents);
  return { provider: "piggy", id: order.id, preview: { merchantName, cents, currency: "USD" }, initialPiggyOrder: order };
}

export function PurchasePane({
  merchant,
  wallet,
  network,
  piggyCatalogReady,
  ctxAccount,
  piggyAccount,
  piggyStored,
  bitrefillAccount,
  cardsrelayAccount,
  onClose,
  onOrderCreated,
  details,
}: {
  merchant: UnifiedMerchant;
  wallet: WalletSummary;
  network: NetworkInfo;
  piggyCatalogReady: boolean;
  ctxAccount: CtxAccount | null;
  piggyAccount: GiftAccount | null;
  piggyStored: readonly GiftStoredAccount[];
  bitrefillAccount: BitrefillAccount | null;
  cardsrelayAccount: CardsRelayAccount | null;
  onClose: () => void;
  onOrderCreated: (created: CreatedOrder) => void;
  /** Where the merchant is (its places, directions), under the purchase. */
  details?: ReactNode;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  // On a phone the merchant covers the list as a page of its own: back returns to the merchants.
  useBackHandler(true, onClose, { page: true });
  const networkDir = network.dirName;
  const spendable = usePlainSpendable(wallet.walletId);
  const ratesOn = useRates().data?.settings.enabled === true;
  const rates = useRateCurrencies(ratesOn).data;
  const ctxSignedIn = ctxAccount?.kind === "signedIn";
  const piggySignedIn = piggyAccount?.kind === "signedIn";
  const bitrefillSignedIn = bitrefillAccount?.kind === "signedIn";
  const cardsrelaySignedIn = cardsrelayAccount?.kind === "signedIn";
  const signedIn = { ctx: ctxSignedIn, piggy: piggySignedIn, bitrefill: bitrefillSignedIn, cardsrelay: cardsrelaySignedIn };
  const currency = merchant.currency || "USD";

  const defaultGuestEmail = bitrefillAccount?.guestEmail ?? "";
  const [guestEmail, setGuestEmail] = useState(defaultGuestEmail);
  const guestEmailTouched = useRef(false);
  useEffect(() => {
    if (!guestEmailTouched.current && defaultGuestEmail) {
      setGuestEmail(defaultGuestEmail);
    }
  }, [defaultGuestEmail]);

  const refreshAccountOnRefusal = (provider: "ctx" | "piggy" | "cardsrelay", error: unknown) => {
    const { message, key } = REFUSALS[provider];
    if (isAppError(error) && error.message === message) {
      void client.invalidateQueries({ queryKey: [key, wallet.walletId, "account"] });
    }
  };

  const ctxDetailQueries = useQueries({
    queries: merchant.ctxOffers.map((listing) => ({
      queryKey: ["ctxGiftCards", wallet.walletId, "merchant", listing.id] as const,
      queryFn: () => b.ctxGiftCardMerchant(wallet.walletId, listing.id).catch((error: unknown) => {
        refreshAccountOnRefusal("ctx", error);
        throw error;
      }),
      enabled: ctxSignedIn,
      staleTime: 60_000,
      retry: false,
    })),
  });

  const cardsrelayDetailQueries = useQueries({
    queries: merchant.cardsrelayOffers.map((listing) => ({
      queryKey: ["cardsrelayGiftCards", networkDir, "merchant", listing.id] as const,
      queryFn: () => b.cardsrelayGiftCardMerchant(listing.id, listing.name),
      staleTime: 60_000,
      retry: false,
    })),
  });

  const piggyProducts = useQuery({
    queryKey: ["giftCards", wallet.walletId, "products", merchant.piggy?.brand.id],
    queryFn: () => b.giftCardProducts(wallet.walletId, merchant.piggy!.brand.id).catch((error: unknown) => {
      refreshAccountOnRefusal("piggy", error);
      throw error;
    }),
    enabled: merchant.piggy !== null && piggySignedIn,
    staleTime: 60_000,
    retry: false,
  });

  const bitrefillDetail = useQuery({
    queryKey: ["bitrefillGiftCards", wallet.walletId, "merchant", merchant.bitrefill?.id, currency],
    queryFn: () => b.bitrefillGiftCardMerchant(wallet.walletId, merchant.bitrefill!.id, currency),
    enabled: merchant.bitrefill !== null,
    staleTime: 60_000,
    retry: false,
  });

  const piggyFailed = merchant.piggy !== null && piggySignedIn && piggyProducts.isError;
  const failedCtxQuery = ctxSignedIn ? ctxDetailQueries.find((q) => q.isError) ?? null : null;
  const ctxAnyFailed = failedCtxQuery !== null;
  const bitrefillFailed = merchant.bitrefill !== null && bitrefillDetail.isError;
  const ctxOffers = useMemo(() => {
    if (!ctxSignedIn) return merchant.ctxOffers;
    return merchant.ctxOffers.flatMap((listing, idx) => {
      const q = ctxDetailQueries[idx];
      if (q?.isError) return [];
      return [q?.data ?? listing];
    });
  }, [ctxSignedIn, merchant.ctxOffers, ctxDetailQueries]);
  const failedCardsrelayQuery = cardsrelayDetailQueries.find((q) => q.isError) ?? null;
  const cardsrelayAnyFailed = failedCardsrelayQuery !== null;
  const cardsrelayOffers = useMemo(
    () =>
      merchant.cardsrelayOffers.flatMap((listing, idx) => {
        const q = cardsrelayDetailQueries[idx];
        if (q?.isError) return [];
        return [q?.data ? { ...q.data, hasLogo: listing.hasLogo, delayed: listing.delayed } : listing];
      }),
    [merchant.cardsrelayOffers, cardsrelayDetailQueries],
  );
  const cardsrelayHasAmounts = cardsrelayOffers.some((o) => o.values.length > 0 || o.min !== null);
  const products = piggyFailed ? null : (piggyProducts.data ?? null);
  const effectiveBitrefill = bitrefillFailed ? null : (bitrefillDetail.data ?? null);
  const comparingPiggy =
    merchant.piggy !== null && piggySignedIn && (piggyProducts.isPending || piggyProducts.isFetching);
  const comparingCtx =
    ctxSignedIn && ctxDetailQueries.some((q) => q.isPending || q.isFetching);
  const comparingBitrefill =
    merchant.bitrefill !== null && (bitrefillDetail.isPending || bitrefillDetail.isFetching);
  const comparingCardsrelay = cardsrelayDetailQueries.some((q) => q.isPending || q.isFetching);
  const comparingRates = comparingPiggy || comparingCtx || comparingBitrefill || comparingCardsrelay;
  const comparisonIncomplete =
    (piggyFailed && (ctxOffers.length > 0 || effectiveBitrefill !== null || cardsrelayHasAmounts)) ||
    (ctxAnyFailed && (ctxOffers.length > 0 || products !== null || effectiveBitrefill !== null || cardsrelayHasAmounts)) ||
    (bitrefillFailed && (ctxOffers.length > 0 || products !== null || cardsrelayHasAmounts)) ||
    (cardsrelayAnyFailed && (ctxOffers.length > 0 || products !== null || effectiveBitrefill !== null));
  const othersLoading =
    (comparingPiggy && ctxOffers.length === 0 && effectiveBitrefill === null) ||
    (comparingCtx &&
      merchant.ctxOffers.length > 0 &&
      merchant.ctxOffers.every((m) => m.values.length === 0 && m.min === null) &&
      products === null &&
      effectiveBitrefill === null) ||
    (comparingBitrefill && ctxOffers.length === 0 && products === null);

  const options = useMemo(
    () => resolveAmountOptions(ctxOffers, products, effectiveBitrefill, cardsrelayOffers),
    [ctxOffers, products, effectiveBitrefill, cardsrelayOffers],
  );
  const loading =
    (othersLoading && !cardsrelayHasAmounts) ||
    (comparingCardsrelay && options.fixedValues.length === 0 && options.range === null);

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
                signedIn,
                effectiveBitrefill,
                cardsrelayOffers,
              ).length > 0,
          )
        : [],
    [options.range, ctxOffers, merchant.piggy?.brand.id, products, ctxSignedIn, piggySignedIn, bitrefillSignedIn, cardsrelaySignedIn, effectiveBitrefill, cardsrelayOffers],
  );
  const discounts = useMemo(
    () =>
      computeDiscountBreakdown(
        options,
        presets,
        ctxOffers,
        merchant.piggy?.brand.id ?? null,
        products,
        signedIn,
        effectiveBitrefill,
        cardsrelayOffers,
      ),
    [options, presets, ctxOffers, merchant.piggy?.brand.id, products, ctxSignedIn, piggySignedIn, bitrefillSignedIn, cardsrelaySignedIn, effectiveBitrefill, cardsrelayOffers],
  );

  const [mode, setMode] = useState<"fixed" | "custom">(() => (hasFixed ? "fixed" : "custom"));
  const userPickedMode = useRef(false);
  const [fixedCents, setFixedCents] = useState<number | null>(null);
  const [customInput, setCustomInput] = useState("");
  const [authNeeded, setAuthNeeded] = useState<ProviderId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [quotedShort, setQuotedShort] = useState<Shortfall | null>(null);
  const working = useRef(false);
  const bitrefillAuth = useBitrefillAuth(wallet.walletId);

  useEffect(() => {
    if (hasFixed && !hasRange) {
      setMode("fixed");
    } else if (hasRange && !hasFixed) {
      setMode("custom");
    } else if (hasFixed && hasRange && !userPickedMode.current) {
      setMode(discounts.fixedMaxBps > discounts.rangeMaxBps ? "fixed" : "custom");
    }
  }, [hasFixed, hasRange, discounts.fixedMaxBps, discounts.rangeMaxBps]);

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
      signedIn,
      effectiveBitrefill,
      cardsrelayOffers,
    );
  }, [cents, ctxOffers, merchant.piggy?.brand.id, products, ctxSignedIn, piggySignedIn, bitrefillSignedIn, cardsrelaySignedIn, effectiveBitrefill, cardsrelayOffers]);

  const [preferredChoice, setPreferredChoice] = useState<{ key: string; provider: ProviderId } | null>(null);
  const preferredProvider = preferredChoice?.key === merchant.key ? preferredChoice.provider : null;
  const catalogs = useMemo(
    () => providerCatalogs(ctxOffers, products, effectiveBitrefill, cardsrelayOffers),
    [ctxOffers, products, effectiveBitrefill, cardsrelayOffers],
  );

  const bestOffer = offers[0] ?? null;
  const chosen = chooseOffer(offers, preferredProvider);
  const pickedProvider =
    chosen?.provider ?? catalogs.find((c) => c.provider === preferredProvider)?.provider ?? catalogs[0]?.provider ?? null;
  const providerName = useProviderName();
  const pickProvider = (provider: ProviderId | null) => {
    setPreferredChoice(provider === null ? null : { key: merchant.key, provider });
    setAuthNeeded(null);
    setError(null);
  };
  const altBitrefillOffer =
    chosen && !chosen.signedIn
      ? offers.find(
          (o): o is Extract<(typeof offers)[number], { provider: "bitrefill" }> =>
            o.provider === "bitrefill" && o.signedIn,
        ) ?? null
      : null;
  const canSwitchBackToBest =
    preferredProvider !== null && bestOffer !== null && chosen !== null && bestOffer.provider !== chosen.provider;

  useEffect(() => {
    if (authNeeded === "ctx" && (ctxSignedIn || chosen?.provider !== "ctx")) setAuthNeeded(null);
    if (authNeeded === "piggy" && (piggySignedIn || chosen?.provider !== "piggy")) setAuthNeeded(null);
    if (authNeeded === "cardsrelay" && (cardsrelaySignedIn || chosen?.provider !== "cardsrelay")) setAuthNeeded(null);
  }, [authNeeded, ctxSignedIn, piggySignedIn, cardsrelaySignedIn, chosen?.provider]);

  const needsBitrefillGuestEmail = chosen?.provider === "bitrefill" && !chosen.accountSignedIn;
  useEffect(() => setQuotedShort(null), [cents, chosen?.provider]);
  const estimatedShort =
    chosen && !wallet.watchOnly
      ? shortfall(
          estimateDuffs(chosen.paymentCents, chosen.provider === "bitrefill" ? chosen.currency : "USD", rates, Date.now()),
          spendable.data,
          false,
        )
      : null;
  const short = estimatedShort ?? quotedShort;
  const blocker = quoteBlocker(chosen, {
    busy,
    watchOnly: wallet.watchOnly,
    comparing: comparingRates,
    estimatedShort: estimatedShort !== null,
    guestEmail,
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosen || cents === null || working.current || blocker !== null) return;
    if (!chosen.signedIn) {
      setAuthNeeded(chosen.provider);
      return;
    }
    working.current = true;
    setBusy(true);
    setError(null);
    setQuotedShort(null);
    try {
      onOrderCreated(await placeGiftOrder(b, wallet.walletId, chosen, cents, merchant.name, guestEmail));
    } catch (err) {
      if (chosen.provider !== "bitrefill") refreshAccountOnRefusal(chosen.provider, err);
      const lacking = quotedShortfall(err);
      if (lacking) {
        setQuotedShort(lacking);
        return;
      }
      const fallbackKey =
        chosen.provider === "ctx"
          ? "giftCards.ctx.providerError"
          : chosen.provider === "bitrefill"
            ? "giftCards.bitrefill.providerError"
            : chosen.provider === "cardsrelay"
              ? "giftCards.cardsrelay.providerError"
              : "giftCards.providerError";
      setError(problem(err, t(fallbackKey)));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  const [showAllFixed, setShowAllFixed] = useState(false);
  const rangeText = options.range
    ? options.range.wholeDollarsOnly
      ? t("giftCards.wholeDollarsOnly", { min: chipMoney(options.range.min, currency), max: chipMoney(options.range.max, currency) })
      : t("giftCards.range", { min: formatMoney(options.range.min, currency), max: formatMoney(options.range.max, currency) })
    : null;
  const typedProblem = options.range ? amountProblem(customInput, options.range, currency) : null;
  const amountWhy =
    options.range && typedProblem
      ? t(`giftCards.amountProblem.${typedProblem}`, {
          min: formatMoney(options.range.min, currency),
          max: formatMoney(options.range.max, currency),
        })
      : rangeText;
  const maxDiscountBps =
    piggyFailed || ctxAnyFailed
      ? options.bestDiscountBps
      : Math.max(options.bestDiscountBps, merchant.bestDiscountBps);
  const activeDiscountBps = chosen && chosen.discountBps !== null && chosen.discountBps > 0 ? chosen.discountBps : 0;
  const headerDiscountBps = activeDiscountBps > 0 ? activeDiscountBps : maxDiscountBps;
  const loadError =
    piggyFailed && ctxOffers.length === 0 && effectiveBitrefill === null
      ? problem(piggyProducts.error, t("giftCards.providerError"))
      : ctxAnyFailed && ctxOffers.length === 0 && products === null && effectiveBitrefill === null
        ? problem(failedCtxQuery.error, t("giftCards.ctx.providerError"))
        : bitrefillFailed && ctxOffers.length === 0 && products === null && !cardsrelayHasAmounts
          ? problem(bitrefillDetail.error, t("giftCards.bitrefill.providerError"))
          : cardsrelayAnyFailed && !cardsrelayHasAmounts && ctxOffers.length === 0 && products === null && effectiveBitrefill === null
            ? problem(failedCardsrelayQuery.error, t("giftCards.cardsrelay.providerError"))
            : null;
  const needsPiggyOnlySignIn =
    !loading &&
    !hasFixed &&
    !hasRange &&
    merchant.ctx === null &&
    merchant.cardsrelayOffers.length === 0 &&
    merchant.piggy !== null &&
    !piggySignedIn;
  const dashUnavailable =
    !loading &&
    !loadError &&
    !hasFixed &&
    !hasRange &&
    !needsPiggyOnlySignIn &&
    effectiveBitrefill !== null &&
    effectiveBitrefill.inStock &&
    !effectiveBitrefill.supportsDash;
  const noStock =
    !loading &&
    !loadError &&
    !dashUnavailable &&
    !hasFixed &&
    !hasRange &&
    (merchant.piggy === null || piggySignedIn);

  return (
    <aside className="gift-detail-pane" aria-label={merchant.name} data-testid="gift-purchase-pane">
      <DashButton variant="tintedGray" size="small" className="gift-back" onClick={onClose} data-testid="gift-back">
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
          {pickedProvider !== null ? (
            <span className="gift-provider-list" data-testid="gift-merchant-providers">
              <ProviderIdentity provider={pickedProvider} context="soldBy" />
            </span>
          ) : (
            <MerchantProviders merchant={merchant} context="soldBy" />
          )}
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
      {dashUnavailable && <p className="field-hint">{t("giftCards.bitrefill.dashUnavailable")}</p>}
      {noStock && <p className="field-hint">{t("giftCards.noProducts")}</p>}

      {needsPiggyOnlySignIn && piggyAccount && (
        <PiggyAccountPanel walletId={wallet.walletId} status={piggyAccount} stored={piggyStored} compact />
      )}

      {!loading && (hasFixed || hasRange) && (
        <form className="form-stack" onSubmit={(e) => void submit(e)}>
          {catalogs.length > 1 && pickedProvider !== null && (
            <ProviderOfferPicker
              catalogs={catalogs}
              offers={offers}
              selected={pickedProvider}
              cents={cents !== null && cents > 0 ? cents : null}
              currency={currency}
              disabled={busy}
              onSelect={pickProvider}
            />
          )}
          {hasFixed && hasRange && (
            <div className="segmented" role="group" aria-label={t("giftCards.value", { currency })} data-testid="gift-amount-mode">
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
            <FormField label={t("giftCards.value", { currency })}>
              {() => {
                const visibleFixed = showAllFixed ? options.fixedValues : options.fixedValues.slice(0, 24);
                return (
                  <>
                    <div className="gift-chips" role="group" aria-label={t("giftCards.value", { currency })} data-testid="gift-fixed-chips">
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
                              userPickedMode.current = true;
                              setMode("fixed");
                              setFixedCents(c);
                              setError(null);
                            }}
                          >
                            <span>{chipMoney(c, currency)}</span>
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
                        variant="tintedBlue"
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
              label={t("giftCards.value", { currency })}
              hint={rangeText ?? undefined}
            >
              {(p) => (
                <>
                  <div className="gift-amount-input-wrap">
                    <span className="gift-amount-currency" aria-hidden="true">
                      {currency === "USD" ? "$" : currency}
                    </span>
                    <input
                      {...p}
                      inputMode={options.range!.wholeDollarsOnly ? "numeric" : "decimal"}
                      placeholder={t("giftCards.amountPlaceholder")}
                      value={customInput}
                      maxLength={8}
                      data-testid="gift-custom-input"
                      onChange={(e) => {
                        userPickedMode.current = true;
                        setMode("custom");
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
                              userPickedMode.current = true;
                              setMode("custom");
                              setCustomInput(
                                options.range!.wholeDollarsOnly
                                  ? String(Math.round(c / 100))
                                  : formatPlainAmount(c, currency),
                              );
                              setError(null);
                            }}
                          >
                            <span>{chipMoney(c, currency)}</span>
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
                  <dd>{formatMoney(cents, currency)}</dd>
                </div>
                <QuoteProviderRow offer={chosen} />
                {chosen.discountBps !== null && chosen.discountBps > 0 && (
                  <div className="gift-summary-row is-discount">
                    <dt>{t("giftCards.discountRow", { percent: formatDiscountBps(chosen.discountBps) })}</dt>
                    <dd>-{formatMoney(chosen.paymentCents !== null ? Math.max(0, cents - chosen.paymentCents) : savingsCents(cents, chosen.discountBps), currency)}</dd>
                  </div>
                )}
                {chosen.discountBps !== null && chosen.discountBps < 0 && chosen.paymentCents !== null && chosen.paymentCents > cents && (
                  <div className="gift-summary-row is-fee" data-testid="gift-fee-row">
                    <dt>{t("giftCards.feeRow", { percent: formatDiscountBps(chosen.discountBps) })}</dt>
                    <dd>+{formatMoney(chosen.paymentCents - cents, currency)}</dd>
                  </div>
                )}
                {chosen.paymentCents !== null ? (
                  <div className="gift-summary-row is-total">
                    <dt>{t("giftCards.youPayApprox")}</dt>
                    <dd>{formatMoneyWithCode(chosen.paymentCents, currency)}</dd>
                  </div>
                ) : (
                  <div className="gift-summary-row" data-testid="gift-estimate-unavailable">
                    <dt>{t("giftCards.youPayApprox")}</dt>
                    <dd className="field-hint">{t("giftCards.bitrefill.estimateUnavailable")}</dd>
                  </div>
                )}
              </dl>

              {offers.length > 1 &&
                !comparingRates &&
                !comparisonIncomplete &&
                preferredProvider === null &&
                offers.every((o) => o.discountBps !== null) && (
                <div className="gift-provider-note" data-testid="gift-provider-note" data-provider={chosen.provider}>
                  <ProviderIdentity provider={chosen.provider} />
                  <p>{t("giftCards.bestRateSelected")}</p>
                </div>
              )}
              {preferredProvider !== null && chosen.provider !== preferredProvider && (
                <p className="field-hint" role="status" data-testid="gift-preferred-unavailable">
                  {t("giftCards.preferredUnavailable", { preferred: providerName(preferredProvider), provider: providerName(chosen.provider) })}
                </p>
              )}
              {comparisonIncomplete && (
                <p className="field-hint" role="status" data-testid="gift-comparison-incomplete">
                  {t("giftCards.comparisonIncomplete")}
                </p>
              )}

              {needsBitrefillGuestEmail && (
                <div className="gift-guest-email" data-testid="bitrefill-guest-email">
                  <FormField
                    label={t("giftCards.bitrefill.receiptEmail")}
                    hint={t("giftCards.bitrefill.receiptEmailHint")}
                  >
                    {(p) => (
                      <input
                        {...p}
                        type="email"
                        required
                        maxLength={254}
                        autoComplete="email"
                        value={guestEmail}
                        data-testid="bitrefill-guest-email-input"
                        onChange={(e) => {
                          guestEmailTouched.current = true;
                          setGuestEmail(e.target.value);
                          setError(null);
                        }}
                      />
                    )}
                  </FormField>
                  {bitrefillAccount && (
                    bitrefillAuth.signingIn ? (
                      <div className="gift-inline-signin-row">
                        <p className="field-hint" role="status">{t("giftCards.bitrefill.signingIn")}</p>
                        <DashButton
                          variant="tintedGray"
                          size="small"
                          data-testid="bitrefill-cancel-sign-in"
                          onClick={bitrefillAuth.cancelSignIn}
                        >
                          {t("giftCards.bitrefill.cancelSignIn")}
                        </DashButton>
                      </div>
                    ) : (
                      <DashButton
                        variant="tintedBlue"
                        size="small"
                        className="gift-inline-signin-btn"
                        disabled={bitrefillAuth.busy}
                        data-testid="bitrefill-inline-signin"
                        onClick={() => void bitrefillAuth.startSignIn()}
                      >
                        {t("giftCards.bitrefill.signInInstead")}
                      </DashButton>
                    )
                  )}
                  {bitrefillAuth.error && <p className="form-problem" role="alert">{bitrefillAuth.error}</p>}
                </div>
              )}
            </>
          )}

          {wallet.watchOnly && <p className="field-hint">{t("giftCards.watchOnly")}</p>}
          {short && !busy && <InsufficientNote short={short} network={network} />}
          {error && <p className="form-problem" role="alert">{error}</p>}

          <ActionBar className="action-bar-inline">
          <DashButton
            type="submit"
            variant="filledBlue"
            size="large"
            className="gift-cta-full"
            disabled={blocker !== null}
            why={
              blocker === "receipt"
                ? t("giftCards.bitrefill.receiptEmailRequired")
                : blocker === "amount" && activeMode === "custom" && customInput.trim() !== ""
                  ? amountWhy ?? undefined
                  : undefined
            }
            data-testid="gift-quote-submit"
          >
            {busy ? t("giftCards.gettingQuote") : blocker === "comparing" ? t("giftCards.comparingRates") : t("giftCards.quote")}
          </DashButton>
          </ActionBar>
          {chosen && comparingRates && <p className="field-hint" role="status">{t("giftCards.comparingRates")}</p>}
          {altBitrefillOffer && !busy && (
            <DashButton
              variant="tintedGray"
              size="small"
              className="gift-cta-full"
              data-testid="gift-switch-bitrefill-guest"
              onClick={() => pickProvider("bitrefill")}
            >
              {altBitrefillOffer.accountSignedIn
                ? altBitrefillOffer.paymentCents !== null
                  ? t("giftCards.bitrefill.buyAccountAt", {
                      total: formatMoneyWithCode(altBitrefillOffer.paymentCents, altBitrefillOffer.currency),
                    })
                  : t("giftCards.bitrefill.buyAccount")
                : altBitrefillOffer.paymentCents !== null
                  ? t("giftCards.bitrefill.buyGuestAt", {
                      total: formatMoneyWithCode(altBitrefillOffer.paymentCents, altBitrefillOffer.currency),
                    })
                  : t("giftCards.bitrefill.buyGuest")}
            </DashButton>
          )}
          {canSwitchBackToBest && !busy && (
            <DashButton
              variant="tintedBlue"
              size="small"
              className="gift-inline-signin-btn"
              data-testid="gift-switch-best-offer"
              onClick={() => pickProvider(null)}
            >
              {t("giftCards.bitrefill.switchBackToBest")}
            </DashButton>
          )}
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

      {authNeeded === "cardsrelay" && cardsrelayAccount && !cardsrelaySignedIn && (
        <CardsRelayAccountPanel
          walletId={wallet.walletId}
          status={cardsrelayAccount}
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
      {details}
    </aside>
  );
}
