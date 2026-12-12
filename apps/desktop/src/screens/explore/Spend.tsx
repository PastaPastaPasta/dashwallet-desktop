// Where to Spend: merchants that take Dash or sell Dash gift cards, nearby, online or all, with a
// search as you type and a filter sheet. A window shows the list and the chosen merchant side by
// side; a phone opens the merchant in a sheet.

import { useDeferredValue, useMemo, useState } from "react";
import type { MerchantScope, MerchantSummary } from "../../api/generated/types";
import { useCompact } from "../../app/layout";
import { DashButton } from "../../components/basics";
import { Sheet } from "../../components/sheet";
import { DEFAULT_SPEND_FILTERS, distanceUnit, filtersChanged, merchantQuery, monogram, monogramTone, nearestLine, radiusSteps, type SpendFilters } from "../../explore/model";
import { useCachedLogos, useMerchants, useTerritories } from "../../explore/queries";
import { useT } from "../../i18n";
import type { OpenGiftCards } from "./ExplorePage";
import { MapBox, mapSupported, type MapPoint } from "./map/MapBox";
import { MerchantDetailView } from "./MerchantDetail";
import { DropdownField, EXPLORE_ICONS, ExploreLogo, Glyph20, LocationBar, MerchantBadges, PlaceSheet, PNG_DATA_URL, SearchBox, SkeletonRows, useDistance, useExploreSpot } from "./parts";

let lastScope: MerchantScope = "nearby";
let lastFilters: SpendFilters = DEFAULT_SPEND_FILTERS;

