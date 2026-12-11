// Settings ▸ General ▸ Local currency (MP-01, rates-engine §1–2): the one switch, the currency
// picker (CTX's local currencies with their names and prices) and the price status with
// "Update now". Turning the switch on here counts as seeing the disclosure, which is its hint.

import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { CurrencyRate, RatesSettings } from "../../api/generated/types";
import { hasCode } from "../../api/backend";
import { keys, useBackend } from "../../api/queries";
import { useLaunch } from "../../app/App";
import { FoldOnPhone } from "../../components/adaptive";
import { DashButton } from "../../components/basics";
import { Sheet } from "../../components/sheet";
import { pricedNetwork, ratesStatusText, useRateCurrencies, useRates } from "../../fiat/rates";
import { currencyName, fiatText, firstCurrency, isLocalCurrency } from "../../format/fiat";
import { useT } from "../../i18n";
import { failureText } from "../../onboarding/model";
import { Hint, Problem, SettingsCard } from "./parts";

export function LocalCurrencyCard() {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const { network } = useLaunch();
  const rates = useRates();
  const view = rates.data;
  const on = !!view && view.settings.enabled && view.settings.disclosed;
  const currencies = useRateCurrencies(on);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState(false);
  const id = useId();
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
  const refresh = async () => {
    setProblem(null);
    setBusy(true);
    try {
      await b.refreshRates();
    } catch (e) {
      setProblem(hasCode(e, "rates.throttled") ? t("settings.currency.throttled") : failureText(e));
    } finally {
      setBusy(false);
      await client.invalidateQueries({ queryKey: keys.ratesAll });
    }
  };
  const status = ratesStatusText(view, b.locale);
  const mayRefresh = on && pricedNetwork(network.kind);
  return (
    <SettingsCard title={t("settings.currency.title")} testId="settings-currency">
      <label className="checkbox-row">
        <input
          type="checkbox"
          data-testid="settings-currency-on"
          checked={on}
          disabled={busy}
          aria-describedby={`${id}-disclosure`}
          // On: the disclosure beside it was seen, and a first currency comes from the system region.
          onChange={(e) =>
            void save(e.target.checked ? { enabled: true, disclosed: true, currency: firstCurrency(view.settings.currency, b.regionLocale) } : { enabled: false })
          }
        />
        {t("settings.currency.switchLabel")}
      </label>
      {/* One line on what leaves the wallet; where prices come from is one tap away. */}
      <div className="settings-row">
        <Hint id={`${id}-disclosure`}>{t("settings.currency.privacyLine")}</Hint>
        <DashButton variant="tintedBlue" size="small" data-testid="settings-currency-learn-more" onClick={() => setDetails(true)}>
          {t("settings.currency.learnMore")}
        </DashButton>
      </div>
      {details && (
        <Sheet title={t("settings.currency.title")} width="small" testId="settings-currency-details" onClose={() => setDetails(false)}>
          <p className="sheet-text">{t("rates.disclosure")}</p>
        </Sheet>
      )}
      {on && (
        <FoldOnPhone title={t("settings.currency.row")} value={view.settings.currency ?? undefined} testId="settings-currency-fold">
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
      {on && (
        <div className="settings-row settings-currency-status">
          <span className="field-hint" data-testid="settings-currency-status">
            {status}
          </span>
          {mayRefresh && (
            <DashButton variant="tintedBlue" size="small" data-testid="settings-currency-refresh" disabled={busy} onClick={() => void refresh()}>
              {t("settings.currency.updateNow")}
            </DashButton>
          )}
        </div>
      )}
      <Problem text={problem} testId="settings-currency-problem" />
    </SettingsCard>
  );
}

function CurrencyPicker({ rows, chosen, busy, onPick }: { rows: CurrencyRate[]; chosen: string | null; busy: boolean; onPick: (code: string) => void }) {
  const t = useT();
  const b = useBackend();
  const [search, setSearch] = useState("");
  const id = useId();
  const local = rows.filter((r) => isLocalCurrency(r.code)).map((r) => ({ ...r, name: currencyName(r.code, b.locale) }));
  const q = search.trim().toLowerCase();
  const shown = q ? local.filter((r) => r.code.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)) : local;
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
