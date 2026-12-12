// One merchant: how it takes Dash, its gift card sellers and discounts (the providers' live offers
// when one sells it, else the directory's), and its locations nearest first, each with directions
// and a call. The actions pay in Dash and buy a gift card, which starts here.

import type { Coord, ExploreLocation, MerchantDetail, MerchantSummary, ProviderOffer } from "../../api/generated/types";
import { openPayForm } from "../../app/ui";
import { ActionBar } from "../../components/ActionBar";
import { DashButton } from "../../components/basics";
import { discountText, liveSellers, sellerId } from "../../explore/model";
import { useMerchant } from "../../explore/queries";
import { useT } from "../../i18n";
import ctxLogo from "../giftCards/assets/ctx.svg";
import type { UnifiedMerchant } from "../giftCards/model";
import { ExploreLogo, MerchantBadges, RowActions, useDistance } from "./parts";

/** What buying a gift card can do for a merchant: its live offer, PiggyCards' sign-in when that is
 * the missing step, or wait while the providers' lists load. */
export interface GiftActions {
  offer: UnifiedMerchant | null;
  loading: boolean;
  /** Offered when PiggyCards sells this merchant and its account is not signed in. */
  piggySignIn: (() => void) | null;
  onBuy: (m: UnifiedMerchant) => void;
}

export function MerchantDetailView({ net, id, at, gift, inSheet = false }: { net: string; id: string; at: Coord | null; gift: GiftActions; inSheet?: boolean }) {
  const t = useT();
  const detail = useMerchant(net, id, at);
  if (detail.isPending)
    return (
      <div className="explore-detail is-loading" aria-busy="true" data-testid="explore-detail-loading">
        <span className="explore-logo is-large skeleton-block" />
        <span className="skeleton-line" style={{ width: "50%" }} />
        <span className="skeleton-line is-short" />
      </div>
    );
  if (detail.isError || !detail.data)
    return (
      <div className="explore-detail" role="alert" data-testid="explore-detail-missing">
        <p className="explore-muted">{detail.isError ? t("explore.list.failed") : t("explore.merchant.notFound")}</p>
      </div>
    );
  return <Detail net={net} d={detail.data} gift={gift} inSheet={inSheet} />;
}

function Detail({ net, d, gift, inSheet }: { net: string; d: MerchantDetail; gift: GiftActions; inSheet: boolean }) {
  const t = useT();
  const distance = useDistance();
  const m = d.summary;
  const nearest = d.locations[0] ?? null;
  const dash = m.payment === "dash";
  const offer = gift.offer;
  // The live offers, and the directory's word for a seller they lack (PiggyCards before sign-in).
  const live = offer ? liveSellers(offer) : [];
  const sellers = [...live, ...d.providers.filter((p) => !live.some((l) => sellerId(l.provider) === sellerId(p.provider)))];
  const piggySignIn = !offer && d.providers.some((p) => sellerId(p.provider) === "piggy") ? gift.piggySignIn : null;
  const kindLine =
    m.kind === "online" ? t("explore.merchant.online") : m.kind === "both" ? t("explore.merchant.onlineAndStores") : t("explore.merchant.locations", { count: m.locations });
  return (
    <div className="explore-detail" data-testid="explore-detail">
      <header className="explore-detail-head">
        <ExploreLogo net={net} id={m.merchantId} name={m.name} hasLogo={m.hasLogo} size="large" />
        <div className="explore-detail-title">
          {!inSheet && <h2 data-testid="explore-detail-name">{m.name}</h2>}
          <p className="explore-muted">
            {kindLine}
            {nearest?.distanceKm != null && ` · ${t("explore.merchant.away", { distance: distance(nearest.distanceKm) ?? "" })}`}
          </p>
          <MerchantBadges m={m} gift={offer !== null} discountBps={Math.max(m.discountBps, offer?.bestDiscountBps ?? 0)} />
        </div>
      </header>

      <RowActions
        kind="merchant"
        id={nearest?.id ?? m.rowId}
        coord={nearest?.coord ?? null}
        label={m.name}
        website={d.website !== null}
        phone={(nearest ? nearest.phone : d.phone) !== null}
        testId="explore-detail-actions"
      />

      {sellers.length > 0 && <Sellers providers={sellers} />}

      <Locations m={m} locations={d.locations} />

      {(dash || offer || gift.loading || piggySignIn) && (
        <ActionBar className="explore-detail-cta">
          {dash && (
            <DashButton variant="filledBlue" size="large" fill data-testid="explore-pay" onClick={() => openPayForm()}>
              {t("explore.merchant.payNow")}
            </DashButton>
          )}
          {offer ? (
            <DashButton variant={dash ? "tintedBlue" : "filledBlue"} size="large" fill data-testid="explore-buy-gift-card" onClick={() => gift.onBuy(offer)}>
              {t("explore.merchant.buyGiftCard")}
            </DashButton>
          ) : piggySignIn ? (
            <DashButton variant={dash ? "tintedBlue" : "filledBlue"} size="large" fill data-testid="explore-piggy-sign-in" onClick={piggySignIn}>
              {t("giftCards.piggySignIn")}
            </DashButton>
          ) : (
            !dash &&
            gift.loading && (
              <DashButton variant="filledBlue" size="large" fill data-testid="explore-buy-gift-card" disabled>
                {t("explore.merchant.buyGiftCard")}
              </DashButton>
            )
          )}
        </ActionBar>
      )}
    </div>
  );
}

