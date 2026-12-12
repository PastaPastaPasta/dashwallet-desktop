// dw-fixture-module: never in a production build (vite.config.ts, noFixtureModules).
// Explore over a small directory around New York: brands paid in Dash or by gift card, online
// shops, ATMs, and the places a city or ZIP search finds. The download is instant; a page the
// browser reports offline fails it as `offline`, as the app does with no network.

import type { AppError } from "../api/generated/commands";
import type { AtmKind, AtmPage, AtmQuery, AtmSummary, Coord, ExploreLocation, ExploreStatus, Installed, MerchantDetail, MerchantKind, MerchantPage, MerchantQuery, MerchantSummary, PaymentMethod, Place, ProviderOffer, SyncError } from "../api/generated/types";
import type { Handlers } from "./handlers";
import type { World } from "./scenarios";

const fail = (message: string): AppError => ({ code: "invalid_argument", message, data: null });

interface Row {
  id: number;
  address: string[];
  city: string;
  territory: string;
  coord: Coord;
  phone: string | null;
  website: string | null;
}

interface Brand {
  merchantId: string;
  name: string;
  payment: PaymentMethod;
  online: boolean;
  discountBps: number;
  logo: boolean;
  website: string | null;
  providers: ProviderOffer[];
  rows: Row[];
}

let nextRow = 100;
const row = (street: string, city: string, territory: string, lat: number, lon: number, phone: string | null = null, website: string | null = null): Row => ({
  id: nextRow++,
  address: [street],
  city,
  territory,
  coord: { lat, lon },
  phone,
  website,
});

