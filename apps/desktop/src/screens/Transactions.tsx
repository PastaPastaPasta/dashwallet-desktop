// Activity (UX-SPEC §4.9, U-03 D12/D13): search, the iOS type chips, dash-qt's date filter and
// minimum amount; List mode (day-group cards, the default) or Table mode (dash-qt's columns,
// sorted by the engine); pages of 200 records loaded as the list scrolls.

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { HistorySortName, NetworkInfo, TxCategoryName, TxNote, TxRow } from "../api/generated/types";
import { errorMessage } from "../api/backend";
import { useBackend, useDexOrders, useHistory, usePendingPlatformFunds, usePlatformActivity, useShieldedHistory, useShieldedStatus, useWalletCatchUp, type HistoryFilter } from "../api/queries";
import { fileErrorText } from "../app/files";
import { useLocalDay } from "../app/localDay";
import { navigate, ui, useUi, type ActivityFilter } from "../app/ui";
import { useDebounced } from "../app/useDebounced";
import { useCompact } from "../app/layout";
import { useT } from "../i18n";
import { OverflowMenu } from "../components/overflowMenu";
import { SelectMenu } from "../components/SelectMenu";
import { ActiveFilters, FilterButton, FilterSheet, type ActiveFilter } from "./ActivityFilters";
import { DashButton, Icon } from "../components/basics";
import { activityFiltersApplied, EMPTY, historyEmptyCopy, listDisplay, listShowsCount, optionalHistorySource, sourceGap, type ListSource } from "../components/emptyStates";
import { EmptyState, focusWhenIdle, LoadingState, TxGroups, TxTable, useRowContext, type RowDecor } from "../components/history";
import { clearAlert, showAlert, showToast } from "../components/toast";
import { UNIT_LABEL, useDisplay } from "../format/display";
import { exportHistory } from "../history/exportCsv";
import { exportTax } from "../history/taxCsv";
import { TAX_CATEGORIES, taxClassOf, taxClassTitle, useTxNotes, type TaxClass } from "../history/taxCategory";
import { ExportHistorySheet, type ExportFormat } from "./ExportHistorySheet";
import { dexOrdersByTxid } from "../dex/link";
import { RouteSheet, useRouteHistory } from "./RoutePending";
import { withoutRouteLegs, withRoutes } from "../transfer/routePending";
import { activityList, decorateActivityRow, heldActivities, pendingFundTxids, pendingShieldDispatches, platformRow, rowSource, shieldedRow, withShieldedLegs } from "../history/sourceRows";
import { DATE_CHOICES, dateRange, type DateChoice } from "../format/tx";
import { Page } from "./Routes";

const PAGE_SIZE = 200;
const SEARCH_DEBOUNCE_MS = 250;

const CATEGORIES: { id: string; title: string; categories: TxCategoryName[] }[] = [
  { id: "all", title: "All", categories: [] },
  { id: "sent", title: "Sent", categories: ["sent", "internalTransfer"] },
  { id: "received", title: "Received", categories: ["received"] },
  { id: "mixing", title: "Mixing", categories: ["coinJoin"] },
  { id: "rewards", title: "Rewards", categories: ["reward"] },
];

type Mode = "list" | "table";

/** Masternodes' filter (MG-10 §1.9) over the loaded Core rows; the pages keep loading under it. */
const routeFilterTitle = (f: ActivityFilter) => (f.kind === "generated" ? "Coinbase income" : f.title);
function keepRow(f: ActivityFilter): (r: TxRow) => boolean {
  if (f.kind === "generated") return (r) => r.txType === "generated";
  const txids = new Set(f.txids);
  return (r) => txids.has(r.txid);
}

