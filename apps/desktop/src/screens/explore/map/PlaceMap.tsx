// The map over Stores and ATMs, in its own chunk: MapLibre GL with OpenFreeMap's keyless vector
// tiles (no account, no key; attribution through MapLibre's own control). Pins are DOM markers so
// they read like the rows they stand for; pins that would overlap become one numbered pin.

import { AttributionControl, Map as MapLibre, Marker, setWorkerUrl, type LngLatBoundsLike } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef } from "react";
import type { GeoPoint } from "../../../app/device";
import { boundsOf, groupPins } from "./cluster";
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
const LOAD_TIMEOUT_MS = 20_000;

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
  const latest = useRef({ points, selected, onSelect, groupLabel });
  latest.current = { points, selected, onSelect, groupLabel };
  const fitted = useRef<string>("");
  const ready = useRef(false);

  const draw = () => {
    const m = map.current;
    if (!m) return;
    const { points: pts, selected: sel, onSelect: pick, groupLabel: many } = latest.current;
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
        el.textContent = String(g.ids.length);
        el.setAttribute("aria-label", many(g.ids.length));
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          const b = boundsOf(members.map((p) => p.at));
          if (b) m.fitBounds(b as LngLatBoundsLike, { padding: FIT_PADDING, maxZoom: 16 });
        });
        markers.current.push(new Marker({ element: el, anchor: "center" }).setLngLat(m.unproject([g.x, g.y])).addTo(m));
      }
    }
  };

  const fit = (animate: boolean) => {
    const m = map.current;
    if (!m) return;
    const { points: pts } = latest.current;
    const key = pts.map((p) => p.id).join(",");
    if (key === fitted.current) return;
    fitted.current = key;
    const b = boundsOf(pts.length ? pts.map((p) => p.at) : [center]);
    if (!b) return;
    if (pts.length <= 1) m.jumpTo({ center: [pts[0]?.at.lon ?? center.lon, pts[0]?.at.lat ?? center.lat], zoom: 13 });
    else m.fitBounds(b as LngLatBoundsLike, { padding: FIT_PADDING, maxZoom: MAX_FIT_ZOOM, animate });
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
    // The licence's credit, folded to MapLibre's ⓘ at the top (the list's sheet covers the foot).
    m.addControl(new AttributionControl({ compact: true }), "top-right");
    m.touchZoomRotate.disableRotation();
    m.keyboard.disableRotation();
    map.current = m;
    m.getCanvas().setAttribute("aria-label", label);
    // A style, tile host or worker that never answers leaves the box quiet instead of pulsing.
    const giveUp = setTimeout(onFail, LOAD_TIMEOUT_MS);
    m.on("load", () => {
      clearTimeout(giveUp);
      ready.current = true;
      node.querySelector(".maplibregl-compact-show")?.classList.remove("maplibregl-compact-show");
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

  const drawn = points.map((p) => `${p.id}@${p.at.lat},${p.at.lon}${p.logo ? "*" : ""}`).join("|");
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

  return <div ref={box} className="explore-map-canvas" data-testid="explore-map-canvas" />;
}
