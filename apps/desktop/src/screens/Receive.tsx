// Receive (U-03 D11, UX-SPEC §4.8): the receiving address as a QR code and text, copy and new
// address; Request payment stores a request on a fresh address and shows it; the requested
// payments list keeps them (dash-qt's Receive tab, QT-081…085). The Dash, Platform and Shielded
// tabs above both columns switch the address; payment requests are for Dash addresses only, so on
// the other tabs the request column says what the address is for instead.

import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { errorMessage, hasCode } from "../api/backend";
import type { AddressInfo, NetworkInfo, ReceiveRequest } from "../api/generated/types";
import { keys, useBackend, usePlatformAddresses, usePlatformReceiveAddress, useQrMatrix, useShieldedSyncInfo, useReceiveAddress, useReceiveRequests, useReceiveUsername, useUsernameAllowed } from "../api/queries";
import { withoutUsername } from "../api/username";
import { useDebounced } from "../app/useDebounced";
import { device } from "../app/device";
import { FoldOnPhone, CompactOnly } from "../components/adaptive";
import { AmountInput } from "../components/AmountInput";
import { AmountText, DashButton } from "../components/basics";
import { CopyValue, DetailRow } from "../components/detail";
import { QrCode, QrPlaceholder } from "../components/qr";
import { Sheet } from "../components/sheet";
import { CopyDashButton } from "../components/copy";
import { useUi } from "../app/ui";
import { FiatSecondary, FiatToggle, useFiatEntry } from "../fiat/entry";
import { FiatLine, useFiat } from "../fiat/rates";
import { useDisplay } from "../format/display";
import { useQuietPools } from "../format/quietPools";
import { EmptyArt } from "../components/emptyArt";
import { useT } from "../i18n";
import { useHeldAddress } from "../payments/hold";
import { addressSendsOff, MAINNET_OFF_COPY } from "../platform/mainnetOff";
import { useLookupPending, useReceived } from "../payments/received";
import { receivedText } from "./notifications/Received";
import { shortAddress } from "../format/tx";
import { Page } from "./Routes";
import { SHIELDED_COPY } from "../shielded/flow";
import { useShieldedReceiveContent } from "./ShieldedSheet";

const QR_SIDE = 200;

/** The QR of `text`, or why there is none (dash-qt "Resulting URI too long"). */
export function Qr({ text, label, testId }: { text: string | undefined; label: string; testId: string }) {
  const t = useT();
  const qr = useQrMatrix(text);
  if (qr.data) return <QrCode matrix={qr.data} size={QR_SIDE} label={label} testId={testId} />;
  if (qr.isError)
    return (
      <p className="qr-problem" role="alert">
        {hasCode(qr.error, "uri.too_long_for_qr") ? t("receive.qr.tooLong") : t("receive.qr.failed", { error: errorMessage(qr.error) })}
      </p>
    );
  return <div className="qr-placeholder" style={{ width: QR_SIDE, height: QR_SIDE }} aria-hidden="true" />;
}

/** The name the QR carries: none until the setting has read on (`undefined`: wait). */
function qrUsername(included: boolean | undefined, username: UseQueryResult<string | null>, last: string | null): string | null | undefined {
  if (included === undefined) return undefined;
  if (!included) return null;
  if (username.isError) return last;
  if (username.data === undefined) return undefined;
  return username.data ?? last;
}

