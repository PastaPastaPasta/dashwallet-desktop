import { useId, useState, type FormEvent } from "react";
import type { MarketplaceName, NetworkInfo } from "../../api/generated/types";
import { creditsToDuffs, creditsToDuffsUp, CREDITS_PER_DUFF } from "../../api/pending";
import { hasCode } from "../../api/backend";
import { useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { Sheet } from "../../components/sheet";
import { BASE58_ID } from "../../dashpay/identities";
import type { MarketplaceTrade, TradeKind } from "../../dashpay/marketplaceTrade";
import { useDisplay } from "../../format/display";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";

interface SheetProps {
  trade: MarketplaceTrade;
  name: MarketplaceName;
  network: NetworkInfo;
  onClose: () => void;
}

/** The refusal of this sheet's own action, said inside it; a success closes the sheet. */
function Problem({ trade, kind, id }: { trade: MarketplaceTrade; kind: TradeKind; id: string }) {
  const outcome = trade.outcome;
  if (!outcome || outcome.ok || outcome.kind !== kind) return null;
  return (
    <p id={id} className="form-problem" role="alert" data-testid="marketplace-trade-problem">
      {outcome.text}
    </p>
  );
}

function useRun(trade: MarketplaceTrade, onClose: () => void) {
  useModel(trade);
  return async (act: () => Promise<{ ok: boolean } | null>) => {
    trade.clear();
    const outcome = await act();
    if (outcome?.ok) onClose();
  };
}

export function BuySheet({ trade, name, network, onClose }: SheetProps) {
  const t = useT();
  const fmt = useDisplay(network);
  const run = useRun(trade, onClose);
  const problem = useId();
  const price = `${fmt.compact(creditsToDuffsUp(name.price ?? "0"))} ${fmt.name}`;
  return (
    <Sheet title={<span className="verbatim">{t("marketplace.buy.title", { name: name.label })}</span>} width="small" testId="marketplace-buy-sheet" closable={!trade.busy} onClose={onClose}>
      <p className="sheet-text verbatim">{t("marketplace.buy.text", { name: name.label, price })}</p>
      <p className="sheet-text">{t("marketplace.buy.fee")}</p>
      <Problem trade={trade} kind="buy" id={problem} />
      <div className="sheet-actions">
        <DashButton variant="tintedGray" onClick={onClose} disabled={trade.busy}>
          {t("marketplace.cancel")}
        </DashButton>
        <DashButton variant="filledBlue" data-testid="marketplace-buy-confirm" disabled={trade.busy} aria-describedby={problem} onClick={() => void run(() => trade.buy(name))}>
          {t("marketplace.action.buy", { price })}
        </DashButton>
      </div>
    </Sheet>
  );
}

export function ListSheet({ trade, name, network, onClose }: SheetProps) {
  const t = useT();
  const b = useBackend();
  const fmt = useDisplay(network);
  const run = useRun(trade, onClose);
  const id = useId();
  const [text, setText] = useState("");
  const [invalid, setInvalid] = useState(false);
  const listed = name.price !== null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const duffs = await b.parseAmount(text.trim(), fmt.unit).catch(() => null);
    if (typeof duffs !== "number" || duffs <= 0) return setInvalid(true);
    const credits = (BigInt(duffs) * CREDITS_PER_DUFF).toString();
    await run(() => trade.list(name, credits));
  };
  return (
    <Sheet
      title={<span className="verbatim">{t(listed ? "marketplace.list.changeTitle" : "marketplace.list.title", { name: name.label })}</span>}
      width="small"
      testId="marketplace-list-sheet"
      closable={!trade.busy}
      onClose={onClose}
    >
      <form className="pay-form" onSubmit={(e) => void submit(e)}>
        <p className="sheet-text">{t("marketplace.list.text")}</p>
        {listed && (
          <p className="sheet-text" data-testid="marketplace-list-current">
            {t("marketplace.list.current", { price: `${fmt.compact(creditsToDuffs(name.price!))} ${fmt.name}` })}
          </p>
        )}
        <div className="form-field">
          <label htmlFor={id}>{t("marketplace.list.field", { unit: fmt.name })}</label>
          <input
            id={id}
            inputMode="decimal"
            data-testid="marketplace-list-price"
            data-autofocus
            value={text}
            aria-invalid={invalid ? true : undefined}
            aria-describedby={invalid ? `${id}-invalid` : `${id}-problem`}
            onChange={(e) => {
              setText(e.target.value);
              setInvalid(false);
            }}
          />
        </div>
        {invalid && (
          <p id={`${id}-invalid`} className="form-problem" role="alert" data-testid="marketplace-list-invalid">
            {t("marketplace.list.invalid")}
          </p>
        )}
        <Problem trade={trade} kind="list" id={`${id}-problem`} />
        <div className="sheet-actions">
          <DashButton variant="tintedGray" type="button" onClick={onClose} disabled={trade.busy}>
            {t("marketplace.cancel")}
          </DashButton>
          <DashButton variant="filledBlue" type="submit" data-testid="marketplace-list-confirm" disabled={trade.busy || !text.trim()}>
            {t(listed ? "marketplace.list.change" : "marketplace.action.list")}
          </DashButton>
        </div>
      </form>
    </Sheet>
  );
}