const BRANDS: Brand[] = [
  {
    merchantId: "f-bean",
    name: "Bean & Barrel Coffee",
    payment: "dash",
    online: false,
    discountBps: 0,
    logo: true,
    website: "bean-barrel.example",
    providers: [],
    rows: [
      row("212 W 41st St", "New York", "New York", 40.7559, -73.9886, "+1 212 555 0141"),
      row("88 Orchard St", "New York", "New York", 40.7187, -73.9903, "+1 212 555 0188"),
      row("14 Newark Ave", "Jersey City", "New Jersey", 40.7196, -74.0431),
    ],
  },
  {
    merchantId: "f-grocer",
    name: "Hudson Market",
    payment: "giftCard",
    online: true,
    discountBps: 450,
    logo: true,
    website: "hudsonmarket.example",
    providers: [
      { provider: "CTX", discountBps: 450, denominations: "min-max" },
      { provider: "PiggyCards", discountBps: 300, denominations: "fixed" },
    ],
    rows: [
      row("250 W 57th St", "New York", "New York", 40.7663, -73.9822, "+1 212 555 0250"),
      row("405 Broadway", "Brooklyn", "New York", 40.7106, -73.9615),
      row("1 Journal Sq", "Jersey City", "New Jersey", 40.7330, -74.0627),
      row("1600 Market St", "Philadelphia", "Pennsylvania", 39.9526, -75.1675),
    ],
  },
  {
    merchantId: "f-pizza",
    name: "Slice of Liberty",
    payment: "dash",
    online: false,
    discountBps: 0,
    logo: false,
    website: null,
    providers: [],
    // As in the live directory, some of a chain's places come without an address.
    rows: [
      row("71 Carmine St", "New York", "New York", 40.7302, -74.0040, "+1 212 555 0171"),
      row("", "", "", 40.7121, -74.0062),
      row("120 Delancey St", "New York", "New York", 40.7181, -73.9879),
      row("", "", "", 40.7052, -73.9961),
      row("9 Stone St", "New York", "New York", 40.7044, -74.0119),
      row("410 Grand St", "New York", "New York", 40.7155, -73.9836),
      row("", "", "", 40.7010, -73.9905),
      row("57 Front St", "Brooklyn", "New York", 40.7025, -73.9870),
      row("230 Smith St", "Brooklyn", "New York", 40.6840, -73.9920),
    ],
  },
  {
    merchantId: "f-books",
    name: "Lantern Books",
    payment: "dash",
    online: true,
    discountBps: 0,
    logo: false,
    website: "lanternbooks.example",
    providers: [],
    rows: [row("31 Bedford Ave", "Brooklyn", "New York", 40.7224, -73.9509, "+1 718 555 0131")],
  },
  {
    merchantId: "f-hardware",
    name: "Ironside Hardware",
    payment: "giftCard",
    online: true,
    discountBps: 280,
    logo: false,
    website: "ironside.example",
    providers: [{ provider: "CTX", discountBps: 280, denominations: "min-max" }],
    rows: [
      row("1 Ironside Way", "Hoboken", "New Jersey", 40.7440, -74.0324),
      row("300 Fulton St", "Brooklyn", "New York", 40.6928, -73.9874),
    ],
  },
  {
    merchantId: "f-cinema",
    name: "Paragon Cinemas",
    payment: "giftCard",
    online: true,
    discountBps: 800,
    logo: true,
    website: "paragoncinemas.example",
    providers: [{ provider: "PiggyCards", discountBps: 800, denominations: "fixed" }],
    rows: [row("850 Broadway", "New York", "New York", 40.7340, -73.9910)],
  },
  {
    merchantId: "f-vpn",
    name: "Cloudline VPN",
    payment: "dash",
    online: true,
    discountBps: 0,
    logo: false,
    website: "cloudline.example",
    providers: [],
    rows: [],
  },
  {
    merchantId: "f-games",
    name: "Pixel Arcade",
    payment: "giftCard",
    online: true,
    discountBps: 350,
    logo: false,
    website: "pixelarcade.example",
    providers: [{ provider: "CTX", discountBps: 350, denominations: "min-max" }],
    rows: [],
  },
  {
    merchantId: "f-flowers",
    name: "Petal Post",
    payment: "giftCard",
    online: true,
    discountBps: 600,
    logo: false,
    website: "petalpost.example",
    providers: [{ provider: "PiggyCards", discountBps: 600, denominations: "min-max" }],
    rows: [],
  },
  {
    merchantId: "f-hosting",
    name: "Northwind Hosting",
    payment: "dash",
    online: true,
    discountBps: 0,
    logo: false,
    website: "northwind.example",
    providers: [],
    rows: [],
  },
  {
    merchantId: "f-dentist",
    name: "Midtown Dental Studio",
    payment: "dash",
    online: false,
    discountBps: 0,
    logo: false,
    website: "midtowndental.example",
    providers: [],
    rows: [row("500 5th Ave", "New York", "New York", 40.7540, -73.9810, "+1 212 555 0500")],
  },
  {
    merchantId: "f-tacos",
    name: "Taqueria Sol",
    payment: "dash",
    online: false,
    discountBps: 0,
    logo: false,
    website: null,
    providers: [],
    rows: [row("120 Grand St", "Hoboken", "New Jersey", 40.7380, -74.0350, "+1 201 555 0120")],
  },
];

interface Atm {
  id: number;
  name: string;
  manufacturer: string;
  kind: AtmKind;
  street: string;
  city: string;
  territory: string;
  postcode: string;
  coord: Coord;
  phone: string | null;
  website: string | null;
}

const ATMS: Atm[] = [
  { id: 900, name: "Corner News & Deli", manufacturer: "General Bytes", kind: "buyAndSell", street: "302 Washington St", city: "Hoboken", territory: "New Jersey", postcode: "07030", coord: { lat: 40.7406, lon: -74.0297 }, phone: "+1 201 555 0302", website: "atm-operator.example" },
  { id: 901, name: "Bleecker Smoke Shop", manufacturer: "Genesis Coin", kind: "buy", street: "155 Bleecker St", city: "New York", territory: "New York", postcode: "10012", coord: { lat: 40.7287, lon: -74.0004 }, phone: null, website: null },
  { id: 902, name: "Atlantic Laundromat", manufacturer: "General Bytes", kind: "buy", street: "640 Atlantic Ave", city: "Brooklyn", territory: "New York", postcode: "11217", coord: { lat: 40.6835, lon: -73.9757 }, phone: "+1 718 555 0640", website: null },
  { id: 903, name: "Journal Square Market", manufacturer: "Lamassu", kind: "sell", street: "2 Journal Sq", city: "Jersey City", territory: "New Jersey", postcode: "07306", coord: { lat: 40.7327, lon: -74.0633 }, phone: null, website: "atm-operator.example" },
];

