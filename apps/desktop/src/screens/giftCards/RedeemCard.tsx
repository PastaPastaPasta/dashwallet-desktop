// A bought gift card, ready for the till: the code a cashier scans first and large (the format the
// provider names; for a number alone, or a format not drawn here, Code 128 or a QR of it by a
// two-way switch that starts on the one the instructions mention), then the number, the PIN and
// anything else the provider sent, one line each with a copy icon, a redeem link, and the
// instructions behind "How to use". Tapping the code shows it full screen, black on white, with
// the screen kept awake while it shows.

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { GiftBarcode, GiftCardField } from "../../api/generated/types";
import { DashButton } from "../../components/basics";
import { CopyValue } from "../../components/detail";
import { Sheet } from "../../components/sheet";
import { code128Bars } from "../../explore/barcode";
import { useT } from "../../i18n";
import { drawable, Drawn, giftQrMatrix } from "./Barcode";

export interface RedeemCardProps {
  code: string | null;
  codeLabel: string;
  pin: string | null;
  pinLabel: string;
  claimHost: string | null;
  onOpenClaim?: () => void;
  barcode?: GiftBarcode | null;
  instructions?: string | null;
  extras?: GiftCardField[];
}

type Pick = "code128" | "qr";

/** What a till takes for a card: the provider's drawable barcode, else the number (or the
 * provider's undrawable content) as Code 128 or QR; `null` when there is nothing to scan. */
export function scannable(code: string | null, barcode: GiftBarcode | null | undefined): { fixed: GiftBarcode } | { value: string; code128: boolean } | null {
  if (drawable(barcode)) return { fixed: barcode };
  const value = (barcode as GiftBarcode | null | undefined)?.content || code;
  if (!value) return null;
  return { value, code128: code128Bars(value) !== null };
}

/** The format the merchant's instructions ask for: a QR when they say so, else the bars. */
export const preferredPick = (instructions: string | null | undefined, code128: boolean): Pick => (!code128 || /\bQR\b/i.test(instructions ?? "") ? "qr" : "code128");

/** Keeps the screen on while the cashier view shows, where the web view offers a wake lock. */
function useKeepAwake(on: boolean) {
  useEffect(() => {
    if (!on) return;
    let lock: { release(): Promise<void> } | null = null;
    let done = false;
    const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } };
    nav.wakeLock?.request("screen").then(
      (l) => (done ? void l.release() : (lock = l)),
      () => undefined,
    );
    return () => {
      done = true;
      void lock?.release();
    };
  }, [on]);
}

