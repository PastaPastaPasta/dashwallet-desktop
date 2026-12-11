// Activity's filters on a phone: the search keeps its line, one Filters button beside it opens a
// sheet with the type, date and minimum amount, and each filter that is on shows under the search
// as a chip that removes it. A window keeps its inline bar (Transactions.tsx) and never shows
// these: each piece carries `compact-only`.

import type { ReactNode } from "react";
import { device } from "../app/device";
import { useT } from "../i18n";
import { DashButton } from "../components/basics";
import { Sheet } from "../components/sheet";

export interface Choice {
  id: string;
  title: string;
}

export interface ActiveFilter {
  label: string;
  onRemove: () => void;
  testId: string;
  /** Extra attributes a test reads (the masternode filter's transaction ids). */
  data?: Record<`data-${string}`, string | undefined>;
}

function SlidersIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="filter-button-icon">
      <path d="M4 7h9m4 0h3M4 17h3m4 0h9" />
      <circle cx="15" cy="7" r="2.2" />
      <circle cx="9" cy="17" r="2.2" />
    </svg>
  );
}

export function FilterButton({ count, onOpen }: { count: number; onOpen: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      className="compact-only filter-button"
      aria-haspopup="dialog"
      aria-label={count ? t("activity.list.filterOn", { count }) : t("activity.list.filter")}
      data-active={count > 0 || undefined}
      data-testid="tx-filter-open"
      onClick={onOpen}
    >
      <SlidersIcon />
      {count > 0 && (
        <span className="filter-button-count" aria-hidden="true">
          {count}
        </span>
      )}
    </button>
  );
}

export function ActiveFilters({ filters, onClearAll }: { filters: ActiveFilter[]; onClearAll: () => void }) {
  const t = useT();
  if (filters.length === 0) return null;
  return (
    <div className="compact-only active-filters" role="group" aria-label={t("activity.list.filter")} data-testid="tx-active-filters">
      {filters.map((f) => (
        <button
          key={f.testId}
          type="button"
          className="active-filter"
          aria-label={t("activity.list.removeFilter", { name: f.label })}
          data-testid={f.testId}
          {...f.data}
          onClick={() => {
            device.haptic("selection");
            f.onRemove();
          }}
        >
          <span className="active-filter-label">{f.label}</span>
          <svg viewBox="0 0 16 16" aria-hidden="true" className="active-filter-x">
            <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
          </svg>
        </button>
      ))}
      {filters.length > 1 && (
        <button type="button" className="active-filter-clear" data-testid="tx-filters-clear" onClick={onClearAll}>
          {t("activity.list.clearAll")}
        </button>
      )}
    </div>
  );
}

function ChoiceList({ label, choices, current, onPick, testId }: { label: string; choices: Choice[]; current: string; onPick: (id: string) => void; testId: string }) {
  return (
    <fieldset className="filter-sheet-group" data-testid={testId}>
      <legend className="filter-sheet-legend">{label}</legend>
      <div className="filter-sheet-options">
        {choices.map((c) => (
          <label key={c.id} className="filter-sheet-option">
            <input
              type="radio"
              name={testId}
              checked={current === c.id}
              data-testid={`${testId}-${c.id}`}
              onChange={() => {
                device.haptic("selection");
                onPick(c.id);
              }}
            />
            <span>{c.title}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function FilterSheet({
  types,
  type,
  onType,
  dates,
  date,
  onDate,
  taxes,
  tax,
  onTax,
  minAmount,
  count,
  canClear,
  onClear,
  onClose,
}: {
  types: Choice[];
  type: string;
  onType: (id: string) => void;
  dates: Choice[];
  date: string;
  onDate: (id: string) => void;
  /** Tax categories (history/taxCategory.ts), after the date. */
  taxes: Choice[];
  tax: string;
  onTax: (id: string) => void;
  /** The minimum-amount field with its error line, as the page builds it. */
  minAmount: ReactNode;
  /** The matches so far, `null` while they are counted. */
  count: number | null;
  canClear: boolean;
  onClear: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const done = count === null ? t("activity.list.done") : count === 0 ? t("activity.list.showNone") : t("activity.list.show", { count });
  return (
    <Sheet title={t("activity.list.filterTitle")} width="small" testId="tx-filter-sheet" onClose={onClose}>
      <div className="filter-sheet">
        <ChoiceList label={t("activity.list.type")} choices={types} current={type} onPick={onType} testId="tx-filter-type" />
        <ChoiceList label={t("activity.list.date")} choices={dates} current={date} onPick={onDate} testId="tx-filter-date" />
        <ChoiceList label={t("activity.list.taxCategory")} choices={taxes} current={tax} onPick={onTax} testId="tx-filter-tax" />
        <div className="filter-sheet-group">
          <span className="filter-sheet-legend">{t("activity.list.minAmount")}</span>
          {minAmount}
        </div>
      </div>
      <div className="sheet-actions filter-sheet-actions">
        <DashButton variant="filledBlue" data-testid="tx-filter-done" onClick={onClose}>
          {done}
        </DashButton>
        <DashButton variant="tintedGray" disabled={!canClear} data-testid="tx-filter-reset" onClick={onClear}>
          {t("activity.list.clearAll")}
        </DashButton>
      </div>
    </Sheet>
  );
}