/** The row an online-only brand's website is opened through. */
const ONLINE_ROWS = new Map(BRANDS.filter((b) => !b.rows.length).map((b) => [b.merchantId, nextRow++]));

/** Hudson Market's logo, also its gift card's (fixture/giftCards.ts). */
export const HUDSON_MARKET_LOGO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAAB10lEQVR42u3dQU7DMBAFUDLqeUCC89EF92PBjVggVUi0aUgse8Z9f0chyJkXTxKTluX5/fVJxiWUAAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAkPY5FR3318fn3xdfzm/ldmSp9WDW1bqXligDsLH05RgKAOwofSGGmLv6TX7D4wK0ql1mg5i++skNkp4D7tbramfft5X7gGYn1Z9vJW/6BVrQSgW3HMIrP5PQJiarfjmDMmtB/23fVW6GY8rqFzLIBdCnP6TqQjHr4V9lEvh7AIARnSFPF8o+A473EKuhAgCA3MriwzrGZsBqaPLVys4n7a4zoNBCcTeGUP2xow3VHzvmUP2xI3cZOvt9QN3Dv8/4zQB3wgAEAAAZlOxPxl2WBI68PyDzldgpf+l/f7nvHTKZH1nUggBsOITvvt5qWwBmgABYOWFuOZEe2RaA+4Bkk2DftfyRbQE06xslVsK1IAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAKgBU/PeCPcdvBjxAC6o7CTqMPKbZk6Jjjsn2p9xoB3x0sU/OHQwgroIACAAAAgCAAAAAQAAAEAAABAAAAQBAAAAQAAAEwPz5Bu+CkCtFwOKlAAAAAElFTkSuQmCC";