function useDashReceiveContent(walletId: string, network: NetworkInfo) {
  const t = useT();
  const b = useBackend();
  const current = useReceiveAddress(walletId);
  // "New address" issues one (dash-qt getNewDestination); it is shown until the page closes.
  const [fresh, setFresh] = useState<AddressInfo | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // A payment to the address on show is said first; the engine's next address follows (DEC-1058 #6).
  const { shown, paid } = useHeldAddress(current.data, current.isSuccess && !current.isFetching, fresh, useReceived(walletId), useLookupPending(walletId));
  const display = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  // The QR carries the wallet's DashPay username as `user=` (DP3-03). The engine reads none
  // while names are updating (a busy identity store during sync), so the card keeps the last
  // name it showed for this wallet rather than dropping it (DP3-02 D25); a failed read is none.
  // "Include my username in payment requests" decides first (DP3-03b D22): until it has read on,
  // no name is used, held or read; off, the engine's none is the answer, not a busy store.
  const username = useReceiveUsername(walletId);
  const included = useUsernameAllowed(walletId);
  const held = useRef<{ walletId: string; name: string } | null>(null);
  if (username.data) held.current = { walletId, name: username.data };
  const last = held.current?.walletId === walletId ? held.current.name : null;
  const user = qrUsername(included, username, last);
  const uri = useQuery({
    // Its own prefix: Tools ▸ Address book's `paymentUri` key takes a label in the same place.
    queryKey: ["receiveUri", shown?.address ?? "", user ?? null] as const,
    queryFn: () => b.buildPaymentUri(shown!.address, null, null, null, user ?? null),
    enabled: !!shown && user !== undefined,
    staleTime: Infinity,
    // While the username changes the QR keeps the address's previous link, not a loading
    // state; a new address never shows the old one's, and a link without a name never shows
    // one with it (DP3-03b D18).
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === shown?.address && (typeof user === "string" || prevQuery?.queryKey[2] === null) ? prev : undefined,
  });
  const newAddress = async () => {
    setProblem(null);
    try {
      setFresh(await b.nextReceiveAddress(walletId, null));
    } catch (e) {
      setProblem(hasCode(e, "gap_limit") ? t("receive.dash.gapLimit") : errorMessage(e));
    }
  };
  return {
    before: <>
      <h2 id="receive-address-title" className="card-title">
        {t("receive.dash.title")}
      </h2>
      {current.isError && !fresh ? (
        <p className="form-problem" role="alert">
          {t("receive.dash.loadFailed", { error: errorMessage(current.error) })}
        </p>
      ) : !shown ? (
        <div className="receive-qr">
          <QrPlaceholder size={QR_SIDE} testId="receive-loading" label={t("receive.dash.loading")} showLabel />
        </div>
      ) : (
        <>
          {paid.length > 0 && (
            <p className="receive-received" data-testid="receive-received">
              <span aria-hidden="true">✓</span> {receivedText(paid.reduce((n, p) => n + p.duffs, 0), display, discreet)}
            </p>
          )}
          <div className={paid.length > 0 ? "receive-qr is-used" : "receive-qr"}>
            <Qr text={uri.data} label={t("receive.qr.ofAddress", { address: shown.address })} testId="receive-qr" />
          </div>
          {typeof user === "string" && (
            <CompactOnly>
              <p className="receive-username verbatim" data-testid="receive-username">{`@${user}`}</p>
            </CompactOnly>
          )}
        </>
      )}
    </>,
    after: <>
      {shown && (!current.isError || fresh) && (
        <>
          <p className="address-full" data-testid="receive-address">
            {shown.address}
          </p>
          <div className="card-actions">
            <CopyDashButton variant="tintedBlue" data-testid="receive-copy-address" text={shown.address}>
              {t("receive.copyAddress")}
            </CopyDashButton>
            <CopyDashButton variant="tintedBlue" data-testid="receive-copy-uri" disabled={!uri.data} why={t("receive.dash.linkNotReady")} text={uri.data ?? null}>
              {t("receive.dash.copyLink")}
            </CopyDashButton>
            <ShareButton testId="receive-share" title={t("receive.dash.title")} text={uri.data ?? shown.address} />
            <DashButton variant="tintedBlue" data-testid="receive-new-address" onClick={() => void newAddress()}>
              {t("receive.dash.newAddress")}
            </DashButton>
          </div>
        </>
      )}
      {problem && (
        <p className="form-problem" role="alert">
          {problem}
        </p>
      )}
    </>,
  };
}

/** The selected Platform address uses a bare QR; Dash payment URIs cannot carry it. `off`: the build
 * keeps the address off on this network (the balance's `sendsOff`), so the line takes its place and
 * nothing is read. */
