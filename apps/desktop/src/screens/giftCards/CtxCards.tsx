import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { isAppError } from "../../api/backend";
import type { CtxAccount } from "../../api/generated/CtxAccount";
import type { CtxMerchant } from "../../api/generated/CtxMerchant";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import type { WalletSummary } from "../../api/generated/WalletSummary";
import { useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { CopyValue, DetailRow } from "../../components/detail";
import { LoadingState } from "../../components/history";
import { useT } from "../../i18n";
import { FormField } from "../pay/form";
import { CtxCheckout } from "./CtxCheckout";

function problem(error: unknown, fallback: string): string {
  return isAppError(error) ? error.message : fallback;
}

function dollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

function parseCents(text: string): number | null {
  return /^\d{1,4}(\.\d{1,2})?$/.test(text) ? Math.round(Number(text) * 100) : null;
}

export function CtxCards({ wallet, network }: { wallet: WalletSummary; network: NetworkInfo }) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const { walletId } = wallet;
  const accountKey = ["ctxGiftCards", walletId, "account"] as const;
  const account = useQuery({ queryKey: accountKey, queryFn: () => b.ctxGiftCardAccount(walletId), gcTime: 0, retry: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loginEmail, setLoginEmail] = useState("");
  const working = useRef(false);

  async function run(action: () => Promise<CtxAccount>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      client.setQueryData(accountKey, await action());
    } catch (e) {
      setError(problem(e, t("giftCards.ctx.providerError")));
      void account.refetch();
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  if (account.isPending) return <LoadingState testId="ctx-account-loading" text={t("giftCards.ctx.checkingAccount")} />;
  if (!account.data) return (
    <section className="card-l1 gift-panel">
      <p className="form-problem" role="alert">{problem(account.error, t("giftCards.ctx.providerError"))}</p>
      <DashButton variant="tintedBlue" disabled={account.isFetching} onClick={() => void account.refetch()}>{t("giftCards.retry")}</DashButton>
    </section>
  );

  const status = account.data;
  return (
    <>
      {error && <p className="form-problem" role="alert">{error}</p>}
      {status.kind === "signedIn" ? (
        <>
          <section className="card-l1 gift-panel gift-account">
            <div>
              <h2>{t("giftCards.ctx.provider")}</h2>
              <p className="field-hint">{t("giftCards.ctx.account", { email: status.email })}</p>
            </div>
            <DashButton variant="tintedGray" disabled={busy} onClick={() => void run(() => b.ctxGiftCardSignOut(walletId))}>{t("giftCards.ctx.signOut")}</DashButton>
          </section>
          <CtxCatalog key={status.email} wallet={wallet} network={network} />
        </>
      ) : status.kind === "canSignIn" ? (
        <section className="card-l1 gift-panel">
          <h2>{t("giftCards.ctx.provider")}</h2>
          <p>{status.email}</p>
          <DashButton variant="filledBlue" disabled={busy} onClick={() => void run(() => b.ctxGiftCardSignIn(walletId))}>{t("giftCards.ctx.signIn")}</DashButton>
        </section>
      ) : loginEmail ? (
        <form className="card-l1 gift-panel" onSubmit={(e) => {
          e.preventDefault();
          const code = new FormData(e.currentTarget).get("code");
          if (typeof code === "string") void run(() => b.ctxGiftCardVerify(walletId, loginEmail, code));
        }}>
          <h2>{t("giftCards.ctx.provider")}</h2>
          <p>{t("giftCards.ctx.codeSent", { email: loginEmail })}</p>
          <FormField label={t("giftCards.ctx.emailCode")}>
            {(p) => <input {...p} name="code" required inputMode="numeric" pattern="[0-9]{4,12}" maxLength={12} autoComplete="one-time-code" />}
          </FormField>
          <DashButton type="submit" variant="filledBlue" disabled={busy}>{t("giftCards.ctx.verify")}</DashButton>
        </form>
      ) : (
        <form className="card-l1 gift-panel" onSubmit={async (e) => {
          e.preventDefault();
          const email = new FormData(e.currentTarget).get("email")?.toString() ?? "";
          if (!email) return;
          if (working.current) return;
          working.current = true;
          setBusy(true);
          setError(null);
          try {
            await b.ctxGiftCardLogin(email);
            setLoginEmail(email);
          } catch (err) {
            setError(problem(err, t("giftCards.ctx.providerError")));
          } finally {
            working.current = false;
            setBusy(false);
          }
        }}>
          <h2>{t("giftCards.ctx.provider")}</h2>
          <FormField label={t("giftCards.ctx.email")}>
            {(p) => <input {...p} name="email" type="email" required maxLength={254} autoComplete="email" />}
          </FormField>
          <DashButton type="submit" variant="filledBlue" disabled={busy}>{t("giftCards.ctx.sendCode")}</DashButton>
        </form>
      )}
    </>
  );
}

function CtxCatalog({ wallet, network }: { wallet: WalletSummary; network: NetworkInfo }) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const { walletId } = wallet;
  const keys = ["ctxGiftCards", walletId] as const;
  const orders = useQuery({ queryKey: [...keys, "orders"], queryFn: () => b.ctxGiftCardOrders(walletId), gcTime: 0, retry: false });
  const [merchantId, setMerchantId] = useState("");
  const [orderId, setOrderId] = useState<string | null>(null);
  const [merchant, setMerchant] = useState<CtxMerchant | null>(null);
  const [merchantError, setMerchantError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadMerchant = async (e: FormEvent) => {
    e.preventDefault();
    if (!merchantId.trim() || loading) return;
    setLoading(true);
    setMerchantError(null);
    setMerchant(null);
    try {
      const m = await b.ctxGiftCardMerchant(walletId, merchantId.trim());
      setMerchant(m);
    } catch (err) {
      setMerchantError(problem(err, t("giftCards.ctx.providerError")));
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <section className="card-l1 gift-panel">
        <h2>{t("giftCards.merchants")}</h2>
        <form className="gift-fields" onSubmit={(e) => void loadMerchant(e)}>
          <FormField label={t("giftCards.ctx.merchantId")}>
            {(p) => <input {...p} value={merchantId} onChange={(e) => setMerchantId(e.target.value)} required maxLength={128} />}
          </FormField>
          <DashButton type="submit" variant="tintedBlue" disabled={loading}>{t("giftCards.ctx.loadMerchant")}</DashButton>
        </form>
        {loading && <LoadingState testId="ctx-merchant-loading" text={t("giftCards.ctx.loadingMerchant")} />}
        {merchantError && <p className="form-problem" role="alert">{merchantError}</p>}
      </section>
      {merchant && <CtxProduct key={merchant.id} merchant={merchant} wallet={wallet} onOrder={(id) => {
        setOrderId(id);
        setMerchant(null);
        void client.invalidateQueries({ queryKey: [...keys, "orders"] });
      }} />}
      <section className="card-l1 gift-panel">
        <h2>{t("giftCards.ctx.myCards")}</h2>
        {orders.isPending && <LoadingState testId="ctx-orders-loading" text={t("giftCards.ctx.loadingOrder")} />}
        {orders.isError && <p className="form-problem" role="alert">{problem(orders.error, t("giftCards.ctx.providerError"))}</p>}
        {orders.isSuccess && orders.data.length === 0 && <p className="field-hint">{t("giftCards.ctx.noOrders")}</p>}
        {(orders.data ?? []).map((order) => (
          <DashButton key={order.id} variant={orderId === order.id ? "tintedBlue" : "tintedGray"} aria-pressed={orderId === order.id}
            onClick={() => { setOrderId(order.id); setMerchant(null); }}>{order.merchantName} · ${dollars(order.cents)} USD · {order.id}</DashButton>
        ))}
      </section>
      {orderId && <CtxOrderDetails key={orderId} walletId={walletId} orderId={orderId} network={network} />}
    </>
  );
}

function CtxProduct({ merchant, wallet, onOrder }: { merchant: CtxMerchant; wallet: WalletSummary; onOrder: (id: string) => void }) {
  const t = useT();
  const b = useBackend();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const cents = parseCents(value);
  const range = merchant.min !== null && merchant.max !== null;
  const valid = cents !== null && (range ? cents >= merchant.min! && cents <= merchant.max! : merchant.values.includes(cents));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || working.current || wallet.watchOnly) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      const order = await b.ctxGiftCardPurchase(wallet.walletId, merchant.id, cents);
      onOrder(order.id);
    } catch (err) {
      setError(problem(err, t("giftCards.ctx.providerError")));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  return (
    <section className="card-l1 gift-panel">
      <h2>{merchant.name}</h2>
      {merchant.discount !== null && merchant.discount > 0 && (
        <p className="field-hint">{t("giftCards.ctx.discount", { percent: String(merchant.discount) })}</p>
      )}
      <form className="gift-fields" onSubmit={(e) => void submit(e)}>
        <FormField label={t("giftCards.value")} hint={range ? t("giftCards.range", { min: dollars(merchant.min!), max: dollars(merchant.max!) }) : undefined}>
          {(p) => range ? (
            <input {...p} inputMode="decimal" value={value} maxLength={7} onChange={(e) => setValue(e.target.value)} />
          ) : (
            <select {...p} value={value} onChange={(e) => setValue(e.target.value)}>
              <option value="" disabled>{t("giftCards.chooseValue")}</option>
              {merchant.values.map((c) => <option key={c} value={dollars(c)}>{dollars(c)}</option>)}
            </select>
          )}
        </FormField>
        {wallet.watchOnly && <p className="field-hint">{t("giftCards.watchOnly")}</p>}
        {error && <p className="form-problem" role="alert">{error}</p>}
        <DashButton type="submit" variant="filledBlue" disabled={busy || !valid || wallet.watchOnly}>{t("giftCards.ctx.purchase")}</DashButton>
      </form>
    </section>
  );
}

function CtxOrderDetails({ walletId, orderId, network }: { walletId: string; orderId: string; network: NetworkInfo }) {
  const t = useT();
  const b = useBackend();
  const info = useQuery({
    queryKey: ["ctxGiftCards", walletId, "detail", orderId],
    queryFn: () => b.ctxGiftCardDetails(walletId, orderId),
    gcTime: 0, retry: false, refetchOnWindowFocus: false,
    refetchInterval: ({ state }) => {
      const data = state.data;
      if (!data || state.status === "error") return false;
      return data.order.status === "paid" || (data.order.status === "unpaid" && data.order.txid !== null) ? 5000 : false;
    },
  });
  const details = info.data;

  return (
    <section className="card-l1 gift-panel" aria-label={t("giftCards.order")}>
      {info.isPending && <LoadingState testId="ctx-order-loading" text={t("giftCards.ctx.loadingOrder")} />}
      {info.isError && <p className="form-problem" role="alert">{problem(info.error, t("giftCards.ctx.providerError"))}</p>}
      {details && (
        <>
          <h2>{details.order.merchantName} · ${dollars(details.order.cents)} USD</h2>
          <p className="gift-status" role="status">{t(`giftCards.ctx.status.${details.order.status}`)}</p>
          {details.order.invoice && details.order.status === "unpaid" && !details.order.txid && (
            <CtxCheckout details={details} invoice={details.order.invoice} network={network} walletId={walletId} />
          )}
          {details.order.status === "fulfilled" && (
            (details.cardNumber || details.cardPin) ? (
              <dl className="detail-list">
                {details.cardNumber && <DetailRow label={t("giftCards.ctx.cardNumber")}><CopyValue value={details.cardNumber} label={t("giftCards.ctx.cardNumber")} /></DetailRow>}
                {details.cardPin && <DetailRow label={t("giftCards.ctx.cardPin")}><CopyValue value={details.cardPin} label={t("giftCards.ctx.cardPin")} /></DetailRow>}
              </dl>
            ) : <p className="field-hint">{t("giftCards.ctx.noCodes")}</p>
          )}
          {details.redeemUrl && (
            <p className="field-hint">{t("giftCards.ctx.redeem", { host: details.redeemUrl })}</p>
          )}
        </>
      )}
      <DashButton variant="tintedGray" disabled={info.isFetching} onClick={() => void info.refetch()}>{t("giftCards.ctx.refresh")}</DashButton>
    </section>
  );
}
