// Stores: one list of places to spend, nearby, online or all. The directory's merchants and the gift
// card providers' merchants are one set (explore/merge.ts): a row says what applies, "Dash
// accepted", "Gift card" and the best saving, and the filters choose either. A window shows the
// list and the chosen merchant side by side; a phone opens the merchant in a sheet. Buying a gift
// card starts from the merchant; My gift cards sits beside the filters.

import { useDeferredValue, useMemo, useState } from "react";
import type { ExploreSort, MerchantScope, MerchantSummary, NetworkInfo, WalletSummary } from "../../api/generated/types";
import { useCompact } from "../../app/layout";
import { useSubPage } from "../../app/navigation";
import { DashButton } from "../../components/basics";
import { Sheet } from "../../components/sheet";
import { mergeStoreRows, rowDiscount, type StoreRow } from "../../explore/merge";
import { DEFAULT_SPEND_FILTERS, distanceUnit, filtersChanged, merchantQuery, monogram, monogramTone, nearestLine, radiusSteps, type SpendFilters } from "../../explore/model";
import { useCachedLogos, useGiftCardNames, useMerchants, useTerritories } from "../../explore/queries";
import { useT } from "../../i18n";
import { GiftAccountsSheet, GiftBuyPane, setGiftCountry, useGiftCatalog, useGiftCountry } from "../giftCards/GiftCards";
import { MerchantLogo } from "../giftCards/MerchantLogo";
import { SUPPORTED_COUNTRIES, type UnifiedMerchant } from "../giftCards/model";
import { useGiftCardsAutoOn } from "./giftAutoOn";
import { MapBox, mapSupported, type MapPoint } from "./map/MapBox";
import { MerchantDetailView, MerchantPlaces, type GiftActions } from "./MerchantDetail";
import { DropdownField, EXPLORE_ICONS, ExploreLogo, Glyph20, LocationBar, MerchantBadges, PlaceSheet, PNG_DATA_URL, SearchBox, SkeletonRows, useDistance, useExploreSpot } from "./parts";

let lastScope: MerchantScope = "nearby";
let lastFilters: SpendFilters = DEFAULT_SPEND_FILTERS;

const GIFT_GLYPH = <path d="M3.5 8h13v8.5a.8.8 0 0 1-.8.8H4.3a.8.8 0 0 1-.8-.8V8Zm-1-3h15v3h-15zM10 5v12.3M10 5C9 3 6.5 2.6 6 4c-.4 1.2 1.6 1 4 1Zm0 0c1-2 3.5-2.4 4-1 .4 1.2-1.6 1-4 1Z" />;

