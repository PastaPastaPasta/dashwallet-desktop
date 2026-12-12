// Gift cards are simply available: the first time Stores opens on a network, the providers turn on
// by themselves (the same per-network settings Settings ▸ General holds; PiggyCards and Bitrefill
// on mainnet only), so no company is contacted before then. A network whose providers were ever
// chosen, by this or in Settings, keeps that choice (explore/removed.ts).

import { useEffect, useRef } from "react";
import type { NetworkInfo } from "../../api/generated/types";
import { useBackend } from "../../api/queries";
import { useLaunch } from "../../app/App";
import { ui, useUi } from "../../app/ui";
import { giftCardsDecided } from "../../explore/removed";
import { savePrefs } from "../../settings/prefs";

type GiftPrefs = { giftCardsNetworks: string[]; ctxGiftCardsNetworks: string[]; bitrefillGiftCardsNetworks: string[] };

/** Whether any gift card provider is on for the network `dir`. */
export const giftCardsOn = (p: GiftPrefs, dir: string) => p.giftCardsNetworks.includes(dir) || p.ctxGiftCardsNetworks.includes(dir) || p.bitrefillGiftCardsNetworks.includes(dir);

/** While `active` (Stores is shown), turns the providers on once for an undecided network. A save
 * that fails leaves the network undecided, so the next visit tries again. */
export function useGiftCardsAutoOn(network: NetworkInfo, active: boolean) {
  const backend = useBackend();
  const launch = useLaunch();
  const dir = network.dirName;
  const on = useUi((s) => giftCardsOn(s.prefs, dir));
  const tried = useRef<string | null>(null);
  useEffect(() => {
    if (!active || on || tried.current === dir || giftCardsDecided(dir)) return;
    tried.current = dir;
    const prefs = ui.get().prefs;
    const add = (list: string[]) => (list.includes(dir) ? list : [...list, dir]);
    savePrefs(backend, launch, {
      ctxGiftCardsNetworks: add(prefs.ctxGiftCardsNetworks),
      ...(network.kind === "mainnet" ? { giftCardsNetworks: add(prefs.giftCardsNetworks), bitrefillGiftCardsNetworks: add(prefs.bitrefillGiftCardsNetworks) } : {}),
    }).catch(() => {
      tried.current = null;
    });
  }, [active, on, dir]); // eslint-disable-line react-hooks/exhaustive-deps
}