export function Transactions({ walletId, network, onOpen }: { walletId: string; network: NetworkInfo; onOpen: (row: TxRow) => void }) {
  const backend = useBackend();
  const t = useT();
  const [chosenMode, setMode] = useState<Mode>("list");
  // A phone shows the list: the table is the desktop's Core view, and its toggle is not drawn there.
  const mode: Mode = useCompact() ? "list" : chosenMode;
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [search, setSearch] = useState("");
  const [date, setDate] = useState<DateChoice>("all");
  const [minText, setMinText] = useState("");
  const [sort, setSort] = useState<HistorySortName>("newestFirst");
  const [tax, setTax] = useState<TaxClass | "all">("all");
  const filterId = useId();
  const text = useDebounced(search.trim(), SEARCH_DEBOUNCE_MS);
  const min = useDebounced(minText.trim(), SEARCH_DEBOUNCE_MS);
  const shown = useDisplay(network);
  const parsedMin = useQuery({
    queryKey: ["parseAmount", shown.unit, min],
    queryFn: () => backend.parseAmount(min, shown.unit),
    enabled: min !== "",
    staleTime: Infinity,
  });
  const minAmount = min !== "" && typeof parsedMin.data === "number" && parsedMin.data > 0 ? parsedMin.data : undefined;
  const minError = min !== "" && parsedMin.data === null;
  // The date bounds come from the backend's clock (fixed in fixtures), taken again when the choice
  // changes and when the local day does (midnight, or the window coming back: D25).
  const clock = useCallback(() => backend.now(), [backend]);
  const day = useLocalDay(clock);
  const range = useMemo(() => dateRange(date, clock()), [date, clock, day]);
  // List mode always shows the newest first (it groups by day); Table mode sorts.
  const order = mode === "table" ? sort : "newestFirst";
  // Query keys are hashed structurally, so a fresh filter object per render is fine.
  const filter: HistoryFilter = { categories: category.categories, text: text || null, sort: order, ...range, ...(minAmount ? { minAmount } : {}) };
  const history = useHistory(walletId, filter, PAGE_SIZE);
  const routeFilter = useUi((s) => s.activityFilter);
  const notes = useTxNotes(walletId);
  const keepTax = (r: TxRow, n: ReadonlyMap<string, TxNote> | undefined = notes.data) => tax === "all" || taxClassOf(r, n) === tax;
  const platform = usePlatformActivity(walletId);
  const shielded = useShieldedHistory(walletId);
  const shieldedStatus = useShieldedStatus(walletId);
  const coreRows = useMemo(() => {
    const all = withShieldedLegs(history.data?.pages.flatMap((p) => p.rows) ?? [], shielded.data, shieldedStatus.data?.pendingShields);
    const routed = routeFilter ? all.filter(keepRow(routeFilter)) : all;
    return tax === "all" ? routed : routed.filter((r) => keepTax(r));
  }, [history.data, routeFilter, shielded.data, shieldedStatus.data, tax, notes.data]);
  const dexOrdersQuery = useDexOrders(walletId, network.kind === "mainnet");
  const dexOrders = useMemo(() => dexOrdersByTxid(dexOrdersQuery.data), [dexOrdersQuery.data]);
  const pendingShields = useMemo(
    () => pendingShieldDispatches(shieldedStatus.data, shieldedStatus.isError),
    [shieldedStatus.data, shieldedStatus.isError],
  );
  const fundsRead = usePendingPlatformFunds(walletId);
  const pendingFunds = useMemo(() => pendingFundTxids(fundsRead.data, fundsRead.isError), [fundsRead.data, fundsRead.isError]);
  // A two-step payment still on its way is one pending row; its step 1 move is part of it.
  const routes = useRouteHistory(walletId);
  const decorate = (row: TxRow): RowDecor => routes.decorate(row) ?? decorateActivityRow(row, pendingShields, dexOrders, pendingFunds);
  const openRow = (row: TxRow) => routes.open(row) || onOpen(row);
  // The filters only the renderer applies, over the loaded pages while the rest keep loading.
  const localFilter = routeFilter !== null || tax !== "all";
  // Platform-address and Shielded activity join the list with no search text (they have nothing to
  // search): all of it under "All", Shielded receipts under "Received"; Table mode is the Core columns.
  const listSources = mode === "list" && !text && !localFilter;
  const showAll = listSources && category.id === "all";
  const showReceipts = listSources && category.id === "received";
  const extra = useMemo(() => {
    if (!showAll && !showReceipts) return [];
    const held = heldActivities(shieldedStatus.isError ? undefined : shieldedStatus.data);
    const pool = (shielded.data ?? []).map((record) => shieldedRow(record, held));
    if (showReceipts) return pool.filter((row) => row.category === "received");
    return withRoutes([...(platform.data ?? []).map((a, _, all) => platformRow(a, all)), ...pool], routes.list);
  }, [showAll, showReceipts, platform.data, shielded.data, shieldedStatus.data, shieldedStatus.isError, routes.key]);
  const { rows, extraShown } = useMemo(
    () => activityList(showAll ? withoutRouteLegs(coreRows, routes.list) : coreRows, !!history.hasNextPage, extra, { dateFrom: range.dateFrom, dateTo: range.dateTo, minAmount }),
    [showAll, coreRows, history.hasNextPage, extra, range.dateFrom, range.dateTo, minAmount, routes.key],
  );
  const filtered = activityFiltersApplied({ categoryId: category.id, text, date, minAmount }) || localFilter;
  const routeLoading = localFilter && rows.length === 0 && !!history.hasNextPage && !history.isFetchNextPageError;
  const searchRef = useRef<HTMLInputElement>(null);
  // The sheet's filters; the empty state's Clear filters also clears the search.
  const resetFilters = () => {
    setCategory(CATEGORIES[0]);
    setDate("all");
    setMinText("");
    setTax("all");
    ui.set({ activityFilter: null });
  };
  const clearFilters = () => {
    resetFilters();
    setSearch("");
    focusWhenIdle(searchRef);
  };
  const active: ActiveFilter[] = [
    ...(category.id !== "all" ? [{ label: category.title, onRemove: () => setCategory(CATEGORIES[0]), testId: "tx-active-type" }] : []),
    ...(date !== "all" ? [{ label: DATE_CHOICES.find((c) => c.id === date)?.title ?? date, onRemove: () => setDate("all"), testId: "tx-active-date" }] : []),
    ...(minAmount ? [{ label: t("activity.list.minAmountChip", { amount: `${min} ${UNIT_LABEL[shown.unit]}` }), onRemove: () => setMinText(""), testId: "tx-active-min" }] : []),
    ...(tax !== "all" ? [{ label: taxClassTitle(tax), onRemove: () => setTax("all"), testId: "tx-active-tax" }] : []),
    ...(routeFilter
      ? [{ label: routeFilterTitle(routeFilter), onRemove: () => ui.set({ activityFilter: null }), testId: "tx-active-route", data: { "data-txids": routeFilter.kind === "txids" ? routeFilter.txids.join(",") : undefined } }]
      : []),
  ];
  const taxChoices = [{ id: "all", title: t("activity.list.allCategories") }, ...[...TAX_CATEGORIES, "internal" as const].map((c) => ({ id: c, title: taxClassTitle(c) }))];
  // The engine's own reading, not the display's hold, plus this wallet's filter checkpoint.
  const { arrival, recheck } = useWalletCatchUp(walletId);
  const platformCount = extraShown.filter((r) => rowSource(r) === "platform").length;
  const shieldedCount = extraShown.filter((r) => rowSource(r) === "shielded").length;
  type Retryable = { error: unknown; refetch: () => unknown };
  const optional = showAll || showReceipts
    ? ([
        { query: platform as Retryable, source: showAll ? optionalHistorySource(platform, platformCount) : null },
        { query: shielded as Retryable, source: optionalHistorySource(shielded, shieldedCount) },
      ].filter((x): x is { query: Retryable; source: ListSource } => x.source !== null))
    : [];
  const historyList = listDisplay({
    rowCount: coreRows.length,
    pending: history.isPending,
    failed: history.isError,
    hasSnapshot: history.data !== undefined,
    refreshing: history.isFetching,
    arrival,
    extras: optional.map((x) => x.source),
  });
  const coreSource: ListSource = { pending: history.isPending, failed: history.isError, hasSnapshot: history.data !== undefined, rowCount: coreRows.length };
  const gaps: Retryable[] = [...(sourceGap(coreSource) ? [history] : []), ...optional.filter((x) => sourceGap(x.source)).map((x) => x.query)];
  const retryGaps = () => {
    for (const q of gaps) void q.refetch();
  };
  const empty = historyList.kind === "empty" && filtered ? EMPTY.activityFiltered : historyEmptyCopy({ arrival: historyList.kind === "arriving" && historyList.why !== "pending" ? historyList.why : "settled", home: false });
  const coreTotal = history.data?.pages[0]?.totalMatching ?? null;
  // Every extra row the filters keep counts, loaded or not; Export is the Core history only.
  const total = localFilter ? (history.hasNextPage ? null : coreRows.length) : coreTotal === null ? null : coreTotal + extraShown.length;
  const ctx = useRowContext(network);

  // Export (QT-093): the records the filters select, all pages, as Dash Core's CSV or a tax format.
  const [exporting, setExporting] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const exportCsv = async (format: ExportFormat) => {
    const key = `history-export:${walletId}`;
    setExportOpen(false);
    setExporting(true);
    clearAlert(key);
    try {
      const path =
        format === "core"
          ? await exportHistory(backend, walletId, filter, shown.unit, backend.now())
          : await exportTax(backend, walletId, filter, format, backend.now(), keepTax);
      if (path !== null) showToast(t("activity.export.exported", { path }));
    } catch (e) {
      showAlert(t("activity.export.failed", { reason: fileErrorText(e) }), key);
    } finally {
      setExporting(false);
    }
  };

  // Load the next page when the end of the list scrolls into view. After a failed page the
  // observer stays off until the user retries, so a persistent error cannot loop.
  const sentinel = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = history;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage || isFetchNextPageError) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  // A wallet with no transactions yet already says so in the empty card. A filter that matches
  // nothing still explains why Export is off, and still counts the zero, but only once every
  // source has answered: until then the list is still arriving.
  const counted = listShowsCount(historyList, filtered);
  const exportWhy = exporting ? "Exporting…" : counted && !coreTotal ? "There are no transactions to export yet." : routeFilter ? "Remove the masternode filter to export." : null;
  return (
    <Page
      route="activity"
      title="Activity"
      actions={
        <>
          <DashButton variant="tintedGray" size="small" data-testid="tx-export-csv" disabled={exporting || !coreTotal || routeFilter !== null} why={exportWhy} whyId="tx-export-why" onClick={() => setExportOpen(true)}>
            Export CSV
          </DashButton>
          <div className="segmented" role="group" aria-label="View" data-testid="tx-mode">
            {(["list", "table"] as const).map((m) => (
              <button key={m} type="button" className="segment" aria-pressed={chosenMode === m} data-testid={`tx-mode-${m}`} onClick={() => setMode(m)}>
                {m === "list" ? "List" : "Table"}
              </button>
            ))}
          </div>
          <OverflowMenu
            title={t("activity.list.actions")}
            testId="tx-more"
            items={[{ label: t("activity.list.exportCsv"), onSelect: () => setExportOpen(true), disabled: exporting || !coreTotal || routeFilter !== null, hint: exportWhy, testId: "tx-more-export" }]}
          />
        </>
      }
    >
      <div className="tx-filter-bar" data-testid="tx-filter-bar">
        <div className="tx-filter-row">
          <label className="search-field" data-testid="tx-search">
            <Icon id="searchMagnifyingGlass" size={16} className="search-icon" />
            <input
              ref={searchRef}
              className="verbatim"
              type="search"
              value={search}
              placeholder={t("activity.list.search")}
              aria-label="Search address, transaction id or label"
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <FilterButton count={active.length} onOpen={() => setFiltersOpen(true)} />
          <div className="filter-select">
            <span id={`${filterId}-date`}>Date</span>
            <SelectMenu label="Date" labelledBy={`${filterId}-date`} testId="tx-date" value={date} options={DATE_CHOICES.map((c) => ({ value: c.id, label: c.title }))} onChange={setDate} />
          </div>
          <div className="filter-select">
            <span id={`${filterId}-tax`}>{t("activity.list.taxCategory")}</span>
            <SelectMenu
              label={t("activity.list.taxCategory")}
              labelledBy={`${filterId}-tax`}
              testId="tx-tax"
              value={tax}
              options={taxChoices.map((c) => ({ value: c.id as TaxClass | "all", label: c.title }))}
              onChange={setTax}
            />
          </div>
          <label className="filter-select">
            <span>Min amount</span>
            <input
              data-testid="tx-min-amount"
              className="filter-amount"
              value={minText}
              inputMode="decimal"
              placeholder={shown.placeholder}
              aria-invalid={minError}
              aria-describedby={minError ? "tx-min-amount-error" : undefined}
              onChange={(e) => setMinText(e.target.value)}
            />
          </label>
        </div>
        <div className="tx-filter-notes">
          {exportWhy && <span className="field-hint" id="tx-export-why" data-testid="tx-export-why">{exportWhy}</span>}
          {minError && (
            <span id="tx-min-amount-error" className="field-error" data-testid="tx-min-amount-error">
              Not an amount in {UNIT_LABEL[shown.unit]}: ignored
            </span>
          )}
        </div>
        <ActiveFilters filters={active} onClearAll={resetFilters} />
        <div className="filter-chips" role="group" aria-label="Transaction type" data-testid="tx-categories">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-pressed={category === c}
              className={`filter-chip ${category === c ? "is-selected" : ""}`}
              data-testid={`tx-category-${c.id}`}
              onClick={() => setCategory(c)}
            >
              {c.title}
            </button>
          ))}
          {routeFilter && (
            <button
              type="button"
              className="filter-chip is-selected"
              aria-label={`Remove the filter ${routeFilterTitle(routeFilter)}`}
              data-testid="tx-route-filter"
              data-txids={routeFilter.kind === "txids" ? routeFilter.txids.join(",") : undefined}
              onClick={() => ui.set({ activityFilter: null })}
            >
              {routeFilterTitle(routeFilter)} <span aria-hidden="true">×</span>
            </button>
          )}
        </div>
      </div>
      {filtersOpen && (
        <FilterSheet
          types={CATEGORIES}
          type={category.id}
          onType={(id) => setCategory(CATEGORIES.find((c) => c.id === id) ?? CATEGORIES[0])}
          dates={DATE_CHOICES}
          date={date}
          onDate={(id) => setDate(id as DateChoice)}
          taxes={taxChoices}
          tax={tax}
          onTax={(id) => setTax(id as TaxClass | "all")}
          minAmount={
            <>
              <span className="filter-sheet-amount-field">
                <input
                  data-testid="tx-filter-min"
                  className="filter-amount filter-sheet-amount"
                  value={minText}
                  inputMode="decimal"
                  enterKeyHint="done"
                  autoComplete="off"
                  placeholder={shown.placeholder}
                  aria-label={t("activity.list.minAmount")}
                  aria-invalid={minError}
                  aria-describedby="tx-filter-min-note"
                  onChange={(e) => setMinText(e.target.value)}
                />
                <span className="filter-sheet-unit" aria-hidden="true">
                  {UNIT_LABEL[shown.unit]}
                </span>
              </span>
              <span id="tx-filter-min-note" className="field-error filter-sheet-note" data-testid="tx-filter-min-note">
                {minError ? `Not an amount in ${UNIT_LABEL[shown.unit]}: ignored` : ""}
              </span>
            </>
          }
          count={historyList.kind === "rows" || historyList.kind === "empty" ? total : null}
          canClear={active.length > 0}
          onClear={resetFilters}
          onClose={() => setFiltersOpen(false)}
        />
      )}
      {exportOpen && (
        <ExportHistorySheet
          coreWhy={tax !== "all" ? t("activity.export.coreFiltered") : null}
          onExport={(format) => void exportCsv(format)}
          onClose={() => setExportOpen(false)}
        />
      )}
      {gaps.length > 0 && (
        <EmptyState
          testId="tx-error"
          title="Could not load transactions"
          message={errorMessage(gaps[0].error)}
          action={
            <DashButton variant="tintedBlue" data-testid="tx-retry" onClick={retryGaps}>
              Try again
            </DashButton>
          }
        />
      )}
      {historyList.kind === "arriving" && historyList.why === "pending" ? (
        <LoadingState testId="tx-loading" text="Loading transactions" />
      ) : routeLoading ? (
        <LoadingState testId="tx-loading" text="Loading transactions" />
      ) : historyList.kind === "rows" && mode === "list" ? (
        <div data-testid="tx-list">
          <TxGroups rows={rows} ctx={ctx} onOpen={openRow} testIdPrefix="tx" decorate={decorate} />
        </div>
      ) : historyList.kind === "rows" ? (
        <TxTable rows={rows} ctx={ctx} onOpen={openRow} sort={sort} onSort={setSort} />
      ) : historyList.kind === "failed" ? null : (
        <EmptyState
          testId={historyList.kind === "empty" ? "tx-empty" : "tx-syncing"}
          art={empty.art}
          title={empty.title}
          action={
            empty.action && (
              <DashButton variant="filledBlue" data-testid={empty.action.testId} onClick={() => (historyList.kind !== "empty" ? recheck() : filtered ? clearFilters() : navigate("receive"))}>
                {empty.action.label}
              </DashButton>
            )
          }
        />
      )}
      <RouteSheet walletId={walletId} network={network} />
      <div ref={sentinel} className="tx-sentinel">
        {isFetchingNextPage && <LoadingState testId="tx-loading-more" text="Loading more transactions…" />}
        {isFetchNextPageError && (
          <p className="tx-more-error" role="alert">
            Could not load more transactions: {errorMessage(history.error)}{" "}
            <DashButton variant="tintedBlue" size="small" onClick={() => void fetchNextPage()}>
              Try again
            </DashButton>
          </p>
        )}
      </div>
      {total !== null && counted && (
        <footer className="tx-footer" data-testid="tx-footer">
          {total === 1 ? "1 transaction" : `${total.toLocaleString(backend.locale)} transactions`}
        </footer>
      )}
    </Page>
  );
}
