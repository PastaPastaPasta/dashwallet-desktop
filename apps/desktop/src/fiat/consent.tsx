// Prices in local currency are on by default and nothing asks first (the owner's call, wave 4).
// dw-engine makes no rates request until `disclosed` is saved (rates/types.rs `RatesSettings`,
// rates/state.rs `RatesOff::NotDisclosed`), so the renderer saves the default once, the first time a
// network that shows prices by default is open: Mainnet, and Testnet on a phone (Mainnet's price,
// display only; a computer on Testnet shows none, as before). The switch, the currency and the
// details of where prices come from stay in Settings ▸ General.

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { NetworkInfo } from "../api/generated/types";
import { keys, useBackend } from "../api/queries";
import { device } from "../app/device";
import { firstCurrency } from "../format/fiat";
import { pricedNetwork, useRates } from "./rates";

/** The networks whose prices show without the user turning them on. */
const showsByDefault = (network: NetworkInfo) => network.kind === "mainnet" || (pricedNetwork(network.kind) && device.info.mobile);

/** Saves prices on (the default) where they were never set: called once, by the shell. */
export function useRatesDefault(network: NetworkInfo) {
  const b = useBackend();
  const client = useQueryClient();
  const settings = useRates().data?.settings;
  const due = showsByDefault(network) && !!settings && settings.enabled && !settings.disclosed;
  const saved = useRef(false);
  useEffect(() => {
    if (!due || !settings || saved.current) return;
    saved.current = true;
    void b
      .setRatesSettings({ enabled: true, disclosed: true, currency: firstCurrency(settings.currency, b.regionLocale) })
      .catch(() => undefined)
      .then(() => client.invalidateQueries({ queryKey: keys.ratesAll }));
  }, [due, settings, b, client]);
}
