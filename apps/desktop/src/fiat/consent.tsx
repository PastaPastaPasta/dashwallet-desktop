// The one-time price disclosure (MP-01, rates-engine §1): no request is made before it was seen. A
// new wallet sees it on onboarding's last step; a 0.1 install that opens Mainnet sees it once as a
// Home card. Either way the answer is saved with `disclosed`, so neither shows again. Testnet shows
// Mainnet's price (display only), so a phone's onboarding asks there too; a desktop on Testnet and
// the local test networks never ask.

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { NetworkInfo, RatesSettings } from "../api/generated/types";
import { keys, useBackend } from "../api/queries";
import { device } from "../app/device";
import { DashButton } from "../components/basics";
import { currencyName, firstCurrency } from "../format/fiat";
import { useT } from "../i18n";
import { pricedNetwork, useRates } from "./rates";

/** A phone shows prices from the start and never asks (the owner's call): the switch stays in
 * Settings ▸ General. A computer asks once, on onboarding's last step or as a Home card. */
export const pricesWithoutAsking = (): boolean => device.info.mobile;

/** Onboarding asks on Mainnet, and on Testnet on a phone, where reviewers try the wallet. */
const asksOn = (network: NetworkInfo) => network.kind === "mainnet" || (pricedNetwork(network.kind) && device.info.mobile);

/** The disclosure is still owed: a network that asks, prices on, and never seen. */
export function useRatesConsent(network: NetworkInfo) {
  const b = useBackend();
  const client = useQueryClient();
  const view = useRates().data;
  const settings = view?.settings;
  const needed = asksOn(network) && !!settings && settings.enabled && !settings.disclosed;
  const currency = firstCurrency(settings?.currency, b.regionLocale);
  /** Saves the answer; a failed save leaves prices off (nothing was disclosed), so it is not shown. */
  const answer = async (on: boolean) => {
    if (!settings) return;
    const next: RatesSettings = { enabled: on, disclosed: true, currency: on ? currency : settings.currency };
    await b.setRatesSettings(next).catch(() => undefined);
    await client.invalidateQueries({ queryKey: keys.ratesAll });
  };
  return { needed, silent: pricesWithoutAsking(), currency, name: currencyName(currency, b.locale), answer };
}

export type RatesConsent = ReturnType<typeof useRatesConsent>;

/** Onboarding's last step: the switch, on, with the disclosure under it; "Open wallet" saves it. */
export function OnboardingRatesChoice({ consent, on, setOn }: { consent: RatesConsent; on: boolean; setOn: (on: boolean) => void }) {
  const t = useT();
  return (
    <div className="onboarding-rates" data-testid="onboarding-rates">
      <label className="checkbox-row">
        <input type="checkbox" data-testid="onboarding-rates-on" checked={on} onChange={(e) => setOn(e.target.checked)} />
        {t("rates.consent.onboardingOn", { name: consent.name, currency: consent.currency })}
      </label>
      <p className="field-hint">{t("rates.consent.onboardingHint", { disclosure: t("rates.disclosure") })}</p>
    </div>
  );
}

/** Home's one-time card for a 0.1 install on Mainnet. */
export function RatesConsentCard({ network }: { network: NetworkInfo }) {
  const t = useT();
  const consent = useRatesConsent(network);
  const [busy, setBusy] = useState(false);
  // A phone turns prices on without the card.
  const saved = useRef(false);
  const { needed, silent, answer: save } = consent;
  useEffect(() => {
    if (!needed || !silent || saved.current) return;
    saved.current = true;
    void save(true);
  }, [needed, silent, save]);
  if (!consent.needed || consent.silent || network.kind !== "mainnet") return null;
  const answer = (on: boolean) => {
    setBusy(true);
    void consent.answer(on).finally(() => setBusy(false));
  };
  return (
    <section className="rates-consent-card card-l1" data-testid="rates-consent-card" aria-label={t("rates.consent.cardLabel")}>
      <div className="platform-card-body">
        <h2 className="platform-card-title">{t("rates.consent.cardTitle", { name: consent.name })}</h2>
        <p className="platform-card-text">
          {t("rates.consent.cardText", { currency: consent.currency, disclosure: t("rates.disclosure") })}
        </p>
      </div>
      <div className="shielded-card-actions">
        <DashButton variant="tintedGray" size="small" data-testid="rates-consent-off" disabled={busy} onClick={() => answer(false)}>
          {t("rates.consent.turnOff")}
        </DashButton>
        <DashButton variant="filledBlue" size="small" data-testid="rates-consent-ok" disabled={busy} onClick={() => answer(true)}>
          {t("rates.consent.ok")}
        </DashButton>
      </div>
    </section>
  );
}
