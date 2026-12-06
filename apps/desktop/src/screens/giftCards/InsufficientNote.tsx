import type { NetworkInfo } from "../../api/generated/types";
import { useUi } from "../../app/ui";
import { useDisplay } from "../../format/display";
import { useT } from "../../i18n";
import type { Shortfall } from "./model";

/** What a card costs against what the Dash wallet can spend, and how much to add. `order`: an order already
 * kept, whose quote arrived after it was placed. */
export function InsufficientNote({ short, network, order = false }: { short: Shortfall; network: NetworkInfo; order?: boolean }) {
  const t = useT();
  const shown = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  const amount = (duffs: bigint) => (discreet ? shown.masked() : shown.withUnit(Number(duffs)));
  const text = !short.quoted ? "estimated" : order ? "order" : "quoted";
  return (
    <div className="gift-state-card" role="alert" data-testid="gift-insufficient">
      <p className="form-problem">{t("giftCards.insufficient.title")}</p>
      <p className="field-hint" data-testid="gift-insufficient-amounts">
        {t(`giftCards.insufficient.${text}`, { needed: amount(short.needed), available: amount(short.available) })}
      </p>
      <p className="field-hint">
        {t(short.quoted ? "giftCards.insufficient.addQuoted" : "giftCards.insufficient.add", {
          missing: amount(short.needed - short.available),
        })}
      </p>
    </div>
  );
}
