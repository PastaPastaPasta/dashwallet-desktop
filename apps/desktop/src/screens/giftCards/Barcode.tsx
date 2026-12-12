// A gift card's barcode, drawn here from what the provider named (Code 128 bars, or a QR code from
// dw-uri's matrix), and the full-screen view to show a cashier: black on white whatever the theme,
// with the card number and PIN large below. Other symbologies fall back to reading the number out.

import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import * as cmd from "../../api/generated/commands";
import type { GiftBarcode } from "../../api/generated/types";
import { DashButton } from "../../components/basics";
import { QrCode } from "../../components/qr";
import { Sheet } from "../../components/sheet";
import { code128Bars } from "../../explore/barcode";
import { useT } from "../../i18n";
import "./barcode.css";

/** Whole device pixels per module that fit `room` CSS pixels: a scanner misreads bars whose
 * widths round unevenly. */
function moduleSize(room: number, modules: number): number {
  const dpr = window.devicePixelRatio || 1;
  return Math.max(1, Math.floor((room * dpr) / modules)) / dpr;
}

function Bars({ content, height }: { content: string; height: number }) {
  const t = useT();
  const drawn = code128Bars(content);
  const box = useRef<HTMLSpanElement>(null);
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setRoom(el.clientWidth);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, []);
  if (!drawn) return null;
  return (
    <span ref={box} className="gift-barcode-box">
      {room > 0 && (
        <svg
          className="gift-barcode-bars"
          width={Math.min(room, drawn.width * moduleSize(room, drawn.width))}
          height={height}
          viewBox={`0 0 ${drawn.width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={t("explore.barcode.label")}
          shapeRendering="crispEdges"
          data-testid="gift-barcode-bars"
        >
          <rect className="gift-barcode-ground" width={drawn.width} height={height} />
          {drawn.bars.map(([x, w]) => (
            <rect key={x} x={x} width={w} height={height} fill="currentColor" />
          ))}
        </svg>
      )}
    </span>
  );
}

function Qr({ content, size }: { content: string; size: number }) {
  const t = useT();
  const matrix = useQuery({ queryKey: ["giftBarcodeQr", content], queryFn: () => cmd.qrMatrix(content), staleTime: Infinity, gcTime: 0 });
  if (!matrix.data) return <span className="gift-barcode-qr-placeholder" style={{ width: size, height: size }} />;
  return <QrCode matrix={matrix.data} size={size} label={t("explore.barcode.label")} testId="gift-barcode-qr" />;
}

/** Whether this app can draw the barcode. */
function drawable(b: GiftBarcode | null | undefined): b is GiftBarcode {
  return !!b && (b.format === "qr" || (b.format === "code128" && code128Bars(b.content) !== null));
}

function Drawn({ barcode, large }: { barcode: GiftBarcode; large: boolean }) {
  return barcode.format === "qr" ? <Qr content={barcode.content} size={large ? 260 : 168} /> : <Bars content={barcode.content} height={large ? 140 : 88} />;
}

/** The barcode on the order, with "Show to cashier". */
export function CardBarcode({ barcode, code, pin }: { barcode: GiftBarcode | null | undefined; code: string | null; pin: string | null }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  if (!barcode) return null;
  const can = drawable(barcode);
  const content = barcode.content;
  return (
    <div className="gift-barcode" data-testid="gift-barcode">
      {can ? (
        <div className="gift-barcode-paper">
          <Drawn barcode={barcode} large={false} />
          {barcode.content !== code && <span className="gift-barcode-text">{barcode.content}</span>}
        </div>
      ) : (
        <>
          <p className="field-hint">{t("explore.barcode.unsupported")}</p>
          {content !== code && <span className="gift-barcode-text" data-testid="gift-barcode-content">{content}</span>}
        </>
      )}
      <DashButton variant="tintedBlue" size="small" className="gift-cta-full" data-testid="gift-show-cashier" onClick={() => setShown(true)}>
        {t("explore.barcode.show")}
      </DashButton>
      {shown && (
        <Sheet title={t("explore.barcode.title")} onClose={() => setShown(false)} width="medium" testId="gift-cashier-sheet">
          <div className="gift-cashier">
            {can && (
              <div className="gift-barcode-paper is-large">
                <Drawn barcode={barcode} large />
              </div>
            )}
            <p className="explore-muted">{t("explore.barcode.hint")}</p>
            {code && (
              <div className="gift-cashier-line">
                <span>{t("explore.barcode.number")}</span>
                <code>{code}</code>
              </div>
            )}
            {pin && (
              <div className="gift-cashier-line">
                <span>{t("explore.barcode.pin")}</span>
                <code>{pin}</code>
              </div>
            )}
            {!can && content !== code && (
              <div className="gift-cashier-line">
                <span>{t("explore.barcode.content")}</span>
                <code>{content}</code>
              </div>
            )}
            <DashButton variant="filledBlue" size="large" fill data-result-action onClick={() => setShown(false)}>
              {t("explore.barcode.done")}
            </DashButton>
          </div>
        </Sheet>
      )}
    </div>
  );
}
