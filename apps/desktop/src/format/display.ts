// The display settings applied to amounts (U-04 D4): dash-qt's unit everywhere at once. A balance
// is never cut short: Home shows the exact amount, trailing zeros trimmed to the Decimal places
// setting, two by default (`compact`). The engine's `NetworkInfo.unitName` names DASH
// only; the other units' names come from `unitName` here, as dash-qt's `BitcoinUnits::name`.
//
// A phone shortens (W4), decided here and nowhere else: `brief` balances (Home, list rows, what is
// available) to 2 decimals from one coin and 4 below, never to zero, with the whole amount one tap
// away; `exact` payment amounts (confirm, sent) keep every duff, with only trailing zeros trimmed, so
// amount + fee always reads as the total. A Decimal places setting above 2 is a chosen precision
// and `brief` keeps it. A window shows every amount exactly, as before: `brief` is `compact` and
// `exact` is `full` there.

import { useMemo } from "react";
import type { DisplayUnit, NetworkInfo, UiSettings } from "../api/generated/types";
import { useUi } from "../app/ui";
import { t } from "../i18n";
import { device } from "../app/device";
import { brief, compact, formatWithUnit, full, masked, trimDecimals, unitDecimals, unitName, type Chain, type Unit } from "./amount";

export const UNIT_OF: Record<DisplayUnit, Unit> = { dash: "DASH", milliDash: "mDASH", microDash: "uDASH", duffs: "duffs" };

/** The units' names in General and in the amount fields' refusals, whatever the network. */
export const UNIT_LABEL: Record<DisplayUnit, string> = { dash: "DASH", milliDash: "mDASH", microDash: "μDASH", duffs: "duffs" };

export function chainOf(network: NetworkInfo): Chain {
  return network.kind === "mainnet" ? "main" : "test";
}

export interface Display {
  /** The unit typed amounts are parsed in. */
  unit: DisplayUnit;
  /** The same unit, as `format/amount.ts` names it. */
  amountUnit: Unit;
  chain: Chain;
  /** The unit's name on this network ("tDASH", "mtDASH", …). */
  name: string;
  full(duffs: number, signed?: boolean): string;
  compact(duffs: number, signed?: boolean): string;
  /** A balance as a list or a hero shows it: shortened on a phone, `compact` in a window. */
  brief(duffs: number, signed?: boolean): string;
  /** A payment's amount (confirm, sent): every duff, trailing zeros trimmed on a phone; `full` in a window. */
  exact(duffs: number, signed?: boolean): string;
  /** `brief` may drop digits here: the whole amount is one tap away. */
  shortens: boolean;
  /** A phone's amount policy is in force (shortened balances, masked where Home's eye hides them). */
  phone: boolean;
  masked(): string;
  withUnit(duffs: number): string;
  /** An amount field's placeholder and its refusal of text that is not an amount. */
  placeholder: string;
  invalidAmount: string;
}

/** The Decimal places setting (QT-036), 2 to 8: the fewest decimals a compact amount shows, in
 * the chosen unit and at most its own decimals. It never cuts digits off (DEC-1058). */
export const DECIMAL_PLACES = [2, 3, 4, 5, 6, 7, 8] as const;

export function decimalPlaces(n: number): number {
  return Math.min(8, Math.max(2, Math.trunc(n) || 2));
}

/** The phone's hidden amount (Home's eye, discreet mode). */
export const PHONE_MASK = "••••";

export function display(prefs: Pick<UiSettings, "unit" | "decimalDigits">, network: NetworkInfo, phone: boolean = device.info.mobile): Display {
  const unit = UNIT_OF[prefs.unit];
  const chain = chainOf(network);
  const duffs = prefs.unit === "duffs";
  const places = decimalPlaces(prefs.decimalDigits);
  const shorten = (amount: number, signed = false) => brief(amount, signed, unit, places > 2 ? places : null);
  const short = (amount: number, signed = false) => compact(amount, signed, unit, places);
  const whole = (amount: number, signed = false) => full(amount, signed, unit);
  return {
    brief: phone ? shorten : short,
    exact: phone ? (amount, signed = false) => compact(amount, signed, unit, 2) : whole,
    shortens: phone && places < 8 && unitDecimals(unit) > 2,
    phone,
    unit: prefs.unit,
    amountUnit: unit,
    chain,
    name: unitName(unit, chain),
    full: whole,
    compact: short,
    // A phone hides an amount as the OS wallets do, with dots; a window keeps dash-qt's "#.##".
    masked: () => (phone ? PHONE_MASK : masked(undefined, unit)),
    withUnit: (amount) => formatWithUnit(unit, amount, false, "standard", chain),
    placeholder: duffs ? "0" : "0.00",
    get invalidAmount() {
      return t("common.invalidAmount", { unit: UNIT_LABEL[prefs.unit], example: duffs ? "25000" : "0.25" });
    },
  };
}

/** An amount as a field takes it: every duff, trailing zeros trimmed to two ("0.01", never "0.01000000"). */
export const fieldAmount = (shown: Pick<Display, "full">, duffs: number): string => trimDecimals(shown.full(duffs));

/** The display settings for `network`; screens re-render when General changes them. */
export function useDisplay(network: NetworkInfo): Display {
  const unit = useUi((s) => s.prefs.unit);
  const decimalDigits = useUi((s) => s.prefs.decimalDigits);
  return useMemo(() => display({ unit, decimalDigits }, network), [unit, decimalDigits, network]);
}
