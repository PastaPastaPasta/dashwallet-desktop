// The map over Stores and ATMs, in its own chunk: MapLibre GL with OpenFreeMap's keyless vector
// tiles (no account, no key; attribution through MapLibre's own control). Pins are DOM markers so
// they read like the rows they stand for; pins that would overlap become one numbered pin.

import { AttributionControl, Map as MapLibre, Marker, setWorkerUrl, type LngLatBoundsLike } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef } from "react";
import type { GeoPoint } from "../../../app/device";
import { boundsOf, groupPins, nearOf } from "./cluster";
import type { MapPoint } from "./MapBox";

setWorkerUrl(workerUrl);

export const MAP_STYLES = {
  light: "https://tiles.openfreemap.org/styles/positron",
  dark: "https://tiles.openfreemap.org/styles/dark",
} as const;

const PIN_RADIUS = 36;
const PADDING = 44;
/** On a phone the list's sheet overlaps the map's foot. */
const FIT_PADDING = { top: PADDING, right: PADDING, bottom: PADDING + 24, left: PADDING };
const MAX_FIT_ZOOM = 15;
const GROUP_MAX_ZOOM = 16;
const LOAD_TIMEOUT_MS = 20_000;
/** How far from the chosen place the first view reaches. */
const FIT_RADIUS_KM = 25;
/** The OSM credit shows in full when a map first opens in this run, then folds to its ⓘ after this
 * long or at the first touch of the map, as OSMF's attribution guidelines allow; later maps in the
 * same run start folded. */
const CREDIT_SHOWN_MS = 5_000;
let creditShown = false;

const ATM_GLYPH =
  '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4" width="14" height="9" rx="1.6"/><path d="M6 13v3h8v-3M7.5 8.5h5"/></svg>';

interface Props {
  points: readonly MapPoint[];
  center: GeoPoint;
  selected: string | null;
  onSelect: (id: string) => void;
  dark: boolean;
  label: string;
  /** "{count} places": a numbered pin's accessible name. */
  groupLabel: (count: number) => string;
  onReady: () => void;
  onFail: () => void;
}