/** A place's two lines: its street, then its city and region; a place the directory gives no
 * address for reads as the merchant's name. */
export function placeLines(l: Pick<ExploreLocation, "address" | "city" | "territory">, name: string): [string, string] {
  const parts = [l.address[0], l.city, l.territory].map((p) => p?.trim() ?? "").filter((p, i, all) => p !== "" && all.indexOf(p) === i);
  return parts.length === 0 ? [name, ""] : [parts[0], parts.slice(1).join(", ")];
}

/** The merchant's places, nearest first, each with its distance, directions and a call. */
function Locations({ m, locations }: { m: MerchantSummary; locations: readonly ExploreLocation[] }) {
  const t = useT();
  const distance = useDistance();
  if (locations.length === 0) return null;
  return (
    <section className="explore-detail-section">
      <h3>{locations[0].distanceKm != null ? t("explore.merchant.nearest") : t("explore.merchant.allLocations")}</h3>
      <ul className="explore-locations" role="list" data-testid="explore-locations">
        {locations.map((l) => {
          const [street, place] = placeLines(l, m.name);
          return (
            <li key={l.id} className="explore-location-row">
              <span className="explore-location-address">
                <span>{street}</span>
                {place && <span className="explore-muted">{place}</span>}
              </span>
              {l.distanceKm != null && <span className="explore-row-distance">{distance(l.distanceKm)}</span>}
              <RowActions kind="merchant" id={l.id} coord={l.coord} label={m.name} website={false} phone={l.phone !== null} testId={`explore-location-${l.id}`} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Where a merchant bought by gift card is, under its purchase: how far, directions, its website,
 * a call, and its places. Nothing while the directory reads it. */
export function MerchantPlaces({ net, id, at }: { net: string; id: string; at: Coord | null }) {
  const t = useT();
  const distance = useDistance();
  const detail = useMerchant(net, id, at);
  const d = detail.data;
  if (!d) return null;
  const m = d.summary;
  const nearest = d.locations[0] ?? null;
  const kindLine =
    m.kind === "online" ? t("explore.merchant.online") : m.kind === "both" ? t("explore.merchant.onlineAndStores") : t("explore.merchant.locations", { count: m.locations });
  return (
    <div className="explore-detail gift-merchant-places" data-testid="gift-merchant-places">
      <p className="explore-muted">
        {kindLine}
        {nearest?.distanceKm != null && ` · ${t("explore.merchant.away", { distance: distance(nearest.distanceKm) ?? "" })}`}
      </p>
      <RowActions
        kind="merchant"
        id={nearest?.id ?? m.rowId}
        coord={nearest?.coord ?? null}
        label={m.name}
        website={d.website !== null}
        phone={(nearest ? nearest.phone : d.phone) !== null}
        testId="gift-merchant-actions"
      />
      <Locations m={m} locations={d.locations} />
    </div>
  );
}

/** The gift card sellers side by side, the best discount first: one row each, its saving at the
 * end. */
function Sellers({ providers }: { providers: ProviderOffer[] }) {
  const t = useT();
  const sorted = [...providers].sort((a, b) => b.discountBps - a.discountBps);
  const best = sorted.length > 1 && sorted[0].discountBps > sorted[1].discountBps ? sorted[0].provider : null;
  return (
    <section className="explore-detail-section">
      <h3>{t("explore.merchant.sellers")}</h3>
      <ul className="explore-sellers" role="list" data-testid="explore-sellers">
        {sorted.map((p) => {
          return (
            <li key={p.provider} className={`explore-seller${p.provider === best ? " is-best" : ""}`} data-testid="explore-seller">
              <span className="explore-seller-name">
                <SellerMark provider={p.provider} />
                {p.denominations && <span className="explore-muted explore-seller-kind">{p.denominations === "fixed" ? t("explore.merchant.fixed") : t("explore.merchant.range")}</span>}
              </span>
              <span className="explore-seller-end">
                {p.provider === best && <span className="explore-badge is-best">{t("explore.merchant.best")}</span>}
                {p.discountBps > 0 && <span className="explore-seller-saving">{t("explore.merchant.discount", { percent: discountText(p.discountBps) })}</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A seller, said once: CTX's logo is its name (and carries it for screen readers); the others
 * by name. */
function SellerMark({ provider }: { provider: string }) {
  const t = useT();
  const id = sellerId(provider);
  if (id === "ctx") return <img src={ctxLogo} className="explore-seller-logo is-wordmark" alt={t("giftCards.ctxName")} />;
  return <span className="explore-seller-mark">{id === "piggy" ? t("giftCards.piggyName") : id === "bitrefill" ? t("giftCards.bitrefillName") : id === "cardsrelay" ? t("giftCards.cardsrelayName") : provider}</span>;
}
