import { useId } from "react";
import { useT } from "../../i18n";
import ctxLogo from "./assets/ctx.svg";
import {
  formatDiscountBps,
  formatMoney,
  formatMoneyWithCode,
  type ProviderCatalog,
  type ProviderId,
  type ProviderOffer,
  type UnifiedMerchant,
} from "./model";

/** Logos that spell the provider's name. */
const WORDMARKS: Partial<Record<ProviderId, string>> = { ctx: ctxLogo };

const NAME_KEYS = {
  ctx: "giftCards.ctxName",
  piggy: "giftCards.piggyName",
  bitrefill: "giftCards.bitrefillName",
  cardsrelay: "giftCards.cardsrelayName",
} as const;

export function useProviderName(): (provider: ProviderId) => string {
  const t = useT();
  return (provider) => t(NAME_KEYS[provider]);
}

/** The providers that list this merchant, in the order the list row and detail page show them. */
export function merchantProviders(merchant: UnifiedMerchant): ProviderId[] {
  const out: ProviderId[] = [];
  if (merchant.ctxOffers.length > 0) out.push("ctx");
  if (merchant.piggy) out.push("piggy");
  if (merchant.bitrefill) out.push("bitrefill");
  if (merchant.cardsrelayOffers.length > 0) out.push("cardsrelay");
  return out;
}

/** A seller said once: CTX's logo spells its name, so it stands alone (named for screen readers);
 * the others by name, without a mark beside it. */
export function ProviderIdentity({ provider, context }: {
  provider: ProviderId;
  context?: "soldBy" | "paymentGoesTo";
}) {
  const t = useT();
  const name = t(NAME_KEYS[provider]);
  const wordmark = WORDMARKS[provider];
  const said = context === "soldBy" ? t("giftCards.soldBy", { provider: name }) : context === "paymentGoesTo" ? t("giftCards.paymentGoesTo", { provider: name }) : name;
  return (
    <span className="gift-provider" data-provider={provider} data-testid={`gift-provider-${provider}`}>
      {wordmark && !context ? (
        <img src={wordmark} className="gift-provider-logo" alt={name} />
      ) : (
        <span className="gift-provider-name">{said}</span>
      )}
    </span>
  );
}

export function MerchantProviders({ merchant, context }: { merchant: UnifiedMerchant; context?: "soldBy" }) {
  return (
    <span className="gift-provider-list" data-testid="gift-merchant-providers">
      {merchantProviders(merchant).map((p) => <ProviderIdentity key={p} provider={p} context={context} />)}
    </span>
  );
}

function useDenominations(): (catalog: ProviderCatalog, currency: string) => string {
  const t = useT();
  return (catalog, currency) => {
    const shown = catalog.fixedValues.slice(0, 5).map((v) => formatMoney(v, currency));
    if (catalog.fixedValues.length > 5) shown.push(t("giftCards.moreValues", { count: catalog.fixedValues.length - 5 }));
    if (catalog.range) shown.push(t("giftCards.range", { min: formatMoney(catalog.range.min, currency), max: formatMoney(catalog.range.max, currency) }));
    return shown.join(t("common.listSeparator"));
  };
}

/** Every provider that sells this merchant, side by side; picking one re-quotes with it. An offer
 * that does not sell the chosen amount cannot be picked. */
export function ProviderOfferPicker({ catalogs, offers, selected, cents, currency, disabled, onSelect }: {
  catalogs: readonly ProviderCatalog[];
  offers: readonly ProviderOffer[];
  selected: ProviderId;
  cents: number | null;
  currency: string;
  disabled?: boolean;
  onSelect: (provider: ProviderId) => void;
}) {
  const t = useT();
  const group = useId();
  const denominations = useDenominations();
  return (
    <fieldset className="gift-offers" data-testid="gift-provider-offers">
      <legend className="detail-label">{t("giftCards.providerOffers")}</legend>
      {catalogs.map((catalog) => {
        const offer = cents === null ? null : offers.find((o) => o.provider === catalog.provider) ?? null;
        const unavailable = cents !== null && offer === null;
        const discountBps = offer ? offer.discountBps : catalog.discountBps;
        const upTo = offer === null && catalog.discountVaries;
        return (
          <label
            key={catalog.provider}
            className="gift-offer"
            data-testid={`gift-offer-${catalog.provider}`}
            data-selected={selected === catalog.provider || undefined}
            data-disabled={unavailable || undefined}
          >
            <input
              type="radio"
              name={`${group}-provider`}
              value={catalog.provider}
              checked={selected === catalog.provider}
              disabled={disabled || unavailable}
              onChange={() => onSelect(catalog.provider)}
            />
            <span className="gift-offer-body">
              <ProviderIdentity provider={catalog.provider} />
              {discountBps !== null && (
                <span className="gift-offer-discount">
                  {discountBps > 0
                    ? t(upTo ? "giftCards.saveUpTo" : "giftCards.saveBadge", { percent: formatDiscountBps(discountBps) })
                    : discountBps < 0
                      ? t("giftCards.premiumBadge", { percent: formatDiscountBps(discountBps) })
                      : t("giftCards.noDiscount")}
                </span>
              )}
              <span className="gift-offer-values">{denominations(catalog, currency)}</span>
              {unavailable && <span className="gift-offer-values">{t("giftCards.offerNotThisAmount")}</span>}
              {offer && offer.paymentCents !== null && (
                <span className="gift-offer-total">{t("giftCards.offerTotal", { total: formatMoneyWithCode(offer.paymentCents, currency) })}</span>
              )}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

/** The quote's "Sold by" row: always the provider whose offer is being quoted and paid. */
export function QuoteProviderRow({ offer }: { offer: ProviderOffer }) {
  const t = useT();
  return (
    <div className="gift-summary-row" data-testid="gift-summary-provider" data-provider={offer.provider}>
      <dt>{t("giftCards.paymentRecipient")}</dt>
      <dd><ProviderIdentity provider={offer.provider} /></dd>
    </div>
  );
}