/** Three brands' logos, drawn for the fixture (128 px PNGs). */
const LOGOS: Record<string, string> = {
  "f-bean": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAACaElEQVR42u3dzXnrIBCF4YQnHXrjIlxOisgmraSIVHBLuPv8KLKMmBl4z9q24HycAUmWeP73+fFEcWosAAAAAgAAAgAAAgAAAgAAAgAAAgAAAgAAAgAAAgAAOkcv5Vp8u162P/D69l6oO89V/pbyp+9FSWQH8JvvP5p714cB6Gl9XQwZAWxUm50mPv4L666CNsZvF+8OzCWrJKDXsN1pcZIotMncLxeFNpn7d9magcFLZvfv+uLr2/uBn7pdL7G1KHgO2LbsN2u6j9xABo37sbWo5XR/vFNRDFpO90NqQgiDSpejs51DVQWQ+XryeMatSg+HWTOYQboSVOt2SjEA+Yf/+MO5J7xMAvYMq7vuc80RAglYIwEVl/Bj2pwoAXnqz2wJqGvigJabA1Y6D6AAAI/cIs9Qu85ugwQoQQBY/wT2QgKUIABodQBrXoQ4HcBMDp7XFyVICQKAAACAAACAAACAAACAAACAAADgQc30qMV5fcn7qoJFHpVRggAAgKYFMEcdP7UXEqAEAZAhv2lXome3QQKUIACqp7h0yxMlYM0LEm2aoVS0zeaAZSbhPQMqTxUadlAJWGkZenhYDQ7ByMOVeX29BKwSgsFpC0jA4T1IplwuV5qEpzwpazmtDAlBCOBWazif51FUvCJL0HafR+5Gtej+AY8w+P7FKicZX5RiF6WoPWQyTOx5X1UwwNAMy6osy9CODGotatNtZdhl7j22O83SCfjTndv10iUK2c7m7KYKQD837Sccs1StUm1qA9hPwp7yVHkVBAABAAABAAABAAABAAABAAABAAABAAABAAABAAB1039YYBaY4LixhwAAAABJRU5ErkJggg==",
  "f-grocer": HUDSON_MARKET_LOGO,
  "f-cinema": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAACQElEQVR42u3dQU4jUQyEYWL1MWY5e64wJ+Fw3Ij7zGIWSCwQjID0a9vPX62jxM+/q6wknc7t968/D5Sn0AIAACAAACAAACAAACAAACAAACAAACAAACAAACAAPtXL818AaCqA1/FvbQIOAGBq+m/lgL4wRBAAJ418UxNwAABT1++GDugIRgQBMDh/NnRAOzyhvwDYAVIIgJn5s20ENUIVegqAJSyFAJiZPyIIgJXj38I3HADA7OUROgiACNp6/It7iAOSdbvnlmXbB/QX9fh05DjgnhfW/RMcMNwKp8xf1CllYPfPXMKjGJx42KhZ1pDun7YDhqyEFRMWXQrdsvsL34htxmDdcaJj0dt0f9UO2GYlXDBDsccx+pYdOx2mY8Gx35F6lXq7/g8cKq+E66ckJhyycmEx56g1S4ppB65WzC39T3xyV0L6HMTk6avgwhibAEUy0FURACStgSJvRzgAAABoNIDELK6wBjgAAABm5k+RAjhABAFAQwEU+TAgtwwOSFbvi9fePlJ28+7M7j90vgwy7SvJe2b2P+3+8dOO+1J+Rfc7WuHYpvXvHuaGTSfnz3dH+7uPzwJ2bDP4Ta0Qu3a/y1Y4Nm59CytUvDp63cwmvnSbCFragseno1oiRanWX9OdUgyujqDPQiClKR8Wc3ElMWfwa1oh0rs/Fn8ygFL7cMoPNN4yt+ybo9cKrywvJg9+BSvk/0RpuHwnDAAABAAABAAABAAABAAABAAABAAABAAABAAABAAABAAAtED/AMOssSYgbjDmAAAAAElFTkSuQmCC",
};

/** When the fixture's directory was published: 2026-12-08 06:00 UTC. */
const PUBLISHED = 1_796_623_200_000;

interface ExploreWorld {
  consented: boolean;
  installed: Installed | null;
  checkedAt: number | null;
  lastError: SyncError | null;
}

const worlds = new WeakMap<World, ExploreWorld>();
const exploreOf = (w: World): ExploreWorld => {
  let e = worlds.get(w);
  if (!e) worlds.set(w, (e = { consented: false, installed: null, checkedAt: null, lastError: null }));
  return e;
};

function status(e: ExploreWorld): ExploreStatus {
  return {
    consented: e.consented,
    installed: e.installed,
    directory: e.installed ? "fixture/explore/mainnet.db" : "",
    sourceHost: "firebasestorage.googleapis.com",
    checkedAt: e.checkedAt,
    lastError: e.lastError,
  };
}

function installedOf(): Installed {
  const merchants = BRANDS.reduce((n, b) => n + Math.max(b.rows.length, 1), 0);
  return { timestamp: PUBLISHED, syncedAt: Math.floor(Date.now() / 1000), merchants, atms: ATMS.length, bytes: 63_864_832 };
}

function installedOrThrow(w: World) {
  if (!exploreOf(w).installed) throw fail("The directory is not downloaded.");
}

function kmBetween(a: Coord, b: Coord): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Every word of `text` starts some word of `name`, as the directory's full-text search does. */
function matches(name: string, text: string): boolean {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 6) ?? [];
  const own = name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.every((q) => own.some((o) => o.startsWith(q)));
}

function checkPage(offset: number, limit: number, radiusKm: number | null, at: Coord | null) {
  if (limit < 1 || limit > 50 || offset < 0) throw fail("bad page");
  if (radiusKm !== null && !(radiusKm >= 1 && radiusKm <= 500)) throw fail("bad radius");
  if (at && !(Math.abs(at.lat) <= 90 && Math.abs(at.lon) <= 180)) throw fail("bad coordinate");
}

