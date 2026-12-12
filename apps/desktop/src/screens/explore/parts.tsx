// Pieces the Explore tabs share: the merchant logo tile, distance text, the "Near …" location bar
// and its place sheet, the open-in-OS actions, and the location the lists measure from.

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import * as cmd from "../../api/generated/commands";
import type { AtmKind, ExploreAction, MerchantSummary, RowKind } from "../../api/generated/types";
import { device, type GeoPoint } from "../../app/device";
import { DashButton } from "../../components/basics";
import { Dropdown, DropdownChevron } from "../../components/Dropdown";
import { Sheet } from "../../components/sheet";
import { showToast } from "../../components/toast";
import { discountText, distanceNumber, distanceUnit, monogram, monogramTone, type DistanceUnit } from "../../explore/model";
import { useMerchantLogo, usePlaces } from "../../explore/queries";
import { useT } from "../../i18n";

// ------------------------------------------------------------------ icons

export const EXPLORE_ICONS = {
  search: (
    <>
      <circle cx="8.8" cy="8.8" r="5.3" />
      <path d="m12.8 12.8 3.7 3.7" />
    </>
  ),
  filter: <path d="M3.5 6h13M6 10h8M8.5 14h3" />,
  pin: (
    <>
      <path d="M10 17.5s5.5-5 5.5-9.2a5.5 5.5 0 0 0-11 0c0 4.2 5.5 9.2 5.5 9.2Z" />
      <circle cx="10" cy="8.3" r="2" />
    </>
  ),
  locate: (
    <>
      <circle cx="10" cy="10" r="3" />
      <path d="M10 2.5v2.5M10 15v2.5M2.5 10H5M15 10h2.5" />
      <circle cx="10" cy="10" r="6" />
    </>
  ),
  directions: <path d="M10 2.8 17.2 10 10 17.2 2.8 10 10 2.8Zm-2.4 9.4v-2.4a1.2 1.2 0 0 1 1.2-1.2h3.6m-1.6-1.8 1.8 1.8-1.8 1.8" />,
  globe: (
    <>
      <circle cx="10" cy="10" r="7" />
      <path d="M3 10h14M10 3c2 2 2.8 4.4 2.8 7s-.8 5-2.8 7c-2-2-2.8-4.4-2.8-7S8 5 10 3Z" />
    </>
  ),
  phone: <path d="M6.2 3.5h-2a1 1 0 0 0-1 1.1c.6 6.4 5.8 11.6 12.2 12.2a1 1 0 0 0 1.1-1v-2l-3.2-1.3-1.6 1.6a10 10 0 0 1-4.9-4.9l1.6-1.6L6.2 3.5Z" />,
  atm: (
    <>
      <rect x="3" y="4" width="14" height="9" rx="1.6" />
      <path d="M6 13v3h8v-3M7.5 8.5h5" />
    </>
  ),
  close: <path d="m5 5 10 10M15 5 5 15" />,
  chevron: <path d="m7.5 4.5 5.5 5.5-5.5 5.5" />,
  store: <path d="M3.5 8 5 4h10l1.5 4M3.5 8h13M3.5 8v8a.8.8 0 0 0 .8.8h11.4a.8.8 0 0 0 .8-.8V8M8 16.8v-4.3h4v4.3" />,
};

export function Glyph20({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className={className ? `explore-glyph ${className}` : "explore-glyph"}>
      {children}
    </svg>
  );
}

// ------------------------------------------------------------------ logo

export const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

