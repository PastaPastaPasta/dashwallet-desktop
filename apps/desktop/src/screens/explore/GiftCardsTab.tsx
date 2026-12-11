// Explore ▸ Gift cards: always here. Before any provider is on, one plain consent says which
// companies are contacted and what they learn; agreeing turns on the same per-network settings
// Settings ▸ General holds (PiggyCards and Bitrefill on mainnet only), so turning one off there
// still means what it did.

import { useState } from "react";
import type { NetworkInfo, WalletSummary } from "../../api/generated/types";
import { useBackend } from "../../api/queries";
import { useLaunch } from "../../app/App";
import { useUi } from "../../app/ui";
import { DashButton } from "../../components/basics";
import { InfoTip } from "../../components/InfoTip";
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
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  if (giftCardsOn(prefs, dir)) return <GiftCardsPanel wallet={wallet} network={network} search={search} />;
  const add = (list: string[]) => (list.includes(dir) ? list : [...list, dir]);
  const agree = () => {
    setSaving(true);
    setFailed(false);
    savePrefs(backend, launch, {
      ctxGiftCardsNetworks: add(prefs.ctxGiftCardsNetworks),
      ...(mainnet ? { giftCardsNetworks: add(prefs.giftCardsNetworks), bitrefillGiftCardsNetworks: add(prefs.bitrefillGiftCardsNetworks) } : {}),
    }).then(
      () => setSaving(false),
      () => {
        setSaving(false);
        setFailed(true);
      },
    );
  };
  return (
    <section className="explore-setup card-l1" data-testid="explore-gift-consent" aria-labelledby="explore-gift-title">
      <span className="explore-setup-art is-gift" aria-hidden="true">
        <svg viewBox="0 0 20 20" className="explore-setup-glyph">
          <path d="M3.5 8h13v8.5a.8.8 0 0 1-.8.8H4.3a.8.8 0 0 1-.8-.8V8Zm-1-3h15v3h-15zM10 5v12.3M10 5C9 3 6.5 2.6 6 4c-.4 1.2 1.6 1 4 1Zm0 0c1-2 3.5-2.4 4-1 .4 1.2-1.6 1-4 1Z" />
        </svg>
      </span>
      <h2 id="explore-gift-title" className="explore-setup-title">
        {t("explore.giftCards.title")}
      </h2>
      <p>
        {t("explore.giftCards.body")}{" "}
        <InfoTip label={t("explore.giftCards.providersTitle")} title={t("explore.giftCards.providersTitle")} testId="explore-gift-providers">
          <ul className="explore-setup-list sheet-text" role="list">
            {mainnet && <li>{t("explore.giftCards.piggy")}</li>}
            <li>{t("explore.giftCards.ctx")}</li>
            {mainnet && <li>{t("explore.giftCards.bitrefill")}</li>}
          </ul>
          <p className="sheet-text">{t("explore.giftCards.notice")}</p>
        </InfoTip>
      </p>
      {!mainnet && <p className="explore-muted">{t("explore.giftCards.mainnetOnly")}</p>}
      {failed && (
        <p className="form-problem" role="alert">
          {t("settings.notSaved")}
        </p>
      )}
      <div className="explore-setup-actions">
        <DashButton variant="filledBlue" size="large" fill data-testid="explore-gift-agree" disabled={saving} onClick={agree}>
          {t("explore.giftCards.agree")}
        </DashButton>
      </div>
    </section>
  );
}