export function SpendTab({ net, onGiftCards }: { net: string; onGiftCards: OpenGiftCards }) {
  const t = useT();
  const compact = useCompact();
  const spot = useExploreSpot();
  const [scope, setScopeState] = useState<MerchantScope>(lastScope);
  const [filters, setFiltersState] = useState<SpendFilters>(lastFilters);
  const [text, setText] = useState("");
  const query = useDeferredValue(text);
  const [placeOpen, setPlaceOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [unit] = useState(() => distanceUnit());
  const distance = useDistance();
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
  const total = list.data?.pages[0]?.total ?? 0;
  const changed = filtersChanged(filters, scope);
  const split = !compact;
  const selected = chosen ?? (split ? (items[0]?.merchantId ?? null) : null);
  const located = useMemo(() => (scope === "online" ? [] : items.filter((m) => m.nearest?.coord)), [items, scope]);
  const logos = useCachedLogos(
    net,
    located.filter((m) => m.hasLogo).map((m) => m.merchantId),
  );
  const points = useMemo(
    (): MapPoint[] =>
      located.map((m) => {
        const logo = logos.get(m.merchantId) ?? null;
        return { id: m.merchantId, at: m.nearest!.coord!, kind: "merchant", label: m.name, text: monogram(m.name), tone: monogramTone(m.name), logo: logo && PNG_DATA_URL.test(logo) ? logo : null };
      }),
    [located, logos],
  );
  const map = at && !needsPlace && scope !== "online" && mapSupported() && (
    <MapBox points={points} center={at} selected={split ? selected : chosen} onSelect={setChosen} testId="explore-map" />
  );

  const header = (
    <div className="explore-controls">
      <div className="explore-search-row">
        <SearchBox value={text} onChange={setText} label={t("explore.search.merchants")} testId="explore-search" />
        <button type="button" className="explore-filter-button" data-testid="explore-filters" aria-haspopup="dialog" onClick={() => setFiltersOpen(true)}>
          <Glyph20>{EXPLORE_ICONS.filter}</Glyph20>
          <span>{t("explore.filters.open")}</span>
          {changed > 0 && <span className="explore-filter-count">{changed}</span>}
        </button>
      </div>
      <div className="segmented explore-scope" role="group" aria-label={t("explore.scope.label")} data-testid="explore-scope">
        {(["nearby", "online", "all"] as const).map((s) => (
          <button key={s} type="button" className="segment" aria-pressed={scope === s} data-testid={`explore-scope-${s}`} onClick={() => setScope(s)}>
            {t(`explore.scope.${s}`)}
          </button>
        ))}
      </div>
      {scope !== "online" && <LocationBar current={spot} onChange={() => setPlaceOpen(true)} testId="explore-location" />}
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
  else if (items.length === 0)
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
        <p className="explore-count" aria-live="polite" data-testid="explore-count">
          {t("explore.list.results", { count: total })}
        </p>
        <ul className="explore-list card-l1" role="list" data-testid="explore-merchants" aria-busy={list.isFetching}>
          {items.map((m) => (
            <MerchantRow key={m.merchantId} net={net} m={m} selected={split && m.merchantId === selected} onOpen={() => setChosen(m.merchantId)} distance={distance(m.nearest?.distanceKm)} />
          ))}
        </ul>
        {list.hasNextPage && (
          <DashButton variant="tintedGray" fill className="explore-more" data-testid="explore-more" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
            {list.isFetchingNextPage ? t("explore.list.loading") : t("explore.list.more")}
          </DashButton>
        )}
      </>
    );

  return (
    <div className={split ? "explore-split" : "explore-stack"}>
      <div className="explore-list-pane">
        {split ? header : map}
        <div className={map && !split ? "explore-sheet" : "explore-sheet-off"}>
          {split ? map : header}
          {body}
        </div>
      </div>
      {split && (
        <aside className="explore-detail-pane card-l1" aria-label={t("explore.tabs.spend")} data-testid="explore-detail-pane">
          {selected ? (
            <MerchantDetailView key={selected} net={net} id={selected} at={at} onGiftCards={onGiftCards} />
          ) : (
            <div className="explore-detail-empty">
              <Glyph20 className="explore-detail-empty-glyph">{EXPLORE_ICONS.store}</Glyph20>
            </div>
          )}
        </aside>
      )}
      {!split && chosen && (
        <Sheet title={items.find((m) => m.merchantId === chosen)?.name ?? t("explore.tabs.spend")} onClose={() => setChosen(null)} width="large" testId="explore-merchant-sheet">
          <MerchantDetailView net={net} id={chosen} at={at} onGiftCards={onGiftCards} inSheet />
        </Sheet>
      )}
      {placeOpen && <PlaceSheet net={net} onClose={() => setPlaceOpen(false)} />}
      {filtersOpen && <FilterSheet net={net} scope={scope} value={filters} onApply={setFilters} onClose={() => setFiltersOpen(false)} />}
    </div>
  );
}

function MerchantRow({ net, m, selected, onOpen, distance }: { net: string; m: MerchantSummary; selected: boolean; onOpen: () => void; distance: string | null }) {
  const t = useT();
  const line = m.kind === "online" ? t("explore.merchant.online") : nearestLine(m);
  return (
    <li>
      <button type="button" className="explore-row" aria-current={selected || undefined} data-testid="explore-merchant-row" onClick={onOpen}>
        <ExploreLogo net={net} id={m.merchantId} name={m.name} hasLogo={m.hasLogo} />
        <span className="explore-row-text">
          <span className="explore-row-title">{m.name}</span>
          <span className="explore-row-sub">{line}</span>
          <MerchantBadges m={m} />
        </span>
        <span className="explore-row-end">
          {distance && <span className="explore-row-distance">{distance}</span>}
          <Glyph20 className="explore-chevron">{EXPLORE_ICONS.chevron}</Glyph20>
        </span>
      </button>
    </li>
  );
}

function FilterSheet({ net, scope, value, onApply, onClose }: { net: string; scope: MerchantScope; value: SpendFilters; onApply: (f: SpendFilters) => void; onClose: () => void }) {
  const t = useT();
  const [f, setF] = useState(value);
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
        <div className="sheet-actions">
          <DashButton variant="tintedGray" onClick={() => setF(DEFAULT_SPEND_FILTERS)}>
            {t("explore.filters.reset")}
          </DashButton>
          <DashButton
            variant="filledBlue"
            data-testid="explore-filter-apply"
            onClick={() => {
              onApply(f);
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
