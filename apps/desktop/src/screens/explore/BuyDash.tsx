// Buy Dash: one answer to "how do I get Dash?". The keyless swap that runs in this app comes first
// (on mainnet: it swaps no test coins); then card and bank providers, each opened on its own site in the browser with the wallet's
// receiving address copied to paste there; Dash ATMs; and on testnet, the faucet. No partner
// credentials: what happens in the browser is between the user and the provider.

import { useState } from "react";
import * as cmd from "../../api/generated/commands";
import type { BuyProvider, NetworkInfo, WalletSummary } from "../../api/generated/types";
import { navigate } from "../../app/ui";
import { DashButton } from "../../components/basics";
import { copyWithToast, showToast } from "../../components/toast";
import { BUY_OPTIONS } from "../../explore/model";
import { useT } from "../../i18n";
import coinbaseLogo from "./assets/coinbase.png";
import krakenLogo from "./assets/kraken.png";
import topperLogo from "./assets/topper.png";
import upholdLogo from "./assets/uphold.png";
import { EXPLORE_ICONS, Glyph20 } from "./parts";

/** Each provider's own app icon, bundled (no request to its site until it is opened). */
const LOGOS: Record<(typeof BUY_OPTIONS)[number]["id"], string> = { topper: topperLogo, uphold: upholdLogo, coinbase: coinbaseLogo, kraken: krakenLogo };

export function BuyDashTab({ wallet, network, onAtms }: { wallet: WalletSummary; network: NetworkInfo; onAtms: () => void }) {
  const t = useT();
  const [busy, setBusy] = useState<BuyProvider | null>(null);
  const testnet = network.kind === "testnet";

  /** Copies the receiving address, then opens the provider; a copy that fails still opens it. */
  const open = async (provider: BuyProvider, name: string) => {
    setBusy(provider);
    try {
      const address = await cmd.currentReceiveAddress(wallet.walletId).then(
        (a) => a.address,
        () => null,
      );
      if (address && (await copyWithToast(address))) showToast(t("explore.buy.addressCopied", { provider: name }), 6);
      else if (!address) showToast(t("explore.buy.noAddress"));
      await cmd.exploreOpenBuy(provider);
    } catch {
      showToast(t("explore.buy.openFailed"));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="explore-buy" data-testid="explore-buy">
      {!testnet && (
        <section className="explore-buy-hero card-l1" aria-labelledby="explore-buy-swap">
          <div className="explore-buy-hero-text">
            <h2 id="explore-buy-swap">{t("explore.buy.swapTitle")}</h2>
          </div>
          <DashButton variant="filledBlue" size="large" data-testid="explore-buy-swap" onClick={() => navigate("swap")}>
            {t("explore.buy.swapAction")}
          </DashButton>
        </section>
      )}

      {testnet && (
        <section className="explore-buy-card card-l1" data-testid="explore-buy-faucet">
          <div>
            <h3>{t("explore.buy.faucetTitle")}</h3>
          </div>
          <DashButton variant="tintedBlue" disabled={busy !== null} onClick={() => void open("faucet", t("explore.buy.faucetTitle"))}>
            {t("explore.buy.faucetAction")}
          </DashButton>
        </section>
      )}

      <section aria-labelledby="explore-buy-providers">
        <h2 id="explore-buy-providers" className="explore-section-title">
          {t("explore.buy.providersTitle")}
        </h2>
        <ul className="explore-list card-l1" role="list" data-testid="explore-buy-providers">
          {BUY_OPTIONS.map((o) => (
            <li key={o.id}>
              <button type="button" className="explore-row" data-testid={`explore-buy-${o.id}`} disabled={busy !== null} onClick={() => void open(o.id, o.name)}>
                <img className="explore-logo is-row is-provider-logo" src={LOGOS[o.id]} alt="" aria-hidden="true" />
                <span className="explore-row-text">
                  <span className="explore-row-title">{o.name}</span>
                  <span className="explore-row-sub">{t(o.hintKey)}</span>
                  <span className="sr-only">{t("explore.buy.inBrowser")}</span>
                </span>
                <span className="explore-row-end">
                  <Glyph20 className="explore-chevron">{EXPLORE_ICONS.globe}</Glyph20>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="explore-buy-card card-l1" data-testid="explore-buy-atms">
        <div>
          <h3>{t("explore.buy.atmsTitle")}</h3>
        </div>
        <DashButton variant="tintedBlue" onClick={onAtms}>
          {t("explore.buy.atmsAction")}
        </DashButton>
      </section>
    </div>
  );
}