function location(r: Row, at: Coord | null): ExploreLocation {
  return { id: r.id, address: r.address, city: r.city, territory: r.territory, coord: r.coord, distanceKm: at ? kmBetween(at, r.coord) : null, phone: r.phone };
}

function summaryOf(b: Brand, at: Coord | null, rows: Row[] = b.rows): MerchantSummary {
  const located = rows.map((r) => location(r, at));
  const nearest = at ? [...located].sort((x, y) => x.distanceKm! - y.distanceKm!)[0] ?? null : located[0] ?? null;
  const kind: MerchantKind = b.rows.length === 0 ? "online" : b.online ? "both" : "physical";
  return {
    merchantId: b.merchantId,
    rowId: nearest?.id ?? b.rows[0]?.id ?? ONLINE_ROWS.get(b.merchantId)!,
    name: b.name,
    kind,
    payment: b.payment,
    discountBps: b.discountBps,
    locations: b.rows.length,
    nearest,
    hasLogo: b.logo,
  };
}

function page<T>(items: T[], offset: number, limit: number): { items: T[]; total: number; offset: number } {
  return { items: items.slice(offset, offset + limit), total: items.length, offset };
}

function merchants(q: MerchantQuery): MerchantPage {
  checkPage(q.offset, q.limit, q.radiusKm, q.at);
  if (q.scope === "nearby" && !q.at) throw fail("Nearby needs a place.");
  const radius = q.radiusKm ?? 32;
  const found: MerchantSummary[] = [];
  for (const b of BRANDS) {
    if (q.text.trim() && !matches(b.name, q.text)) continue;
    if (q.payment !== "any" && b.payment !== q.payment) continue;
    let rows = b.rows;
    if (q.territory) rows = rows.filter((r) => r.territory === q.territory);
    if (q.scope === "online" && !b.online) continue;
    if (q.scope === "nearby") {
      rows = rows.filter((r) => kmBetween(q.at!, r.coord) <= radius);
      if (!rows.length) continue;
    }
    if (q.scope === "all" && q.territory && !rows.length) continue;
    found.push(summaryOf(b, q.at, q.scope === "online" ? b.rows : rows));
  }
  const far = Number.MAX_VALUE;
  const byName = (a: MerchantSummary, b: MerchantSummary) => a.name.localeCompare(b.name);
  const dist = (m: MerchantSummary) => (m.kind === "online" || q.scope === "online" ? far : m.nearest?.distanceKm ?? far);
  if (q.sort === "name" || !q.at) found.sort(q.sort === "discount" ? (a, b) => b.discountBps - a.discountBps || byName(a, b) : byName);
  else if (q.sort === "discount") found.sort((a, b) => b.discountBps - a.discountBps || dist(a) - dist(b));
  else found.sort((a, b) => dist(a) - dist(b) || byName(a, b));
  return page(found, q.offset, q.limit);
}

function merchant(id: string, at: Coord | null): MerchantDetail | null {
  const b = BRANDS.find((x) => x.merchantId === id);
  if (!b) return null;
  const locations = b.rows.map((r) => location(r, at)).sort((x, y) => (x.distanceKm ?? 0) - (y.distanceKm ?? 0)).slice(0, 30);
  return { summary: summaryOf(b, at), website: b.website, phone: b.rows[0]?.phone ?? null, providers: b.providers, locations };
}

function atms(q: AtmQuery): AtmPage {
  checkPage(q.offset, q.limit, q.radiusKm, q.at);
  const radius = q.radiusKm ?? 32;
  const found = ATMS.filter((a) => {
    if (q.text.trim() && !matches(`${a.name} ${a.manufacturer}`, q.text)) return false;
    if (q.filter === "buy" && a.kind === "sell") return false;
    if (q.filter === "sell" && a.kind === "buy") return false;
    return !q.at || kmBetween(q.at, a.coord) <= radius;
  }).map(
    (a): AtmSummary => ({
      id: a.id,
      name: a.name,
      manufacturer: a.manufacturer,
      kind: a.kind,
      address: [a.street],
      city: a.city,
      territory: a.territory,
      postcode: a.postcode,
      coord: a.coord,
      distanceKm: q.at ? kmBetween(q.at, a.coord) : null,
      phone: a.phone,
      hasWebsite: a.website !== null,
    }),
  );
  if (q.at && q.sort !== "name") found.sort((a, b) => a.distanceKm! - b.distanceKm!);
  else found.sort((a, b) => a.name.localeCompare(b.name));
  return page(found, q.offset, q.limit);
}