/** A merchant's logo, fetched once it scrolls near view; its initials until (or unless) one loads. */
export function ExploreLogo({ net, id, name, hasLogo, size = "row" }: { net: string; id: string; name: string; hasLogo: boolean; size?: "row" | "large" }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(size === "large" || typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const node = ref.current;
    if (seen || !node) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: "160px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [seen]);
  const logo = useMerchantLogo(net, id, hasLogo && seen);
  const src = logo.data && PNG_DATA_URL.test(logo.data) ? logo.data : null;
  return (
    <span ref={ref} className={`explore-logo is-${size}${src ? " has-image" : ` tone-${monogramTone(name)}`}`} aria-hidden="true">
      {src ? <img src={src} alt="" draggable={false} /> : monogram(name)}
    </span>
  );
}

// ------------------------------------------------------------------ badges

/** What applies to a merchant: "Dash accepted", "Gift card" (from the directory or a provider's
 * live offer), and the best saving. */
export function MerchantBadges({ m, gift = false, discountBps }: { m: Pick<MerchantSummary, "payment" | "discountBps"> | null; gift?: boolean; discountBps?: number }) {
  const t = useT();
  const saving = discountBps ?? m?.discountBps ?? 0;
  return (
    <span className="explore-badges">
      {m?.payment === "dash" && <span className="explore-badge is-dash">{t("explore.merchant.dash")}</span>}
      {(gift || m?.payment === "giftCard") && <span className="explore-badge is-gift">{t("explore.merchant.giftCard")}</span>}
      {saving > 0 && <span className="explore-badge is-discount">{t("explore.merchant.discount", { percent: discountText(saving) })}</span>}
    </span>
  );
}

export function AtmBadge({ kind }: { kind: AtmKind }) {
  const t = useT();
  return <span className={`explore-badge ${kind === "sell" ? "is-gift" : "is-dash"}`}>{t(`explore.atm.${kind}`)}</span>;
}

// ------------------------------------------------------------------ distance

export function useDistance(): (km: number | null | undefined) => string | null {
  const t = useT();
  const [unit] = useState<DistanceUnit>(() => distanceUnit());
  return (km) => (km == null ? null : t(unit === "mi" ? "explore.units.mi" : "explore.units.km", { n: distanceNumber(km, unit) }));
}

// ------------------------------------------------------------------ location

interface ExploreSpot {
  at: GeoPoint;
  /** A place's name; `null` for the device's own fix. */
  label: string | null;
}

const SPOT_KEY = "dw-explore-place";
let spot: ExploreSpot | null = readSavedSpot();
const spotWatchers = new Set<() => void>();

/** A place the user typed is kept on this device for the next visit; the device's own fix is not. */
function readSavedSpot(): ExploreSpot | null {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(SPOT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as ExploreSpot;
    return typeof v?.at?.lat === "number" && typeof v.at.lon === "number" && typeof v.label === "string" ? v : null;
  } catch {
    return null;
  }
}

function setExploreSpot(next: ExploreSpot | null) {
  spot = next;
  try {
    if (next?.label) localStorage.setItem(SPOT_KEY, JSON.stringify(next));
    else localStorage.removeItem(SPOT_KEY);
  } catch {
    // No storage: the place lasts for this window.
  }
  for (const w of spotWatchers) w();
}

export function useExploreSpot(): ExploreSpot | null {
  return useSyncExternalStore(
    (w) => {
      spotWatchers.add(w);
      return () => void spotWatchers.delete(w);
    },
    () => spot,
    () => spot,
  );
}

/** One line over the list: the place it is near ("Chicago, Illinois"), which opens the place
 * sheet, and how many it lists. Online, the count alone. Always one line tall, counted or not, so
 * nothing moves when the count arrives. */
export function LocationBar({ current, place = true, count, onChange, testId }: { current: ExploreSpot | null; place?: boolean; count: string | null; onChange: () => void; testId: string }) {
  const t = useT();
  if (!place)
    return (
      <p className="explore-location is-count" aria-live="polite" data-testid={`${testId}-count`}>
        {count}
      </p>
    );
  return (
    <button type="button" className="explore-location" data-testid={testId} onClick={onChange}>
      <Glyph20>{EXPLORE_ICONS.pin}</Glyph20>
      <span className="explore-location-text">{current ? (current.label ?? t("explore.location.yourLocation")) : t("explore.location.title")}</span>
      {count && (
        <span className="explore-location-count" aria-live="polite" data-testid={`${testId}-count`}>
          {count}
        </span>
      )}
      <Glyph20 className="explore-chevron">{EXPLORE_ICONS.chevron}</Glyph20>
    </button>
  );
}

/** Where to measure from: the device's location (asked for only on this tap), or a city or ZIP
 * code found in the directory's own addresses. */
export function PlaceSheet({ net, onClose }: { net: string; onClose: () => void }) {
  const t = useT();
  const [text, setText] = useState("");
  const [locating, setLocating] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const places = usePlaces(net, text, true);
  const list = text.trim().length >= 2 ? (places.data ?? []) : [];
  const locate = async () => {
    setLocating(true);
    setProblem(null);
    const found = await device.locate();
    setLocating(false);
    if (found.kind === "found") {
      setExploreSpot({ at: found.at, label: null });
      onClose();
    } else setProblem(t(found.kind === "denied" ? "explore.location.denied" : "explore.location.unavailable"));
  };
  return (
    <Sheet title={t("explore.location.title")} onClose={onClose} width="small" testId="explore-place-sheet">
      <div className="explore-place">
        <DashButton variant="tintedBlue" fill onClick={() => void locate()} disabled={locating} data-testid="explore-locate">
          <Glyph20>{EXPLORE_ICONS.locate}</Glyph20>
          {locating ? t("explore.location.locating") : t("explore.location.useMine")}
        </DashButton>
        <p className="explore-place-problem" role="status" data-testid="explore-locate-problem">
          {problem}
        </p>
        <label className="explore-field-label" htmlFor="explore-place-input">
          {t("explore.location.manual")}
        </label>
        <div className="search-field explore-search">
          <Glyph20>{EXPLORE_ICONS.search}</Glyph20>
          <input
            id="explore-place-input"
            type="search"
            data-testid="explore-place-input"
            placeholder={t("explore.location.manualPlaceholder")}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="search"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <ul className="explore-place-list" role="list" aria-label={t("explore.location.choose")} data-testid="explore-place-results">
          {list.map((p) => (
            <li key={`${p.label}:${p.coord.lat}`}>
              <button
                type="button"
                className="explore-place-row"
                onClick={() => {
                  setExploreSpot({ at: p.coord, label: p.label });
                  onClose();
                }}
              >
                <Glyph20>{EXPLORE_ICONS.pin}</Glyph20>
                <span>{p.label}</span>
              </button>
            </li>
          ))}
          {text.trim().length >= 2 && places.isFetched && list.length === 0 && (
            <li className="explore-muted explore-place-none">{t("explore.location.noPlaces", { text: text.trim() })}</li>
          )}
        </ul>
      </div>
    </Sheet>
  );
}

// ------------------------------------------------------------------ open in the OS

/** Website, call and directions for a directory row, through `explore_open` (the URL is built in
 * Rust from the row). Directions go to the OS's maps app first where the shell offers one. */
function useOpenRow() {
  const t = useT();
  return async (kind: RowKind, id: number, action: ExploreAction, target?: { lat: number; lon: number; label: string }) => {
    const run = () => cmd.exploreOpen(kind, id, action);
    try {
      if (action === "directions" && target) await device.openMaps(target, run);
      else await run();
    } catch {
      showToast(t("explore.merchant.openFailed"));
    }
  };
}

/** The round icon buttons under a place: Directions, Website, Call. */
export function RowActions({ kind, id, coord, label, website, phone, testId }: { kind: RowKind; id: number; coord: { lat: number; lon: number } | null; label: string; website: boolean; phone: boolean; testId: string }) {
  const t = useT();
  const open = useOpenRow();
  const actions: { key: ExploreAction; icon: ReactNode; text: string; shown: boolean }[] = [
    { key: "directions", icon: EXPLORE_ICONS.directions, text: t("explore.merchant.directions"), shown: coord !== null },
    { key: "website", icon: EXPLORE_ICONS.globe, text: t("explore.merchant.website"), shown: website },
    { key: "call", icon: EXPLORE_ICONS.phone, text: t("explore.merchant.call"), shown: phone },
  ];
  return (
    <div className="explore-row-actions" data-testid={testId}>
      {actions
        .filter((a) => a.shown)
        .map((a) => (
          <button
            key={a.key}
            type="button"
            className="explore-round-action"
            data-testid={`${testId}-${a.key}`}
            onClick={() => void open(kind, id, a.key, coord ? { ...coord, label } : undefined)}
          >
            <span className="explore-round-icon">
              <Glyph20>{a.icon}</Glyph20>
            </span>
            <span>{a.text}</span>
          </button>
        ))}
    </div>
  );
}

/** A search field with a clear button that keeps the field's width (no layout shift). */
export function SearchBox({ value, onChange, label, testId }: { value: string; onChange: (v: string) => void; label: string; testId: string }) {
  const t = useT();
  return (
    <div className="search-field explore-search">
      <Glyph20>{EXPLORE_ICONS.search}</Glyph20>
      <input
        type="search"
        data-testid={testId}
        placeholder={label}
        aria-label={label}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <button type="button" className="explore-search-clear" aria-label={t("explore.search.clear")} hidden={!value} onClick={() => onChange("")}>
        <Glyph20>{EXPLORE_ICONS.close}</Glyph20>
      </button>
    </div>
  );
}

/** Skeleton rows the height of real ones, while a page loads. */
export function SkeletonRows({ count = 6 }: { count?: number }) {
  return (
    <ul className="explore-list" role="list" aria-hidden="true" data-testid="explore-skeleton">
      {Array.from({ length: count }, (_, i) => (
        <li key={i} className="explore-row is-skeleton">
          <span className="explore-logo is-row skeleton-block" />
          <span className="explore-row-text">
            <span className="skeleton-line" style={{ width: `${55 + ((i * 17) % 30)}%` }} />
            <span className="skeleton-line is-short" />
          </span>
        </li>
      ))}
    </ul>
  );
}

/** A value picked from a list: the list opens over the content under the trigger, never pushing
 * it (components/Dropdown.tsx). */
export function DropdownField<T extends string>({ value, options, onPick, label, testId, className }: { value: T; options: readonly { value: T; label: string }[]; onPick: (v: T) => void; label: string; testId: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value);
  return (
    <Dropdown
      className={className}
      open={open}
      onOpenChange={setOpen}
      value={value}
      options={options.map((o) => ({ value: o.value, text: o.label, content: o.label, testId: `${testId}-${o.value || "any"}` }))}
      onPick={onPick}
      label={label}
      testId={`${testId}-menu`}
      triggerProps={{ className: "dropdown-field", "aria-label": `${label}: ${current?.label ?? ""}`, "data-testid": testId }}
      trigger={
        <>
          <span className="dropdown-field-value">{current?.label}</span>
          <DropdownChevron />
        </>
      }
    />
  );
}
