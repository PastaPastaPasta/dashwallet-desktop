// Spend & buy ▸ Gift cards: simply available. The first time the tab opens on a network, the
// providers turn on by themselves (the same per-network settings Settings ▸ General holds;
// PiggyCards and Bitrefill on mainnet only), so no company is contacted before the user opens the
// tab; a network whose providers were ever chosen, here or in Settings, keeps that choice. A
// provider's own sign-in comes only when buying from it.

import { useEffect, useState } from "react";
import type { NetworkInfo, WalletSummary } from "../../api/generated/types";
import { useBackend } from "../../api/queries";
import { useLaunch } from "../../app/App";
import { useUi } from "../../app/ui";
import { DashButton } from "../../components/basics";
import { LoadingState } from "../../components/history";
import { giftCardsDecided } from "../../explore/removed";
import { savePrefs } from "../../settings/prefs";
import { useT } from "../../i18n";
import { GiftCardsPanel } from "../giftCards/GiftCards";

type GiftPrefs = { giftCardsNetworks: string[]; ctxGiftCardsNetworks: string[]; bitrefillGiftCardsNetworks: string[] };

/** Whether any gift card provider is on for the network `dir`. */
export const giftCardsOn = (p: GiftPrefs, dir: string) => p.giftCardsNetworks.includes(dir) || p.ctxGiftCardsNetworks.includes(dir) || p.bitrefillGiftCardsNetworks.includes(dir);

export function GiftCardsTab({ wallet, network, search }: { wallet: WalletSummary; network: NetworkInfo; search?: string }) {
  const t = useT();
  const backend = useBackend();
  const launch = useLaunch();
  const dir = network.dirName;
  const mainnet = network.kind === "mainnet";
  const prefs = useUi((s) => s.prefs);
  const on = giftCardsOn(prefs, dir);
  const [auto] = useState(() => !on && !giftCardsDecided(dir));
  const [state, setState] = useState<"saving" | "failed" | "done">(auto ? "saving" : "done");

  const turnOn = () => {
    const add = (list: string[]) => (list.includes(dir) ? list : [...list, dir]);
    setState("saving");
    savePrefs(backend, launch, {
      ctxGiftCardsNetworks: add(prefs.ctxGiftCardsNetworks),
      ...(mainnet ? { giftCardsNetworks: add(prefs.giftCardsNetworks), bitrefillGiftCardsNetworks: add(prefs.bitrefillGiftCardsNetworks) } : {}),
    }).then(
      () => setState("done"),
      () => setState("failed"),
    );
  };

  useEffect(() => {
    if (auto) turnOn();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (state === "failed")
    return (
      <div className="gift-banner" role="alert" data-testid="explore-gift-failed">
        <p>{t("settings.notSaved")}</p>
        <DashButton variant="tintedBlue" size="small" onClick={turnOn}>
          {t("explore.setup.retry")}
        </DashButton>
      </div>
    );
  if (state === "saving" && !on) return <LoadingState testId="gift-brands-loading" text={t("giftCards.loadingMerchants")} />;
  return <GiftCardsPanel wallet={wallet} network={network} search={search} />;
}