export default function PlaceMap({ points, center, selected, onSelect, dark, label, groupLabel, onReady, onFail }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<MapLibre | null>(null);
  const markers = useRef<Marker[]>([]);
  const latest = useRef({ points, center, selected, onSelect, groupLabel });
  latest.current = { points, center, selected, onSelect, groupLabel };
  const fitted = useRef<string>("");
  const ready = useRef(false);

  const draw = () => {
    const m = map.current;
    if (!m) return;
    const { points: pts, selected: sel, onSelect: pick, groupLabel: many } = latest.current;
    const focused = (document.activeElement as HTMLElement | null)?.closest?.(".explore-pin") as HTMLElement | null;
    const refocus = focused && m.getContainer().contains(focused) ? (focused.dataset.id ?? focused.dataset.ids ?? null) : null;
    for (const old of markers.current) old.remove();
    markers.current = [];
    const byId = new Map(pts.map((p) => [p.id, p]));
    const screen = pts.map((p) => {
      const s = m.project([p.at.lon, p.at.lat]);
      return { id: p.id, x: s.x, y: s.y };
    });
    for (const g of groupPins(screen, PIN_RADIUS, sel)) {
      const el = document.createElement("button");
      el.type = "button";
      if (g.ids.length === 1) {
        const p = byId.get(g.ids[0])!;
        el.className = `explore-pin is-${p.kind}${p.tone !== null ? ` tone-${p.tone}` : ""}${p.id === sel ? " is-selected" : ""}`;
        el.dataset.testid = "explore-map-pin";
        el.dataset.id = p.id;
        el.setAttribute("aria-label", p.label);
        if (p.id === sel) el.setAttribute("aria-current", "true");
        if (p.kind === "atm") el.innerHTML = ATM_GLYPH;
        else if (p.logo) {
          const img = document.createElement("img");
          img.src = p.logo;
          img.alt = "";
          img.draggable = false;
          el.append(img);
          el.classList.add("has-image");
        } else el.textContent = p.text;
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          pick(p.id);
        });
        markers.current.push(new Marker({ element: el, anchor: "center" }).setLngLat([p.at.lon, p.at.lat]).addTo(m));
      } else {
        const members = g.ids.map((id) => byId.get(id)!);
        el.className = "explore-pin is-group";
        el.dataset.testid = "explore-map-group";
        el.dataset.ids = g.ids.join(",");
        el.textContent = String(g.ids.length);
        el.setAttribute("aria-label", many(g.ids.length));
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          const b = boundsOf(members.map((p) => p.at))!;
          // Places at one address never come apart: the group opens its first place instead.
          if (m.getZoom() >= GROUP_MAX_ZOOM - 0.1 || (b[0][0] === b[1][0] && b[0][1] === b[1][1])) pick(members[0].id);
          else m.fitBounds(b as LngLatBoundsLike, { padding: FIT_PADDING, maxZoom: GROUP_MAX_ZOOM });
        });
        markers.current.push(new Marker({ element: el, anchor: "center" }).setLngLat(m.unproject([g.x, g.y])).addTo(m));
      }
    }
    // Redrawing replaces the buttons: keyboard focus goes back to the same place's pin.
    if (refocus) {
      const again = markers.current.map((mk) => mk.getElement()).find((e) => e.dataset.id === refocus || e.dataset.ids?.split(",").includes(refocus.split(",")[0]));
      again?.focus();
    }
  };

  /** Frames the chosen place and what is near it; a far-off place in the list does not pull the
   * view out to a continent. */
  const fit = (animate: boolean) => {
    const m = map.current;
    if (!m) return;
    const { points: pts, center: at } = latest.current;
    const near = nearOf(pts, at, FIT_RADIUS_KM);
    // A later page ("Show more") adds farther places: the view the user moved stays.
    const key = `${at.lat},${at.lon}:${near.map((p) => p.id).join(",")}`;
    if (key === fitted.current) return;
    fitted.current = key;
    if (near.length === 0) {
      m.jumpTo({ center: [at.lon, at.lat], zoom: 13 });
      return;
    }
    const b = boundsOf([at, ...near.map((p) => p.at)])!;
    m.fitBounds(b as LngLatBoundsLike, { padding: FIT_PADDING, maxZoom: MAX_FIT_ZOOM, animate });
  };

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    let m: MapLibre;
    try {
      m = new MapLibre({
        container: node,
        style: dark ? MAP_STYLES.dark : MAP_STYLES.light,
        center: [center.lon, center.lat],
        zoom: 12,
        attributionControl: false,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        fadeDuration: 0,
        maxZoom: 18,
      });
    } catch {
      onFail();
      return;
    }
    // The licence's credit: MapLibre's own control at the top (the list's sheet covers the foot on
    // a phone), folded as CREDIT_SHOWN_MS says.
    m.addControl(new AttributionControl({ compact: true }), "top-right");
    let creditTimer: ReturnType<typeof setTimeout> | undefined;
    const foldCredit = () => {
      clearTimeout(creditTimer);
      creditShown = true;
      const credit = node.querySelector(".maplibregl-ctrl-attrib.maplibregl-compact-show");
      credit?.classList.remove("maplibregl-compact-show");
      credit?.setAttribute("open", "");
    };
    m.on("styledata", () => {
      if (creditShown) foldCredit();
    });
    m.on("movestart", (e) => {
      if (e.originalEvent) foldCredit();
    });
    m.on("click", foldCredit);
    m.touchZoomRotate.disableRotation();
    m.keyboard.disableRotation();
    map.current = m;
    m.getCanvas().setAttribute("aria-label", label);
    // A style, tile host or worker that never answers leaves the box quiet instead of pulsing.
    const giveUp = setTimeout(onFail, LOAD_TIMEOUT_MS);
    m.on("load", () => {
      clearTimeout(giveUp);
      if (creditShown) foldCredit();
      else creditTimer = setTimeout(foldCredit, CREDIT_SHOWN_MS);
      ready.current = true;
      fit(false);
      draw();
      onReady();
    });
    m.on("zoomend", draw);
    // The style failing is fatal; a tile that fails just leaves its square blank.
    m.on("error", (e) => {
      if (!ready.current && !("sourceId" in e) && !("tile" in e)) onFail();
    });
    const resize = new ResizeObserver(() => m.resize());
    resize.observe(node);
    return () => {
      clearTimeout(giveUp);
      clearTimeout(creditTimer);
      resize.disconnect();
      for (const old of markers.current) old.remove();
      markers.current = [];
      map.current = null;
      ready.current = false;
      fitted.current = "";
      m.remove();
    };
    // The map is made once per theme; points and selection redraw below.
  }, [dark]); // eslint-disable-line react-hooks/exhaustive-deps

  const drawn = `${center.lat},${center.lon}|${points.map((p) => `${p.id}@${p.at.lat},${p.at.lon}${p.logo ? "*" : ""}`).join("|")}`;
  useEffect(() => {
    if (!ready.current) return;
    fit(true);
    draw();
  }, [drawn, selected]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const m = map.current;
    const p = points.find((x) => x.id === selected);
    if (!m || !ready.current || !p) return;
    const at = m.project([p.at.lon, p.at.lat]);
    const { clientWidth: w, clientHeight: h } = m.getContainer();
    if (at.x < PADDING || at.y < PADDING || at.x > w - PADDING || at.y > h - PADDING) m.easeTo({ center: [p.at.lon, p.at.lat] });
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={box} className={`explore-map-canvas${dark ? " is-dark" : ""}`} data-testid="explore-map-canvas" />;
}
