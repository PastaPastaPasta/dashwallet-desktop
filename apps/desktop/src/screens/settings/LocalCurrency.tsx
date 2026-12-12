// Settings ▸ General ▸ Local currency (MP-01, rates-engine §1–2): the one switch, the currency
// picker (CTX's local currencies with their names and prices) and the price status when it
// matters (prices update by themselves). Prices are on by default (fiat/consent.tsx); where they
// come from is behind the switch's ⓘ.

import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { CurrencyRate, RatesSettings } from "../../api/generated/types";
import { keys, useBackend } from "../../api/queries";
import { FoldOnPhone, PhoneRowIcon, SheetSearch } from "../../components/adaptive";
import { useCompact } from "../../app/layout";
import { device, type DeviceOs } from "../../app/device";
import { InfoTip } from "../../components/InfoTip";
import { ratesStatusText, useRateCurrencies, useRates } from "../../fiat/rates";
import { currencyName, fiatText, firstCurrency, isLocalCurrency } from "../../format/fiat";
import { useT } from "../../i18n";
import { failureText } from "../../onboarding/model";
import { Hint, Problem, SettingsCard } from "./parts";

export function LocalCurrencyCard() {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const rates = useRates();
  const view = rates.data;
  const on = !!view && view.settings.enabled && view.settings.disclosed;
  const currencies = useRateCurrencies(on);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!view) return null;

  const save = async (patch: Partial<RatesSettings>) => {
    setProblem(null);
    setBusy(true);
    try {
      await b.setRatesSettings({ ...view.settings, ...patch });
    } catch (e) {
      setProblem(failureText(e));
    } finally {
      setBusy(false);
      await client.invalidateQueries({ queryKey: keys.ratesAll });
    }
  };
  const status = ratesStatusText(view, b.locale);
  return (
    <SettingsCard title={t("settings.currency.title")} testId="settings-currency">
      <label className="checkbox-row">
        <input
          type="checkbox"
          data-testid="settings-currency-on"
          aria-label={t("settings.currency.switchLabel")}
          checked={on}
          disabled={busy}
          // On: a first currency comes from the system region.
          onChange={(e) =>
            void save(e.target.checked ? { enabled: true, disclosed: true, currency: firstCurrency(view.settings.currency, b.regionLocale) } : { enabled: false })
          }
        />
        <PhoneRowIcon name="cash" tone="green" />
        <span>
          {t("settings.currency.switchLabel")}{" "}
          <InfoTip label={t("common.privacy")} title={t("common.privacy")} testId="settings-currency-privacy">
            <p className="sheet-text">{t("rates.disclosure")}</p>
          </InfoTip>
        </span>
      </label>
      {on && (
        <FoldOnPhone title={t("settings.currency.row")} value={view.settings.currency ?? undefined} icon="flag" tone="blue" testId="settings-currency-fold">
          {(close) => (
            <CurrencyPicker
              rows={currencies.data ?? []}
              chosen={view.settings.currency}
              busy={busy}
              onPick={(code) => {
                close();
                void save({ currency: code });
              }}
            />
          )}
        </FoldOnPhone>
      )}
      {on && status && (
        <div className="settings-row settings-currency-status">
          <span className="field-hint" data-testid="settings-currency-status">
            {status}
          </span>
        </div>
      )}
      <Problem text={problem} testId="settings-currency-problem" />
    </SettingsCard>
  );
}

/** A currency's flag from its country's letters ("USD" → 🇺🇸, the euro's EU flag); none for a code
 * whose letters name no flag, or on Windows, which draws flags as letters. */
export function currencyFlag(code: string, os: DeviceOs): string | null {
  const region = code === "EUR" ? "EU" : code.slice(0, 2);
  if (os === "windows" || code.startsWith("X") || region === "AN" || !/^[A-Z]{2}$/.test(region)) return null;
  if (region !== "EU") {
    try {
      const name = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" }).of(region);
      if (!name) return null;
    } catch {
      return null;
    }
  }
  return String.fromCodePoint(...[...region].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

function CurrencyPicker({ rows, chosen, busy, onPick }: { rows: CurrencyRate[]; chosen: string | null; busy: boolean; onPick: (code: string) => void }) {
  const t = useT();
  const b = useBackend();
  const compact = useCompact();
  const [search, setSearch] = useState("");
  const id = useId();
  const local = rows.filter((r) => isLocalCurrency(r.code)).map((r) => ({ ...r, name: currencyName(r.code, b.locale) }));
  const q = search.trim().toLowerCase();
  const shown = q ? local.filter((r) => r.code.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)) : local;
  // A phone's picker is the platform's: the whole height, a search, the chosen currency first, each
  // row its flag, name and price, the code at the end (screen-level phone branch).
  if (compact) {
    const listed = [...shown.filter((r) => r.code === chosen), ...shown.filter((r) => r.code !== chosen)];
    return (
      <div className="currency-picker" data-testid="settings-currency-picker">
        <SheetSearch value={search} onChange={setSearch} testId="settings-currency-search" />
        <p className="choice-empty" role="status">
          {local.length === 0 ? t("settings.currency.emptyList") : listed.length === 0 ? t("components.choices.noMatch") : ""}
        </p>
        <div className="choice-list currency-choices sheet-fill" role="radiogroup" aria-label={t("settings.currency.list")}>
          {listed.map((r) => {
            const flag = currencyFlag(r.code, device.info.os);
            const on = r.code === chosen;
            return (
              <button
                key={r.code}
                type="button"
                role="radio"
                aria-checked={on}
                className="choice-option currency-choice"
                data-testid={`settings-currency-${r.code}`}
                data-autofocus={on || undefined}
                disabled={busy}
                onClick={() => onPick(r.code)}
              >
                <span className={flag ? "currency-flag" : "currency-flag is-blank"} aria-hidden="true">
                  {flag ?? r.code.slice(0, 1)}
                </span>
                <span className="currency-choice-text">
                  <span className="currency-choice-name">{r.name === r.code ? r.code : r.name}</span>
                  <span className="currency-choice-price">{fiatText(100_000_000, r.price, r.code, b.locale)}</span>
                </span>
                <span className="currency-choice-code">{r.code}</span>
                <svg className="choice-option-check" viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M4.5 10.5 8 14l7.5-8" />
                </svg>
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  return (
    <div className="currency-picker" data-testid="settings-currency-picker">
      {chosen && (
        <p className="settings-row-title" data-testid="settings-currency-chosen">
          {t("settings.currency.chosen", { code: chosen, name: currencyName(chosen, b.locale) })}
        </p>
      )}
      <div className="form-field">
        <label htmlFor={`${id}-search`}>{t("settings.currency.search")}</label>
        <input
          id={`${id}-search`}
          type="search"
          data-testid="settings-currency-search"
          placeholder={t("settings.currency.searchPlaceholder")}
          autoComplete="off"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {local.length === 0 ? (
        <Hint>{t("settings.currency.emptyList")}</Hint>
      ) : shown.length === 0 ? (
        <Hint>{t("settings.currency.noMatch")}</Hint>
      ) : (
        <ul className="currency-list" aria-label={t("settings.currency.list")}>
          {shown.map((r) => (
            <li key={r.code}>
              <button
                type="button"
                className="currency-row"
                data-testid={`settings-currency-${r.code}`}
                aria-pressed={r.code === chosen}
                disabled={busy}
                onClick={() => onPick(r.code)}
              >
                <span className="currency-code">{r.code}</span>
                <span className="currency-name">{r.name}</span>
                <span className="currency-price">{fiatText(100_000_000, r.price, r.code, b.locale)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