export function RedeemCard({ code, codeLabel, pin, pinLabel, claimHost, onOpenClaim, barcode, instructions, extras = [] }: RedeemCardProps) {
  const t = useT();
  const scan = scannable(code, barcode);
  const [pick, setPick] = useState<Pick>(() => (scan && "value" in scan ? preferredPick(instructions, scan.code128) : "code128"));
  const [full, setFull] = useState(false);
  const [howTo, setHowTo] = useState(false);
  useKeepAwake(full);
  const value = scan && "value" in scan ? scan.value : null;
  // A value too long for a QR code (and so for bars, capped far shorter): nothing to scan; the
  // number still shows.
  const qrFits = useMemo(() => value === null || giftQrMatrix(value) !== null, [value]);
  const twoWays = !!scan && "value" in scan && scan.code128;
  const shown: GiftBarcode | null = !scan || !qrFits ? null : "fixed" in scan ? scan.fixed : { format: scan.code128 ? pick : "qr", content: scan.value };
  return (
    <div className="gift-redeem" data-testid="gift-redeem">
      {shown && (
        <button type="button" className="gift-redeem-code" data-testid="gift-redeem-code" data-format={shown.format} aria-label={t("explore.barcode.show")} onClick={() => setFull(true)}>
          <span className="gift-barcode-paper">
            <Drawn barcode={shown} large={false} />
            {shown.content !== code && <span className="gift-barcode-text">{shown.content}</span>}
          </span>
        </button>
      )}
      {twoWays && (
        <div className="segmented gift-redeem-switch" role="group" aria-label={t("explore.barcode.label")} data-testid="gift-redeem-switch">
          {(["code128", "qr"] as const).map((p) => (
            <button key={p} type="button" className="segment" aria-pressed={pick === p} data-testid={`gift-redeem-${p}`} onClick={() => setPick(p)}>
              {t(p === "qr" ? "giftCards.redeemQr" : "giftCards.redeemBarcode")}
            </button>
          ))}
        </div>
      )}
      <div className="gift-redeem-rows">
        {code && (
          <div className="gift-redeem-row" data-testid="gift-redeem-number">
            <span className="gift-redeem-label">{codeLabel}</span>
            <CopyValue value={code} label={codeLabel} mono line />
          </div>
        )}
        {pin && (
          <div className="gift-redeem-row" data-testid="gift-redeem-pin">
            <span className="gift-redeem-label">{pinLabel}</span>
            <CopyValue value={pin} label={pinLabel} mono line />
          </div>
        )}
        {extras.map((field, i) => (
          <div key={i} className="gift-redeem-row" data-testid="gift-extra-field">
            <span className="gift-redeem-label">{field.label}</span>
            <CopyValue value={field.value} label={field.label} mono line />
          </div>
        ))}
        {claimHost && onOpenClaim && (
          <button type="button" className="gift-redeem-row is-link" data-testid="gift-redeem-online" title={claimHost} onClick={onOpenClaim}>
            <span className="gift-redeem-label">{t("giftCards.redeemOnline")}</span>
            <span className="gift-redeem-chevron" aria-hidden="true">
              ›
            </span>
          </button>
        )}
        {instructions && (
          <button type="button" className="gift-redeem-row is-link" data-testid="gift-redeem-how" aria-haspopup="dialog" onClick={() => setHowTo(true)}>
            <span className="gift-redeem-label">{t("giftCards.howToUse")}</span>
            <span className="gift-redeem-chevron" aria-hidden="true">
              ›
            </span>
          </button>
        )}
      </div>
      {howTo && instructions && (
        <Sheet title={t("giftCards.howToUse")} onClose={() => setHowTo(false)} width="small" testId="gift-instructions">
          <p className="sheet-text gift-redeem-instructions">{instructions}</p>
        </Sheet>
      )}
      {full && shown && (
        <Sheet title={t("explore.barcode.title")} onClose={() => setFull(false)} width="medium" testId="gift-cashier-sheet">
          <div className="gift-cashier">
            <div className="gift-barcode-paper is-large">
              <Drawn barcode={shown} large />
              {shown.content !== code && <span className="gift-barcode-text">{shown.content}</span>}
            </div>
            {code && (
              <div className="gift-cashier-line">
                <span>{codeLabel}</span>
                <code>{code}</code>
              </div>
            )}
            {pin && (
              <div className="gift-cashier-line">
                <span>{pinLabel}</span>
                <code>{pin}</code>
              </div>
            )}
          </div>
        </Sheet>
      )}
    </div>
  );
}

/** The order's own facts, out of the way: one "Details" row that opens its id (one line, copy)
 * and what the order allows (delete). */
export function OrderDetails({ orderId, children }: { orderId: string; children?: ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="gift-redeem-row is-link gift-order-details" data-testid="gift-order-details" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <span className="gift-redeem-label">{t("giftCards.details")}</span>
        <span className="gift-redeem-chevron" aria-hidden="true">
          ›
        </span>
      </button>
      {open && (
        <Sheet title={t("giftCards.details")} onClose={() => setOpen(false)} width="small" testId="gift-order-details-sheet">
          <div className="gift-order-details-body">
            <div className="gift-redeem-row" data-testid="gift-order-id">
              <span className="gift-redeem-label">{t("giftCards.orderId")}</span>
              <CopyValue value={orderId} label={t("giftCards.orderId")} mono line />
            </div>
            {children}
          </div>
        </Sheet>
      )}
    </>
  );
}

/** The one way on from an order that can't be paid: a new price for its merchant, else Stores
 * searched for its name when the catalog no longer has it. */
export function OrderNextStep({
  merchantKey,
  name,
  label,
  onBuyAgain,
  onFindStore,
  testId,
}: {
  merchantKey: string | undefined;
  name: string;
  label: string;
  onBuyAgain: (merchantKey: string) => void;
  onFindStore?: (name: string) => void;
  testId?: string;
}) {
  const t = useT();
  if (merchantKey)
    return (
      <DashButton variant="tintedBlue" size="small" className="gift-cta-full" data-testid={testId} onClick={() => onBuyAgain(merchantKey)}>
        {label}
      </DashButton>
    );
  if (!onFindStore || !name) return null;
  return (
    <DashButton variant="tintedBlue" size="small" className="gift-cta-full" data-testid="gift-find-store" onClick={() => onFindStore(name)}>
      {t("giftCards.findInStores")}
    </DashButton>
  );
}

/** A provider's expiry as a date in the reader's format when it reads as one, else as written. */
export function expiryText(raw: string): string {
  const at = /^\d{4}-\d{2}-\d{2}/.test(raw) ? new Date(raw) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }) : raw;
}
