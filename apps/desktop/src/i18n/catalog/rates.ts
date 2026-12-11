import type { Tree } from "../core";

export const rates = {
  disclosure:
    "Prices come from rates.ctx.com, or BitPay and DashCentral as a backup. No address, balance or transaction is sent; the requests show these services your IP address, the time, and that a Dash wallet is running.",
  consent: {
    onboardingOn: "Show values in {name} ({currency})",
    onboardingHint: "{disclosure} You can change this in Settings ▸ General.",
    cardLabel: "Prices in local currency",
    cardTitle: "Show prices in {name}?",
    cardText: "The wallet fetches exchange rates from CTX to show what amounts are worth in {currency}. {disclosure}",
    turnOff: "Turn off",
    ok: "OK",
  },
  testOnly: "Test networks have no prices.",
  lastFailed: "Last update failed at {time}.",
  updated: "Updated {time} from {source}.",
  overHalfHour: "Prices are over 30 minutes old.",
  movedHalf: "Prices moved more than 50% since the last update.",
  unavailable: "Prices unavailable",
  staleTitle: "Price from {time}, may be out of date",
  sourceFallback: "BitPay and DashCentral",
  reason: {
    neverFetched: "Prices have not been fetched yet.",
    failed: "Couldn't get prices. Trying again in a few minutes.",
    expired: "Prices are over a day old, so none are shown.",
    noCurrency: "Choose a local currency in Settings ▸ General.",
    currencyMissing: "No price for this currency. Choose another in Settings ▸ General.",
  },
} as const satisfies Tree;