export function DelistSheet({ trade, name, onClose }: SheetProps) {
  const t = useT();
  const run = useRun(trade, onClose);
  const problem = useId();
  return (
    <Sheet title={<span className="verbatim">{t("marketplace.delist.title", { name: name.label })}</span>} width="small" testId="marketplace-delist-sheet" closable={!trade.busy} onClose={onClose}>
      <p className="sheet-text verbatim">{t("marketplace.delist.text", { name: name.label })}</p>
      <Problem trade={trade} kind="delist" id={problem} />
      <div className="sheet-actions">
        <DashButton variant="tintedGray" onClick={onClose} disabled={trade.busy}>
          {t("marketplace.cancel")}
        </DashButton>
        <DashButton variant="filledBlue" data-testid="marketplace-delist-confirm" disabled={trade.busy} aria-describedby={problem} onClick={() => void run(() => trade.delist(name))}>
          {t("marketplace.action.delist")}
        </DashButton>
      </div>
    </Sheet>
  );
}

interface Recipient {
  identity: string;
  username: string | null;
}

export function TransferSheet({ trade, name, onClose, walletId, identity }: SheetProps & { walletId: string; identity: string }) {
  const t = useT();
  const b = useBackend();
  const run = useRun(trade, onClose);
  const id = useId();
  const [text, setText] = useState("");
  const [finding, setFinding] = useState(false);
  const [notFound, setNotFound] = useState<string | null>(null);
  const [recipient, setRecipient] = useState<Recipient | null>(null);

  // Platform checks neither that a recipient exists nor who a username points at now, and a
  // transfer cannot be taken back: the recipient must be an identity Platform proves, and a
  // username must still be owned by the identity it resolves to.
  const find = async (e: FormEvent) => {
    e.preventDefault();
    const typed = text.trim().replace(/^@/, "");
    setFinding(true);
    try {
      const found = await b.identityFind(walletId, typed);
      if (!found) return setNotFound(t(BASE58_ID.test(typed) ? "marketplace.transfer.idNotFound" : "marketplace.transfer.notFound", { name: typed }));
      if (found.unverified) return setNotFound(t("marketplace.transfer.unverified"));
      if (found.identity === identity) return setNotFound(t("marketplace.transfer.self"));
      const label = found.foundBy.kind === "name" ? found.foundBy.label : null;
      if (label !== null) {
        const owner = (await b.marketplaceNameState(walletId, label))?.ownerId;
        if (owner !== found.identity) return setNotFound(t("marketplace.transfer.changedHands", { name: label }));
      }
      setRecipient({ identity: found.identity, username: label });
    } catch (err) {
      setNotFound(hasCode(err, "invalid_argument") ? t("marketplace.transfer.notFound", { name: typed }) : t("marketplace.errors.platform"));
    } finally {
      setFinding(false);
    }
  };

  if (recipient) {
    const who = recipient.username ? `@${recipient.username}` : recipient.identity;
    return (
      <Sheet title={<span className="verbatim">{t("marketplace.transfer.title", { name: name.label })}</span>} width="small" testId="marketplace-transfer-sheet" closable={!trade.busy} onClose={onClose} focusKey="confirm">
        <p className="sheet-text verbatim">{t("marketplace.transfer.confirm", { name: name.label, who })}</p>
        {recipient.username && (
          <p className="sheet-text mono" data-testid="marketplace-transfer-recipient-id">
            {recipient.identity}
          </p>
        )}
        <p className="sheet-warning">{t("marketplace.transfer.final")}</p>
        <Problem trade={trade} kind="transfer" id={`${id}-problem`} />
        <div className="sheet-actions">
          <DashButton
            variant="tintedGray"
            onClick={() => {
              trade.clear();
              setRecipient(null);
            }}
            disabled={trade.busy}
          >
            {t("marketplace.back")}
          </DashButton>
          <DashButton variant="filledBlue" data-testid="marketplace-transfer-confirm" disabled={trade.busy} onClick={() => void run(() => trade.transfer(name, recipient.identity))}>
            {t("marketplace.action.transfer")}
          </DashButton>
        </div>
      </Sheet>
    );
  }
  return (
    <Sheet title={<span className="verbatim">{t("marketplace.transfer.title", { name: name.label })}</span>} width="small" testId="marketplace-transfer-sheet" closable={!finding} onClose={onClose}>
      <form className="pay-form" onSubmit={(e) => void find(e)}>
        <p className="sheet-text">{t("marketplace.transfer.text")}</p>
        <div className="form-field">
          <label htmlFor={id}>{t("marketplace.transfer.field")}</label>
          <input
            id={id}
            className="verbatim"
            data-testid="marketplace-transfer-recipient"
            data-autofocus
            value={text}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={notFound ? true : undefined}
            aria-describedby={notFound ? `${id}-not-found` : undefined}
            onChange={(e) => {
              setText(e.target.value);
              setNotFound(null);
            }}
          />
        </div>
        {notFound && (
          <p id={`${id}-not-found`} className="form-problem" role="alert" data-testid="marketplace-transfer-not-found">
            {notFound}
          </p>
        )}
        <div className="sheet-actions">
          <DashButton variant="tintedGray" type="button" onClick={onClose} disabled={finding}>
            {t("marketplace.cancel")}
          </DashButton>
          <DashButton variant="filledBlue" type="submit" data-testid="marketplace-transfer-next" disabled={finding || !text.trim()}>
            {t("marketplace.transfer.next")}
          </DashButton>
        </div>
      </form>
    </Sheet>
  );
}