function usePlatformReceiveContent(walletId: string, enabled: boolean, off: boolean) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const address = usePlatformReceiveAddress(walletId, enabled && !off);
  useEffect(() => {
    if (!enabled || off) return;
    let live = true;
    b.platformAddressesSync(walletId)
      .then(() => live && void client.invalidateQueries({ queryKey: ["dashpay"] }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [b, client, walletId, enabled, off]);
  if (off)
    return {
      before: <>
        <h2 id="receive-address-title" className="card-title">{t("receive.platform.title")}</h2>
        <p className="field-hint" role="status" data-testid="platform-receive-mainnet-off">
          {MAINNET_OFF_COPY.receive}
        </p>
      </>,
      after: null,
    };
  return {
    before: <>
      <h2 id="receive-address-title" className="card-title">{t("receive.platform.title")}</h2>
      {address.isError ? (
        <p className="form-problem" role="alert" data-testid="platform-receive-error">
          {t("receive.platform.loadFailed", { error: errorMessage(address.error) })}
        </p>
      ) : !address.data ? (
        <div className="receive-qr">
          <QrPlaceholder size={QR_SIDE} testId="platform-receive-loading" label={t("receive.platform.loading")} showLabel />
        </div>
      ) : (
        <>
          <div className="receive-qr">
            <Qr text={address.data.address} label={t("receive.qr.ofAddress", { address: address.data.address })} testId="platform-receive-qr" />
          </div>
        </>
      )}
    </>,
    after: <>
      {!address.isError && address.data && (
        <>
          <p className="address-full" data-testid="platform-receive-address">
            {address.data.address}
          </p>
          <div className="card-actions">
            <CopyDashButton variant="tintedBlue" data-testid="platform-receive-copy" text={address.data.address}>
              {t("receive.copyAddress")}
            </CopyDashButton>
            <ShareButton testId="platform-receive-share" title={t("receive.platform.title")} text={address.data.address} />
          </div>
        </>
      )}
    </>,
  };
}

/** The request column on Platform and Shielded: no payment URI carries those addresses (`build_payment_uri`
 * is Core's), so it says what the address is for and who can pay it. */
function RequestUnavailable({ pool }: { pool: "platform" | "shielded" }) {
  const t = useT();
  return (
    <section className="receive-card card-l1 request-unavailable" aria-labelledby="request-unavailable-title" data-testid="receive-request-unavailable" data-pool={pool}>
      <h2 id="request-unavailable-title" className="card-title">
        {t("receive.about.title")}
      </h2>
      <p>{pool === "platform" ? t("receive.platform.about") : SHIELDED_COPY.receive.text}</p>
      {pool === "platform" && (
        <p className="field-hint" data-testid="platform-receive-warning">
          {t("receive.platform.warning")}
        </p>
      )}
      <p className="placeholder-note">{t("receive.about.dashOnly")}</p>
    </section>
  );
}

/** `inactive`: another tab is shown; the form keeps what was typed and its place, out of sight and reach. */
function RequestForm({ walletId, network, onCreated, inactive }: { walletId: string; network: NetworkInfo; onCreated: (r: ReceiveRequest) => void; inactive: boolean }) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const id = useId();
  const [label, setLabel] = useState("");
  const [amountText, setAmountText] = useState("");
  const [message, setMessage] = useState("");
  const allowed = useUsernameAllowed(walletId);
  const [includeUsername, setIncludeUsername] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const amt = amountText.trim();
  const checked = useDebounced(amt, 300);
  const shown = useDisplay(network);
  const parsed = useQuery({
    queryKey: ["parseAmount", shown.unit, checked],
    queryFn: () => b.parseAmount(checked, shown.unit),
    enabled: checked !== "",
    staleTime: Infinity,
  });
  // The amount may be typed in fiat (MP-01): the request keeps the duffs it converts to.
  const fiat = useFiatEntry(shown, { text: amountText, setText: setAmountText, duffs: checked !== "" ? parsed.data : undefined });
  const amountError =
    fiat.error ??
    (checked === "" ? null : parsed.data === null ? shown.invalidAmount : parsed.data === 0 ? t("receive.request.amountZero") : null);
  // Fiat that is not an amount, or too large, leaves the DASH text empty: never an "any amount"
  // request from a fiat field holding text.
  const fiatLeftEmpty = fiat.active && fiat.value.trim() !== "" && amt === "";
  const ready = allowed !== undefined && !busy && !fiat.error && !fiatLeftEmpty && checked === amt && (amt === "" || (typeof parsed.data === "number" && parsed.data > 0));

  const clear = () => {
    setLabel("");
    setAmountText("");
    setMessage("");
    setIncludeUsername(null);
    setProblem(null);
  };
  const create = async () => {
    if (!ready) return;
    setBusy(true);
    setProblem(null);
    try {
      const amount = amt === "" ? null : parsed.data || null;
      const r = await b.createReceiveRequest(walletId, amount, label.trim() || null, message.trim() || null, includeUsername ?? allowed === true);
      void client.invalidateQueries({ queryKey: keys.receiveAll(walletId) });
      clear();
      onCreated(r);
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      inert={inactive}
      className="receive-card card-l1 request-form"
      aria-labelledby={`${id}-title`}
      data-testid="request-form"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <h2 id={`${id}-title`} className="card-title">
        {t("receive.request.title")}
      </h2>
      <p className="placeholder-note">{t("receive.request.intro")}</p>
      <div className="form-field">
        <label htmlFor={`${id}-label`}>{t("receive.request.label")}</label>
        <input id={`${id}-label`} data-testid="request-label" value={label} autoComplete="off" onChange={(e) => setLabel(e.target.value)} />
      </div>
      <div className="form-field">
        <label htmlFor={`${id}-amount`}>{t("receive.request.amount", { unit: fiat.unitName })}</label>
        <span className="amount-entry">
          <AmountInput
            id={`${id}-amount`}
            data-testid="request-amount"
            value={fiat.value}
            placeholder={t("receive.request.amountPlaceholder")}
            autoComplete="off"
            aria-invalid={!!amountError}
            aria-describedby={amountError ? `${id}-amount-error` : undefined}
            onValue={fiat.onChange}
          />
          <FiatToggle entry={fiat} shown={shown} testId="request-amount-toggle" />
        </span>
        <FiatSecondary entry={fiat} duffs={checked !== "" ? parsed.data : undefined} testId="request-amount-other" />
        {amountError && (
          <span id={`${id}-amount-error`} className="field-error">
            {amountError}
          </span>
        )}
      </div>
      <div className="form-field">
        <label htmlFor={`${id}-message`}>{t("receive.request.message")}</label>
        <input id={`${id}-message`} data-testid="request-message" value={message} autoComplete="off" onChange={(e) => setMessage(e.target.value)} />
      </div>
      <label className="checkbox-row">
        <input type="checkbox" data-testid="request-include-username" disabled={allowed === undefined} checked={includeUsername ?? allowed === true} onChange={(e) => setIncludeUsername(e.target.checked)} />
        {t("receive.request.includeUsername")}
      </label>
      {problem && (
        <p className="form-problem" role="alert">
          {problem}
        </p>
      )}
      <div className="card-actions">
        <DashButton variant="tintedGray" onClick={clear}>
          {t("receive.request.clear")}
        </DashButton>
        <DashButton type="submit" variant="filledBlue" data-testid="request-create" disabled={!ready} why={allowed === undefined ? t("receive.request.loadingUsername") : t("receive.request.enterAmount")}>
          {t("receive.request.create")}
        </DashButton>
      </div>
    </form>
  );
}

function RequestSheet({ walletId, request: read, network, onClose }: { walletId: string; request: ReceiveRequest; network: NetworkInfo; onClose: () => void }) {
  const t = useT();
  const shown = useDisplay(network);
  // A request's explicit choice overrides the wallet default; legacy requests follow it.
  const allowed = useUsernameAllowed(walletId);
  const request = (read.includeUsername ?? allowed) === true ? read : withoutUsername(read);
  const title = t("receive.sheet.title", { to: request.label || shortAddress(request.address) });
  return (
    <Sheet title={title} width="medium" testId="request-sheet" onClose={onClose}>
      <div className="request-qr">
        <Qr text={request.uri} label={t("receive.sheet.qrLabel", { address: request.address })} testId="request-qr" />
      </div>
      <CompactOnly>
        <div className="request-share">
          <CopyDashButton variant="tintedBlue" data-testid="request-copy-link" text={request.uri}>
            {t("receive.sheet.copyLink")}
          </CopyDashButton>
          <ShareButton testId="request-share" title={title} text={request.uri} />
        </div>
      </CompactOnly>
      <dl className="detail-list card-l1" data-testid="request-facts">
        <DetailRow label={t("receive.sheet.link")} testId="request-uri">
          <CopyValue value={request.uri} action={t("receive.sheet.copyLink")} />
        </DetailRow>
        <DetailRow label={t("receive.sheet.address")} testId="request-address">
          <CopyValue value={request.address} action={t("receive.copyAddress")} />
        </DetailRow>
        {request.amount !== null && (
          <DetailRow label={t("receive.sheet.amount")} testId="request-amount-value">
            <AmountText text={shown.full(request.amount)} unitName={shown.name} glyph={false} />
          </DetailRow>
        )}
        {request.label && (
          <DetailRow label={t("receive.sheet.label")}>
            <bdi>{request.label}</bdi>
          </DetailRow>
        )}
        {request.message && (
          <DetailRow label={t("receive.sheet.message")}>
            <bdi>{request.message}</bdi>
          </DetailRow>
        )}
        {request.username && (
          <DetailRow label={t("receive.sheet.username")} testId="request-username">
            <bdi className="verbatim">{`@${request.username}`}</bdi>
          </DetailRow>
        )}
      </dl>
    </Sheet>
  );
}

function RequestList({ walletId, network, onShow }: { walletId: string; network: NetworkInfo; onShow: (r: ReceiveRequest) => void }) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const requests = useReceiveRequests(walletId);
  const shown = useDisplay(network);
  const fiat = useFiat();
  const discreet = useUi((s) => s.discreet);
  const [problem, setProblem] = useState<string | null>(null);
  const remove = async (r: ReceiveRequest) => {
    setProblem(null);
    try {
      await b.deleteReceiveRequest(walletId, r.id);
      void client.invalidateQueries({ queryKey: keys.receiveRequests(walletId) });
    } catch (e) {
      setProblem(errorMessage(e));
    }
  };
  const rows = requests.data ?? [];
  return (
    <section className="requests" aria-labelledby="requests-title" data-testid="requests">
      <h2 id="requests-title" className="history-title">
        {t("receive.list.title")}
      </h2>
      {requests.isError ? (
        <p className="form-problem">{t("receive.list.loadFailed", { error: errorMessage(requests.error) })}</p>
      ) : rows.length === 0 ? (
        <>
          {!requests.isPending && (
            <CompactOnly>
              <EmptyArt id="requests" size={48} />
            </CompactOnly>
          )}
          <p className="placeholder-note" data-testid="requests-empty">
            {requests.isPending ? t("receive.list.loading") : t("receive.list.empty")}
          </p>
        </>
      ) : (
        <div className="card-l1 table-card">
          <table className="data-table" data-testid="requests-table">
            <thead>
              <tr>
                <th scope="col">{t("receive.list.date")}</th>
                <th scope="col">{t("receive.list.label")}</th>
                <th scope="col">{t("receive.list.message")}</th>
                <th scope="col" className="num">
                  {t("receive.list.requested", { unit: shown.name })}
                </th>
                <th scope="col">
                  <span className="sr-only">{t("receive.list.actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} data-testid={`request-row-${r.id}`}>
                  <td>{new Date(r.createdAt * 1000).toLocaleDateString(b.locale, { year: "numeric", month: "short", day: "numeric" })}</td>
                  <td>{r.label ? <bdi>{r.label}</bdi> : <span className="text-secondary">{t("receive.list.noLabel")}</span>}</td>
                  <td>{r.message ? <bdi>{r.message}</bdi> : <span className="text-secondary">{t("receive.list.noMessage")}</span>}</td>
                  <td className="num">
                    {r.amount === null ? (
                      <span className="text-secondary">{t("receive.list.noAmount")}</span>
                    ) : (
                      <>
                        <bdi dir="ltr">{shown.exact(r.amount)}</bdi>
                        <FiatLine fiat={fiat} duffs={r.amount} hidden={discreet} className="request-fiat" testId={`request-fiat-${r.id}`} />
                      </>
                    )}
                  </td>
                  <td className="row-actions">
                    <DashButton variant="tintedBlue" size="small" data-testid={`request-show-${r.id}`} onClick={() => onShow(r)}>
                      {t("receive.list.show")}
                    </DashButton>
                    <DashButton variant="plainRed" size="small" data-testid={`request-remove-${r.id}`} aria-label={t("receive.list.removeLabel", { request: r.label || shortAddress(r.address) })} onClick={() => void remove(r)}>
                      {t("receive.list.remove")}
                    </DashButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {problem && (
        <p className="form-problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

export function ReceivePage({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const t = useT();
  const [shown, setShown] = useState<ReceiveRequest | null>(null);
  const [pool, setPool] = useState<"dash" | "platform" | "shielded">("dash");
  const platform = usePlatformAddresses(walletId);
  const shielded = useShieldedSyncInfo(walletId);
  // A phone leaves out Platform while it holds nothing and the wallet has no identity (quietPools.ts).
  const quiet = useQuietPools(walletId);
  const selector = (
    <div className="segmented receive-selector" role="group" aria-label={t("receive.selector.label")}>
      {(["dash", "platform", "shielded"] as const).filter((p) => !(p === "platform" && quiet.platform && pool !== "platform")).map((p) => (
        <button
          type="button"
          key={p}
          className="segment"
          aria-pressed={pool === p}
          data-testid={p === "dash" ? "receive-select-dash" : p === "platform" ? "platform-receive-toggle" : "shielded-receive-open"}
          disabled={p === "platform" ? !platform.data : p === "shielded" ? !shielded.data?.active : false}
          onClick={() => setPool(p)}
        >
          {t(`receive.selector.${p}`)}
        </button>
      ))}
    </div>
  );
  const dashContent = useDashReceiveContent(walletId, network);
  const platformOff = addressSendsOff(platform.data);
  const platformContent = usePlatformReceiveContent(walletId, pool === "platform", platformOff);
  const shieldedContent = useShieldedReceiveContent(walletId, network, pool === "shielded");
  const content = pool === "dash" ? dashContent : pool === "platform" ? platformContent : {
    before: <>
      <h2 id="receive-address-title" className="card-title">{t("receive.shielded.title")}</h2>
      {shieldedContent.before}
    </>,
    after: shieldedContent.after,
  };
  return (
    <Page route="receive">
      {selector}
      <div className="receive-columns">
        <section className="receive-card card-l1" aria-labelledby="receive-address-title" data-testid={pool === "dash" ? "receive-card" : pool === "platform" ? "platform-receive" : "shielded-receive-section"}>
          {content.before}
          {content.after}
        </section>
        <div className="receive-request" data-testid="receive-request-column">
          <FoldOnPhone title={t("receive.request.phoneTitle")} note={t("receive.request.phoneNote")} testId="request-fold" disabled={pool !== "dash"}>
            {(close) => (
              <RequestForm
                walletId={walletId}
                network={network}
                inactive={pool !== "dash"}
                onCreated={(r) => {
                  close();
                  setShown(r);
                }}
              />
            )}
          </FoldOnPhone>
          {pool !== "dash" && !(pool === "platform" && platformOff) && <RequestUnavailable pool={pool} />}
        </div>
      </div>
      <RequestList walletId={walletId} network={network} onShow={setShown} />
      {shown && <RequestSheet walletId={walletId} request={shown} network={network} onClose={() => setShown(null)} />}
    </Page>
  );
}

/** The OS share sheet for `text`, where the device has one (a phone); nothing elsewhere. */
function ShareButton({ testId, title, text }: { testId: string; title: string; text: string }) {
  const t = useT();
  if (!device.info.capabilities.share) return null;
  return (
    <DashButton variant="tintedBlue" data-testid={testId} onClick={() => void device.share({ title, text })}>
      {t("receive.share")}
    </DashButton>
  );
}