const PLACES: (Place & { postcodes: string[] })[] = [
  { label: "New York, New York", coord: { lat: 40.7484, lon: -73.9857 }, postcodes: ["10001", "10012", "10018", "10036"] },
  { label: "Brooklyn, New York", coord: { lat: 40.6928, lon: -73.9903 }, postcodes: ["11201", "11211", "11217"] },
  { label: "Hoboken, New Jersey", coord: { lat: 40.7440, lon: -74.0324 }, postcodes: ["07030"] },
  { label: "Jersey City, New Jersey", coord: { lat: 40.7178, lon: -74.0431 }, postcodes: ["07302", "07306"] },
  { label: "Philadelphia, Pennsylvania", coord: { lat: 39.9526, lon: -75.1652 }, postcodes: ["19103"] },
];

function places(text: string): Place[] {
  const q = text.trim().toLowerCase();
  if (q.length < 2) return [];
  return PLACES.filter((p) => (/\d/.test(q) ? p.postcodes.some((c) => c.startsWith(q)) : p.label.toLowerCase().startsWith(q))).map(({ label, coord }) => ({ label, coord }));
}

function contactOf(kind: "merchant" | "atm", id: number) {
  if (kind === "atm") return ATMS.find((a) => a.id === id) ?? null;
  for (const b of BRANDS) {
    const r = b.rows.find((x) => x.id === id);
    if (r) return { website: r.website ?? b.website, phone: r.phone, coord: r.coord };
    if (ONLINE_ROWS.get(b.merchantId) === id) return { website: b.website, phone: null, coord: null };
  }
  return null;
}

const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

export function exploreHandlers(): Handlers {
  return {
    explore_status: (_a, { world }) => status(exploreOf(world)),
    explore_consent: ({ agreed }, { world }) => {
      const e = exploreOf(world);
      if (agreed) e.consented = true;
      else Object.assign(e, { consented: false, installed: null, checkedAt: null, lastError: null });
      return status(e);
    },
    explore_sync: (_a, { world }) => {
      const e = exploreOf(world);
      if (!e.consented) throw fail("The directory download was not agreed to.");
      e.checkedAt = Math.floor(Date.now() / 1000);
      if (offline()) e.lastError = "offline";
      else {
        e.lastError = null;
        if (!e.installed) e.installed = installedOf();
      }
      return status(e);
    },
    explore_merchants: ({ query }, { world }) => (installedOrThrow(world), merchants(query)),
    explore_merchant: ({ merchantId, at }, { world }) => (installedOrThrow(world), merchant(merchantId, at)),
    explore_atms: ({ query }, { world }) => (installedOrThrow(world), atms(query)),
    explore_places: ({ text }, { world }) => (installedOrThrow(world), places(text)),
    explore_territories: (_a, { world }) => (installedOrThrow(world), [...new Set(BRANDS.flatMap((b) => b.rows.map((r) => r.territory)))].sort()),
    explore_logo: ({ merchantId }, { world }) => (exploreOf(world).consented ? (LOGOS[merchantId] ?? null) : null),
    explore_open: ({ kind, id, action }, { world }) => {
      installedOrThrow(world);
      const c = contactOf(kind, id);
      const has = action === "website" ? c?.website : action === "call" ? c?.phone : c?.coord;
      if (!has) throw fail("The directory lists no such detail for this place.");
      return null;
    },
    explore_open_buy: ({ provider }, { world }) => {
      if (provider === "faucet" && world.launch.network.kind !== "testnet") throw fail("The faucet gives test Dash on testnet only.");
      return null;
    },
  };
}