export function SpendTab({
  net,
  wallet,
  network,
  onMyCards,
  everything = false,
}: {
  net: string;
  wallet: WalletSummary;
  network: NetworkInfo;
  onMyCards: () => void;
  /** Opens on every merchant (All, any payment, anywhere), whatever was chosen last. */
  everything?: boolean;
}) {
  const t = useT();
  const compact = useCompact();
  const spot = useExploreSpot();
  const [scope, setScopeState] = useState<MerchantScope>(() => (everything ? (lastScope = "all") : lastScope));
  const [filters, setFiltersState] = useState<SpendFilters>(() => (everything ? (lastFilters = { ...lastFilters, payment: "any", territory: null }) : lastFilters));
  const [text, setText] = useState("");
  const query = useDeferredValue(text);
  const [placeOpen, setPlaceOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [buying, setBuying] = useState<{ merchant: UnifiedMerchant; place: MerchantSummary | null } | null>(null);
  // Each start of a purchase is a fresh one, even for the merchant already open.
  const [buyRun, setBuyRun] = useState(0);
  const [unit] = useState(() => distanceUnit());
  const distance = useDistance();
  // The first time the list shows on a network, gift cards turn on (giftAutoOn.ts).
  useGiftCardsAutoOn(network, true);
  const catalog = useGiftCatalog(wallet, network);
  const setScope = (s: MerchantScope) => {
    lastScope = s;
    setScopeState(s);
  };
  const setFilters = (f: SpendFilters) => {
    lastFilters = f;
    setFiltersState(f);
  };
  const needsPlace = scope === "nearby" && !spot;
  const at = scope === "online" ? null : (spot?.at ?? null);
  const q = merchantQuery(query, scope, filters, at, unit, 0);
  const list = useMerchants(net, q, !needsPlace);
  const items = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  // Provider merchants join only All and Online, unfiltered by Dash or a region: there the
  // directory's gift card names, read up front, keep the count and the rows from moving.
  const providerRows = catalog.merchants.length > 0 && scope !== "nearby" && filters.payment !== "dash" && !filters.territory;
  const giftNames = useGiftCardNames(net, q, !needsPlace && providerRows);
  const merged = useMemo(
    () =>
      mergeStoreRows(items, !list.hasNextPage, catalog.merchants, {
        text: query,
        scope,
        payment: filters.payment,
        sort: filters.sort,
        located: at !== null,
        territory: scope === "nearby" ? null : filters.territory,
      }, giftNames.data ?? null),
    [items, list.hasNextPage, catalog.merchants, query, scope, filters.payment, filters.sort, at, filters.territory, giftNames.data],
  );
  // Until the first names are in, a provider row may be a directory merchant on a later page: those
  // rows and the count wait for them (a later search keeps the last names meanwhile).
  const namesPending = providerRows && giftNames.isPending;
  const rows = needsPlace ? [] : namesPending ? merged.rows.filter((r) => r.directory) : merged.rows;
  const total = (list.data?.pages[0]?.total ?? 0) + merged.count;
  const changed = filtersChanged(filters, scope);
  const split = !compact;
  const selected = chosen ?? (split ? (rows[0]?.key ?? null) : null);
  const selectedRow = rows.find((r) => r.key === selected) ?? null;
  const located = useMemo(() => (scope === "online" ? [] : items.filter((m) => m.nearest?.coord)), [items, scope]);
  const logos = useCachedLogos(
    net,
    located.filter((m) => m.hasLogo).map((m) => m.merchantId),
  );
  const points = useMemo(
    (): MapPoint[] =>
      located.map((m) => {
        const logo = logos.get(m.merchantId) ?? null;
        return { id: `d:${m.merchantId}`, at: m.nearest!.coord!, kind: "merchant", label: m.name, text: monogram(m.name), tone: monogramTone(m.name), logo: logo && PNG_DATA_URL.test(logo) ? logo : null };
      }),
    [located, logos],
  );
  const buy = (m: UnifiedMerchant, place: MerchantSummary | null = null) => {
    if (!split) setChosen(null);
    setBuying({ merchant: m, place });
    setBuyRun((n) => n + 1);
  };
  // A merchant with a live gift card offer opens its purchase, its places under it: a known
  // merchant's card is two taps from the search. Any other opens its card. A pin opens the same.
  const open = (row: StoreRow) => {
    setChosen(row.key);
    if (row.gift) buy(row.gift, row.directory);
    else setBuying(null);
  };
  const pinned = (key: string) => {
    const row = rows.find((r) => r.key === key);
    if (row) return open(row);
    setBuying(null);
    setChosen(key);
  };
  useSubPage(!split && buying !== null, buying?.merchant.name ?? "", () => setBuying(null));
  const giftActions = (row: StoreRow | null): GiftActions => ({
    offer: row?.gift ?? null,
    loading: catalog.loading,
    piggySignIn: catalog.piggySupported && !catalog.piggySignedIn ? () => setAccountsOpen(true) : null,
    onBuy: (m) => buy(m, row?.directory ?? null),
  });
  const map = at && !needsPlace && scope !== "online" && mapSupported() && (
    <MapBox points={points} center={at} selected={selected} onSelect={pinned} testId="explore-map" />
  );
  const counted = needsPlace || list.isPending || namesPending ? null : t("explore.list.results", { count: total });

  const header = (
    <div className="explore-controls">
      <div className="explore-search-row">
        <SearchBox value={text} onChange={setText} label={t("explore.search.merchants")} testId="explore-search" />
        <button type="button" className="explore-filter-button" data-testid="explore-filters" aria-haspopup="dialog" aria-label={t("explore.filters.open")} onClick={() => setFiltersOpen(true)}>
          <Glyph20>{EXPLORE_ICONS.filter}</Glyph20>
          <span>{t("explore.filters.open")}</span>
          {changed > 0 && <span className="explore-filter-count">{changed}</span>}
        </button>
        {catalog.on && (
          <button type="button" className="explore-filter-button explore-my-cards" data-testid="explore-my-cards" aria-label={t("giftCards.myCards")} onClick={onMyCards}>
            <Glyph20>{GIFT_GLYPH}</Glyph20>
          </button>
        )}
      </div>
      <div className="segmented explore-scope" role="group" aria-label={t("explore.scope.label")} data-testid="explore-scope">
        {(["nearby", "online", "all"] as const).map((s) => (
          <button key={s} type="button" className="segment" aria-pressed={scope === s} data-testid={`explore-scope-${s}`} onClick={() => setScope(s)}>
            {t(`explore.scope.${s}`)}
          </button>
        ))}
      </div>
      <LocationBar current={spot} place={scope !== "online"} count={counted} onChange={() => setPlaceOpen(true)} testId="explore-location" />
    </div>
  );

  let body;
  if (needsPlace)
    body = (
      <div className="explore-empty card-l1" data-testid="explore-need-place">
        <span className="explore-empty-icon" aria-hidden="true">
          <Glyph20>{EXPLORE_ICONS.pin}</Glyph20>
        </span>
        <DashButton variant="filledBlue" data-testid="explore-set-place" onClick={() => setPlaceOpen(true)}>
          {t("explore.location.choose")}
        </DashButton>
      </div>
    );
  else if (list.isError)
    body = (
      <div className="explore-empty card-l1" role="alert" data-testid="explore-list-failed">
        <h3>{t("explore.list.failed")}</h3>
        <DashButton variant="tintedBlue" onClick={() => void list.refetch()}>
          {t("explore.setup.retry")}
        </DashButton>
      </div>
    );
  else if (list.isPending) body = <SkeletonRows />;
  else if (rows.length === 0)
    body = (
      <div className="explore-empty card-l1" data-testid="explore-empty">
        <h3>{t("explore.list.emptyTitle")}</h3>
        <p className="explore-muted">
          {query.trim()
            ? t("explore.list.emptySearch", { text: query.trim() })
            : scope === "nearby"
              ? t("explore.list.emptyNearby", { distance: distance(radiusSteps(unit)[filters.radiusStep].km) ?? "" })
              : t("explore.list.emptyFiltered")}
        </p>
        {changed > 0 && (
          <DashButton variant="tintedBlue" onClick={() => setFilters(DEFAULT_SPEND_FILTERS)}>
            {t("explore.list.clearFilters")}
          </DashButton>
        )}
      </div>
    );
  else
    body = (
      <>
        <ul className="explore-list card-l1" role="list" data-testid="explore-merchants" aria-busy={list.isFetching}>
          {rows.map((r) => (
            <MerchantRow
              key={r.key}
              net={net}
              row={r}
              wallet={wallet}
              catalog={catalog}
              selected={split && r.key === selected}
              onOpen={() => open(r)}
              distance={distance(r.directory?.nearest?.distanceKm)}
              sort={filters.sort}
            />
          ))}
        </ul>
        {list.hasNextPage && (
          <DashButton variant="tintedGray" fill className="explore-more" data-testid="explore-more" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
            {list.isFetchingNextPage ? t("explore.list.loading") : t("explore.list.more")}
          </DashButton>
        )}
      </>
    );

  // "Choose another store": back to every merchant.
  const otherStore = () => {
    setBuying(null);
    setText("");
    setScope("all");
    setFilters({ ...filters, payment: "any", territory: null });
  };
  const buyPane = buying && (
    <GiftBuyPane
      key={buyRun}
      wallet={wallet}
      network={network}
      merchant={buying.merchant}
      onClose={() => setBuying(null)}
      onOtherStore={otherStore}
      details={buying.place && <MerchantPlaces net={net} id={buying.place.merchantId} at={at} />}
    />
  );
  const countryChoices = catalog.bitrefillSupported ? SUPPORTED_COUNTRIES.map((c) => ({ value: c.code, label: `${c.name} (${c.currency})` })) : null;
  if (!split && buyPane) return <div className="explore-buying">{buyPane}</div>;
  return (
    <div className={split ? "explore-split" : "explore-stack"}>
      <div className="explore-list-pane">
        {split ? header : map}
        <div className={map && !split ? "explore-sheet" : "explore-sheet-off"}>
          {split ? map : header}
          {body}
        </div>
      </div>
      {split &&
        (buyPane ?? (
          <aside className="explore-detail-pane card-l1" aria-label={t("explore.tabs.spend")} data-testid="explore-detail-pane">
            {selectedRow?.directory ? (
              <MerchantDetailView key={selectedRow.key} net={net} id={selectedRow.directory.merchantId} at={at} gift={giftActions(selectedRow)} />
            ) : (
              <div className="explore-detail-empty">
                <Glyph20 className="explore-detail-empty-glyph">{EXPLORE_ICONS.store}</Glyph20>
              </div>
            )}
          </aside>
        ))}
      {!split && selectedRow?.directory && (
        <Sheet title={selectedRow.name} onClose={() => setChosen(null)} width="large" testId="explore-merchant-sheet">
          <MerchantDetailView net={net} id={selectedRow.directory.merchantId} at={at} gift={giftActions(selectedRow)} inSheet />
        </Sheet>
      )}
      {accountsOpen && <GiftAccountsSheet wallet={wallet} catalog={catalog} onClose={() => setAccountsOpen(false)} />}
      {placeOpen && <PlaceSheet net={net} onClose={() => setPlaceOpen(false)} />}
      {filtersOpen && <FilterSheet net={net} scope={scope} value={filters} countries={countryChoices} onApply={setFilters} onClose={() => setFiltersOpen(false)} />}
    </div>
  );
}

function MerchantRow({ net, row, wallet, catalog, selected, onOpen, distance, sort }: {
  net: string;
  sort: ExploreSort;
  row: StoreRow;
  wallet: WalletSummary;
  catalog: ReturnType<typeof useGiftCatalog>;
  selected: boolean;
  onOpen: () => void;
  distance: string | null;
}) {
  const t = useT();
  const m = row.directory;
  const line = !m || m.kind === "online" ? t("explore.merchant.online") : nearestLine(m);
  return (
    <li>
      <button type="button" className="explore-row" aria-current={selected || undefined} data-testid="explore-merchant-row" data-gift-key={row.gift?.key} onClick={onOpen}>
        {m ? (
          <ExploreLogo net={net} id={m.merchantId} name={m.name} hasLogo={m.hasLogo} />
        ) : (
          <MerchantLogo walletId={wallet.walletId} networkDir={net} merchant={row.gift!} piggySignedIn={catalog.piggySignedIn} piggyCatalogReady={catalog.piggyCatalogReady} />
        )}
        <span className="explore-row-text">
          <span className="explore-row-title">{row.name}</span>
          <span className="explore-row-sub">{line}</span>
          <MerchantBadges m={m} gift={row.gift !== null} discountBps={rowDiscount(row, sort)} />
        </span>
        <span className="explore-row-end">
          {distance && <span className="explore-row-distance">{distance}</span>}
          <Glyph20 className="explore-chevron">{EXPLORE_ICONS.chevron}</Glyph20>
        </span>
      </button>
    </li>
  );
}

function FilterSheet({ net, scope, value, countries, onApply, onClose }: {
  net: string;
  scope: MerchantScope;
  value: SpendFilters;
  countries: { value: string; label: string }[] | null;
  onApply: (f: SpendFilters) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [f, setF] = useState(value);
  const [where, setWhere] = useState(useGiftCountry());
  const [unit] = useState(() => distanceUnit());
  const territories = useTerritories(net, scope !== "nearby");
  const choice = <K extends keyof SpendFilters>(key: K, options: { v: SpendFilters[K]; label: string }[], label: string, testId: string) => (
    <fieldset className="explore-filter-group">
      <legend>{label}</legend>
      <div className="segmented explore-segmented-fill" role="group" data-testid={testId}>
        {options.map((o) => (
          <button key={String(o.v)} type="button" className="segment" aria-pressed={f[key] === o.v} onClick={() => setF({ ...f, [key]: o.v })}>
            {o.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
  return (
    <Sheet title={t("explore.filters.title")} onClose={onClose} width="small" testId="explore-filter-sheet">
      <div className="explore-filter-body">
        {choice(
          "payment",
          [
            { v: "any", label: t("explore.filters.paymentAny") },
            { v: "dash", label: t("explore.filters.paymentDash") },
            { v: "giftCard", label: t("explore.filters.paymentGiftCard") },
          ],
          t("explore.filters.payment"),
          "explore-filter-payment",
        )}
        {choice(
          "sort",
          [
            { v: "distance", label: t("explore.filters.sortDistance") },
            { v: "name", label: t("explore.filters.sortName") },
            { v: "discount", label: t("explore.filters.sortDiscount") },
          ],
          t("explore.filters.sort"),
          "explore-filter-sort",
        )}
        {scope === "nearby" &&
          choice(
            "radiusStep",
            radiusSteps(unit).map((r, i) => ({ v: i, label: t(unit === "mi" ? "explore.units.mi" : "explore.units.km", { n: r.shown }) })),
            t("explore.filters.radius"),
            "explore-filter-radius",
          )}
        {scope !== "nearby" && (
          <div className="explore-filter-group">
            <span className="explore-field-label">{t("explore.filters.region")}</span>
            <DropdownField
              value={f.territory ?? ""}
              options={[{ value: "", label: t("explore.filters.regionAny") }, ...(territories.data ?? []).map((r) => ({ value: r, label: r }))]}
              onPick={(v) => setF({ ...f, territory: v || null })}
              label={t("explore.filters.region")}
              testId="explore-filter-region"
            />
          </div>
        )}
        {countries && (
          <div className="explore-filter-group">
            <span className="explore-field-label">{t("giftCards.countryLabel")}</span>
            <DropdownField value={where} options={countries} onPick={setWhere} label={t("giftCards.countryLabel")} testId="gift-country-select" />
          </div>
        )}
        <div className="sheet-actions">
          <DashButton variant="tintedGray" onClick={() => setF(DEFAULT_SPEND_FILTERS)}>
            {t("explore.filters.reset")}
          </DashButton>
          <DashButton
            variant="filledBlue"
            data-testid="explore-filter-apply"
            onClick={() => {
              onApply(f);
              setGiftCountry(where);
              onClose();
            }}
          >
            {t("explore.filters.apply")}
          </DashButton>
        </div>
      </div>
    </Sheet>
  );
}
