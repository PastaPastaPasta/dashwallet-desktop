//! The read-only queries over an installed database: merchants grouped by
//! brand, one merchant's detail and locations, ATMs, and places (city or ZIP)
//! to search near without a location fix. Distances are great-circle
//! kilometres from the given coordinate; the SQL orders by a flat-earth
//! approximation scaled by the latitude's cosine, which keeps the order right
//! at the radii a list shows.

use rusqlite::types::Value;
use rusqlite::{Connection, Row, params_from_iter};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::Store;

/// The most rows one page returns.
pub const MAX_PAGE: u32 = 50;
/// The most locations a merchant's detail lists.
pub const MAX_LOCATIONS: u32 = 30;
const EARTH_KM: f64 = 6371.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
pub struct Coord {
    pub lat: f64,
    pub lon: f64,
}

impl Coord {
    fn valid(self) -> bool {
        self.lat.is_finite()
            && self.lon.is_finite()
            && self.lat.abs() <= 90.0
            && self.lon.abs() <= 180.0
    }

    /// Great-circle distance in kilometres.
    pub fn km_to(self, other: Coord) -> f64 {
        let (p1, p2) = (self.lat.to_radians(), other.lat.to_radians());
        let dp = p2 - p1;
        let dl = (other.lon - self.lon).to_radians();
        let a = (dp / 2.0).sin().powi(2) + p1.cos() * p2.cos() * (dl / 2.0).sin().powi(2);
        2.0 * EARTH_KM * a.sqrt().min(1.0).asin()
    }
}

/// Which merchants: those that sell online, those with a shop near a point, or every one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MerchantScope {
    Online,
    Nearby,
    All,
}

/// How a merchant takes Dash.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PaymentFilter {
    Any,
    /// Pay the merchant in Dash directly.
    Dash,
    /// Buy one of the merchant's gift cards with Dash.
    GiftCard,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ExploreSort {
    /// Nearest first (by name when no coordinate is given).
    Distance,
    Name,
    /// Largest gift card discount first.
    Discount,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MerchantQuery {
    /// Words the name must start; empty for every merchant.
    pub text: String,
    pub scope: MerchantScope,
    pub payment: PaymentFilter,
    /// Where distances are measured from. `nearby` needs it.
    pub at: Option<Coord>,
    /// `nearby`: how far to look (kilometres, 1 to 500).
    pub radius_km: Option<f64>,
    /// Only this state, province or region (`all` and `online`).
    pub territory: Option<String>,
    pub sort: ExploreSort,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MerchantKind {
    Online,
    Physical,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PaymentMethod {
    Dash,
    GiftCard,
}

/// One merchant (brand) in a list, with the location nearest the query's point.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MerchantSummary {
    pub merchant_id: String,
    /// One of the merchant's rows (the nearest location's when it has one): `explore_open` takes it.
    pub row_id: i64,
    pub name: String,
    pub kind: MerchantKind,
    pub payment: PaymentMethod,
    /// The best gift card discount, in hundredths of a percent (280 = 2.8 %).
    pub discount_bps: u32,
    /// Physical locations in the database.
    pub locations: u32,
    /// The nearest location, when the merchant has a shop.
    pub nearest: Option<ExploreLocation>,
    pub has_logo: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExploreLocation {
    /// The location's row: `explore_open` takes it.
    pub id: i64,
    pub address: Vec<String>,
    pub city: Option<String>,
    pub territory: Option<String>,
    pub coord: Coord,
    /// From the query's point, when one was given.
    pub distance_km: Option<f64>,
    pub phone: Option<String>,
}

/// A page of merchants.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MerchantPage {
    pub items: Vec<MerchantSummary>,
    /// Every match, of which `items` is the page at `offset`.
    pub total: u32,
    pub offset: u32,
}

/// A page of ATMs.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AtmPage {
    pub items: Vec<AtmSummary>,
    /// Every match, of which `items` is the page at `offset`.
    pub total: u32,
    pub offset: u32,
}

/// A gift card seller for a merchant.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOffer {
    /// As the database names it: `CTX` or `PiggyCards`.
    pub provider: String,
    pub discount_bps: u32,
    /// `fixed` (set amounts) or `min-max` (any amount in a range).
    pub denominations: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MerchantDetail {
    pub summary: MerchantSummary,
    pub website: Option<String>,
    pub phone: Option<String>,
    pub providers: Vec<ProviderOffer>,
    /// Nearest first when a point was given; at most [`MAX_LOCATIONS`].
    pub locations: Vec<ExploreLocation>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AtmFilter {
    Any,
    /// Buys Dash for cash (sells Dash to you).
    Buy,
    /// Takes Dash and pays out cash.
    Sell,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AtmQuery {
    pub text: String,
    pub filter: AtmFilter,
    pub at: Option<Coord>,
    /// Only within this distance of `at` (kilometres, 1 to 500); `None` for anywhere.
    pub radius_km: Option<f64>,
    pub sort: ExploreSort,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AtmKind {
    Buy,
    Sell,
    BuyAndSell,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AtmSummary {
    pub id: i64,
    pub name: String,
    pub manufacturer: Option<String>,
    pub kind: AtmKind,
    pub address: Vec<String>,
    pub city: Option<String>,
    pub territory: Option<String>,
    pub postcode: Option<String>,
    pub coord: Coord,
    pub distance_km: Option<f64>,
    pub phone: Option<String>,
    pub has_website: bool,
}

/// A city (or the area of a ZIP code) to measure distances from.
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub label: String,
    pub coord: Coord,
}

/// A row `explore_open` acts on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RowKind {
    Merchant,
    Atm,
}

/// What `explore_open` may hand to the OS for a row: its checked website, phone and place.
#[derive(Debug, Clone, PartialEq)]
pub struct Contact {
    pub name: String,
    pub website: Option<String>,
    pub phone: Option<String>,
    pub coord: Option<Coord>,
    pub address: Vec<String>,
}

/// A query on a missing database or a database read failure.
#[derive(Debug)]
pub enum QueryError {
    NotInstalled,
    Invalid(&'static str),
    Db(rusqlite::Error),
}

impl std::fmt::Display for QueryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotInstalled => write!(f, "The merchant directory is not downloaded."),
            Self::Invalid(m) => write!(f, "{m}"),
            Self::Db(e) => write!(f, "The merchant directory could not be read: {e}"),
        }
    }
}

impl std::error::Error for QueryError {}

/// The FTS4 expression for the words a user typed: each word a prefix, all required.
fn fts_expr(text: &str) -> Option<String> {
    let words: Vec<String> = text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(6)
        .map(|w| format!("\"{w}*\""))
        .collect();
    (!words.is_empty()).then(|| words.join(" "))
}

/// The SQL's ordering distance: squared degrees with longitude scaled by `k`.
fn d2_sql(table: &str) -> String {
    format!(
        "(({table}.latitude - :lat) * ({table}.latitude - :lat) + ({table}.longitude - :lon) * :k * ({table}.longitude - :lon) * :k)"
    )
}

struct Sql {
    clauses: Vec<String>,
    params: Vec<(&'static str, Value)>,
}

impl Sql {
    fn new(at: Option<Coord>) -> Self {
        let c = at.unwrap_or(Coord { lat: 0.0, lon: 0.0 });
        let k = c.lat.to_radians().cos().max(0.01);
        Self {
            clauses: Vec::new(),
            params: vec![
                (":lat", Value::Real(c.lat)),
                (":lon", Value::Real(c.lon)),
                (":k", Value::Real(k)),
            ],
        }
    }

    fn bbox(&mut self, table: &str, at: Coord, radius_km: f64) {
        let dlat = radius_km / 111.32;
        let dlon = radius_km / (111.32 * at.lat.to_radians().cos().max(0.01));
        self.clauses.push(format!(
            "{table}.latitude BETWEEN :s AND :n AND {table}.longitude BETWEEN :w AND :e"
        ));
        self.params.extend([
            (":s", Value::Real(at.lat - dlat)),
            (":n", Value::Real(at.lat + dlat)),
            (":w", Value::Real(at.lon - dlon)),
            (":e", Value::Real(at.lon + dlon)),
        ]);
    }

    fn param(&mut self, name: &'static str, v: Value) {
        self.params.push((name, v));
    }

    fn filter(&self) -> String {
        if self.clauses.is_empty() {
            "1".into()
        } else {
            self.clauses.join(" AND ")
        }
    }

    fn named(&self) -> Vec<(&str, &dyn rusqlite::ToSql)> {
        self.params
            .iter()
            .map(|(n, v)| (*n, v as &dyn rusqlite::ToSql))
            .collect()
    }
}

fn opt_text(row: &Row, idx: &str) -> rusqlite::Result<Option<String>> {
    Ok(row
        .get::<_, Option<String>>(idx)?
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty()))
}

fn address(row: &Row, cols: &[&str]) -> rusqlite::Result<Vec<String>> {
    let mut out = Vec::new();
    for c in cols {
        if let Some(text) = opt_text(row, c)? {
            out.extend(
                text.lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .map(str::to_owned),
            );
        }
    }
    Ok(out)
}

fn coord(row: &Row) -> rusqlite::Result<Option<Coord>> {
    let lat: Option<f64> = row.get("latitude")?;
    let lon: Option<f64> = row.get("longitude")?;
    Ok(match (lat, lon) {
        (Some(lat), Some(lon)) if (lat, lon) != (0.0, 0.0) => Some(Coord { lat, lon }),
        _ => None,
    })
}

fn check_page(offset: u32, limit: u32) -> Result<u32, QueryError> {
    if limit == 0 || offset > 1_000_000 {
        return Err(QueryError::Invalid("A page needs 1 to 50 rows."));
    }
    Ok(limit.min(MAX_PAGE))
}

fn check_at(at: Option<Coord>) -> Result<(), QueryError> {
    match at {
        Some(c) if !c.valid() => Err(QueryError::Invalid("A coordinate is out of range.")),
        _ => Ok(()),
    }
}

fn check_radius(r: Option<f64>) -> Result<Option<f64>, QueryError> {
    match r {
        Some(r) if !(r.is_finite() && (1.0..=500.0).contains(&r)) => {
            Err(QueryError::Invalid("A radius is 1 to 500 km."))
        }
        r => Ok(r),
    }
}

const LOGO_SQL: &str = "EXISTS (SELECT 1 FROM merchant x WHERE x.merchantId = m.merchantId AND x.logoLocation IS NOT NULL AND x.logoLocation <> '')";
const DISCOUNT_SQL: &str = "COALESCE((SELECT MAX(g.savingsPercentage) FROM gift_card_providers g WHERE g.merchantId = m.merchantId AND g.active = 1), m.savingsPercentage, 0)";

impl Store {
    fn query<T>(
        &self,
        f: impl FnOnce(&Connection) -> rusqlite::Result<T>,
    ) -> Result<T, QueryError> {
        self.read(f)
            .ok_or(QueryError::NotInstalled)?
            .map_err(QueryError::Db)
    }

    /// Merchants, one row per brand, with the location nearest `q.at`.
    pub fn merchants(&self, q: &MerchantQuery) -> Result<MerchantPage, QueryError> {
        let limit = check_page(q.offset, q.limit)?;
        check_at(q.at)?;
        let radius = check_radius(q.radius_km)?;
        let mut sql = Sql::new(q.at);
        sql.clauses.push("m.active = 1 AND m.merchantId IS NOT NULL AND m.merchantId <> '' AND m.redeemType IS NOT 'url'".into());
        match q.scope {
            MerchantScope::Online => sql.clauses.push("m.type IN ('online', 'both')".into()),
            MerchantScope::Nearby => {
                let at =
                    q.at.ok_or(QueryError::Invalid("Nearby needs a location."))?;
                sql.clauses.push("m.type IN ('physical', 'both')".into());
                sql.bbox("m", at, radius.unwrap_or(32.0));
            }
            MerchantScope::All => {}
        }
        match q.payment {
            PaymentFilter::Any => {}
            PaymentFilter::Dash => sql.clauses.push("m.paymentMethod = 'dash'".into()),
            // Every merchant not paid in Dash is sold by gift card, as its summary reads.
            PaymentFilter::GiftCard => sql.clauses.push("m.paymentMethod IS NOT 'dash'".into()),
        }
        if let Some(t) = q
            .territory
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
        {
            sql.clauses.push("m.territory = :territory".into());
            sql.param(":territory", Value::Text(t.to_owned()));
        }
        if let Some(fts) = fts_expr(&q.text) {
            sql.clauses.push(
                "m.id IN (SELECT docid FROM merchant_fts WHERE merchant_fts MATCH :fts)".into(),
            );
            sql.param(":fts", Value::Text(fts));
        } else if !q.text.trim().is_empty() {
            return Ok(MerchantPage {
                items: Vec::new(),
                total: 0,
                offset: q.offset,
            });
        }
        let d2 = d2_sql("m");
        let order = match (q.sort, q.at) {
            (ExploreSort::Distance, Some(_)) => "d2, m.name COLLATE NOCASE, m.merchantId",
            (ExploreSort::Discount, _) => "discount DESC, m.name COLLATE NOCASE, m.merchantId",
            _ => "m.name COLLATE NOCASE, m.merchantId",
        };
        let filter = sql.filter();
        let at = q.at;
        // SQLite fills bare columns from the row MIN() picked: each brand's nearest location.
        let list = format!(
            "SELECT m.merchantId, m.name, m.type, m.paymentMethod, m.id, m.address1, m.address2, m.address3, m.city, m.territory,
                    m.latitude, m.longitude, m.phone, {DISCOUNT_SQL} AS discount, COUNT(*) AS n,
                    MIN(CASE WHEN m.type = 'online' THEN 1e18 ELSE {d2} END) AS d2,
                    {LOGO_SQL} AS has_logo,
                    SUM(m.type <> 'online') AS physical, SUM(m.type <> 'physical') AS online
             FROM merchant m WHERE {filter}
             GROUP BY m.merchantId ORDER BY {order} LIMIT {limit} OFFSET {}",
            q.offset
        );
        let count = format!("SELECT COUNT(DISTINCT m.merchantId) FROM merchant m WHERE {filter}");
        self.query(|c| {
            let mut stmt = c.prepare_cached(&list)?;
            let items = stmt
                .query_map(&*sql.named(), |r| summary_row(r, at))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let count_params: Vec<_> = sql
                .named()
                .into_iter()
                .filter(|(n, _)| count.contains(n))
                .collect();
            let total = c
                .prepare_cached(&count)?
                .query_row(&*count_params, |r| r.get(0))?;
            Ok(MerchantPage {
                items,
                total,
                offset: q.offset,
            })
        })
    }

    /// One merchant: its links, gift card sellers and locations (nearest `at` first).
    pub fn merchant(
        &self,
        merchant_id: &str,
        at: Option<Coord>,
    ) -> Result<Option<MerchantDetail>, QueryError> {
        check_at(at)?;
        let sql = Sql::new(at);
        let d2 = d2_sql("m");
        let brand = format!(
            "SELECT m.merchantId, m.name, m.type, m.paymentMethod, m.id, m.address1, m.address2, m.address3, m.city, m.territory,
                    m.latitude, m.longitude, m.phone, {DISCOUNT_SQL} AS discount, COUNT(*) AS n,
                    MIN(CASE WHEN m.type = 'online' THEN 1e18 ELSE {d2} END) AS d2,
                    {LOGO_SQL} AS has_logo,
                    SUM(m.type <> 'online') AS physical, SUM(m.type <> 'physical') AS online
             FROM merchant m WHERE m.active = 1 AND m.merchantId = :id GROUP BY m.merchantId"
        );
        let links = "SELECT website, phone FROM merchant WHERE active = 1 AND merchantId = :id
                     ORDER BY (website IS NULL OR website = ''), id LIMIT 1";
        let providers = "SELECT provider, savingsPercentage, denominationsType FROM gift_card_providers
                         WHERE active = 1 AND merchantId = :id ORDER BY savingsPercentage DESC, provider";
        let locations = format!(
            "SELECT m.id, m.address1, m.address2, m.address3, m.city, m.territory, m.latitude, m.longitude, m.phone, {d2} AS d2
             FROM merchant m WHERE m.active = 1 AND m.merchantId = :id AND m.type <> 'online'
             ORDER BY {} LIMIT {MAX_LOCATIONS}",
            if at.is_some() { "d2, m.id" } else { "m.territory, m.city, m.id" }
        );
        let id = Value::Text(merchant_id.to_owned());
        self.query(|c| {
            let mut named = sql.named();
            named.push((":id", &id as &dyn rusqlite::ToSql));
            let mut stmt = c.prepare_cached(&brand)?;
            let mut rows = stmt.query_map(&*named, |r| summary_row(r, at))?;
            let Some(summary) = rows.next().transpose()? else {
                return Ok(None);
            };
            let id_only: &[(&str, &dyn rusqlite::ToSql)] = &[(":id", &id)];
            let (website, phone) = c.prepare_cached(links)?.query_row(id_only, |r| {
                Ok((opt_text(r, "website")?, opt_text(r, "phone")?))
            })?;
            let providers = c
                .prepare_cached(providers)?
                .query_map(id_only, |r| {
                    Ok(ProviderOffer {
                        provider: r.get(0)?,
                        discount_bps: r.get::<_, Option<i64>>(1)?.unwrap_or(0).clamp(0, 10_000)
                            as u32,
                        denominations: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let locations = c
                .prepare_cached(&locations)?
                .query_map(&*named, |r| location_row(r, at))?
                .filter_map(|r| r.transpose())
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(Some(MerchantDetail {
                summary,
                website,
                phone,
                providers,
                locations,
            }))
        })
    }

    /// ATMs that trade Dash.
    pub fn atms(&self, q: &AtmQuery) -> Result<AtmPage, QueryError> {
        let limit = check_page(q.offset, q.limit)?;
        check_at(q.at)?;
        let radius = check_radius(q.radius_km)?;
        let mut sql = Sql::new(q.at);
        sql.clauses
            .push("a.active = 1 AND a.latitude IS NOT NULL AND a.longitude IS NOT NULL".into());
        match q.filter {
            AtmFilter::Any => {}
            AtmFilter::Buy => sql
                .clauses
                .push("a.type IN ('Buy Only', 'Buy and Sell')".into()),
            AtmFilter::Sell => sql
                .clauses
                .push("a.type IN ('Sell Only', 'Buy and Sell')".into()),
        }
        if let (Some(at), Some(r)) = (q.at, radius) {
            sql.bbox("a", at, r);
        }
        if let Some(fts) = fts_expr(&q.text) {
            sql.clauses
                .push("a.id IN (SELECT docid FROM atm_fts WHERE atm_fts MATCH :fts)".into());
            sql.param(":fts", Value::Text(fts));
        } else if !q.text.trim().is_empty() {
            return Ok(AtmPage {
                items: Vec::new(),
                total: 0,
                offset: q.offset,
            });
        }
        let order = match (q.sort, q.at) {
            (ExploreSort::Distance, Some(_)) => "d2, a.name COLLATE NOCASE, a.id",
            _ => "a.name COLLATE NOCASE, a.id",
        };
        let filter = sql.filter();
        let d2 = d2_sql("a");
        let list = format!(
            "SELECT a.id, a.name, a.manufacturer, a.type, a.address1, a.address2, a.city, a.territory, a.postcode,
                    a.latitude, a.longitude, a.phone, a.website, {d2} AS d2
             FROM atm a WHERE {filter} ORDER BY {order} LIMIT {limit} OFFSET {}",
            q.offset
        );
        let count = format!("SELECT COUNT(*) FROM atm a WHERE {filter}");
        let at = q.at;
        self.query(|c| {
            let items = c
                .prepare_cached(&list)?
                .query_map(&*sql.named(), |r| atm_row(r, at))?
                .filter_map(|r| r.transpose())
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let count_params: Vec<_> = sql
                .named()
                .into_iter()
                .filter(|(n, _)| count.contains(n))
                .collect();
            let total = c
                .prepare_cached(&count)?
                .query_row(&*count_params, |r| r.get(0))?;
            Ok(AtmPage {
                items,
                total,
                offset: q.offset,
            })
        })
    }

    /// Cities whose name starts with `text`, or the area of a ZIP or postal
    /// code, from the directory's own addresses: no geocoding service is asked.
    pub fn places(&self, text: &str) -> Result<Vec<Place>, QueryError> {
        let text = text.trim();
        if text.chars().count() < 2 || text.len() > 64 {
            return Ok(Vec::new());
        }
        let code = text.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ')
            && text.chars().any(|c| c.is_ascii_digit());
        let sql = if code {
            "SELECT city, territory, AVG(latitude), AVG(longitude), COUNT(*) AS n FROM atm
             WHERE active = 1 AND city IS NOT NULL AND city <> '' AND latitude IS NOT NULL
               AND (postcode = :q COLLATE NOCASE OR address1 LIKE '%' || :q || '%')
             GROUP BY city COLLATE NOCASE, territory ORDER BY n DESC LIMIT 5"
        } else {
            "SELECT city, territory, AVG(latitude), AVG(longitude), COUNT(*) AS n FROM (
                 SELECT city, territory, latitude, longitude FROM merchant
                 WHERE active = 1 AND type <> 'online' AND city LIKE :q || '%' AND latitude IS NOT NULL
                 UNION ALL
                 SELECT city, territory, latitude, longitude FROM atm
                 WHERE active = 1 AND city LIKE :q || '%' AND latitude IS NOT NULL)
             WHERE city IS NOT NULL AND city <> ''
             GROUP BY city COLLATE NOCASE, territory ORDER BY n DESC LIMIT 8"
        };
        let escaped = text.replace(['%', '_'], "");
        self.query(|c| {
            c.prepare_cached(sql)?
                .query_map(&[(":q", &escaped as &dyn rusqlite::ToSql)], |r| {
                    let city: String = r.get(0)?;
                    let territory: Option<String> = r.get(1)?;
                    let label = match territory
                        .filter(|t| !t.trim().is_empty() && !t.eq_ignore_ascii_case(&city))
                    {
                        Some(t) => format!("{}, {}", city.trim(), t.trim()),
                        None => city.trim().to_owned(),
                    };
                    Ok(Place {
                        label,
                        coord: Coord {
                            lat: r.get(2)?,
                            lon: r.get(3)?,
                        },
                    })
                })?
                .collect()
        })
    }

    /// The states, provinces and regions merchants are in, for the filter.
    pub fn territories(&self) -> Result<Vec<String>, QueryError> {
        self.query(|c| {
            c.prepare_cached(
                "SELECT DISTINCT TRIM(territory) AS t FROM merchant
                 WHERE active = 1 AND territory IS NOT NULL AND TRIM(territory) <> '' ORDER BY t COLLATE NOCASE",
            )?
            .query_map([], |r| r.get(0))?
            .collect()
        })
    }

    /// A merchant's logo URL (any of its rows that has one).
    pub fn logo_url(&self, merchant_id: &str) -> Result<Option<String>, QueryError> {
        self.query(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT logoLocation FROM merchant WHERE merchantId = ?1 AND logoLocation IS NOT NULL AND logoLocation <> '' LIMIT 1",
            )?;
            let mut rows = stmt.query_map([merchant_id], |r| r.get::<_, String>(0))?;
            rows.next().transpose()
        })
    }

    /// The website, phone and place of one row, for `explore_open`.
    pub fn contact(&self, kind: RowKind, id: i64) -> Result<Option<Contact>, QueryError> {
        let sql = match kind {
            // A store's row may leave out the brand's website another row gives;
            // an online row, the brand's phone number too (a store's stays its own).
            RowKind::Merchant => {
                "SELECT name, COALESCE(NULLIF(TRIM(website), ''), (SELECT x.website FROM merchant x WHERE x.merchantId = merchant.merchantId AND x.active = 1 AND TRIM(x.website) <> '' LIMIT 1)) AS website,
                        CASE WHEN type = 'online' THEN COALESCE(NULLIF(TRIM(phone), ''), (SELECT x.phone FROM merchant x WHERE x.merchantId = merchant.merchantId AND x.active = 1 AND x.type <> 'physical' AND TRIM(x.phone) <> '' ORDER BY (x.website IS NULL OR x.website = ''), x.id LIMIT 1)) ELSE phone END AS phone,
                        latitude, longitude, address1, address2, address3, city, territory, type FROM merchant WHERE id = ?1 AND active = 1"
            }
            RowKind::Atm => {
                "SELECT name, website, phone, latitude, longitude, address1, address2, NULL AS address3, city, territory, type FROM atm WHERE id = ?1 AND active = 1"
            }
        };
        self.query(|c| {
            let mut stmt = c.prepare_cached(sql)?;
            let mut rows = stmt.query_map(params_from_iter([id]), |r| {
                let online = r.get::<_, Option<String>>("type")?.as_deref() == Some("online");
                Ok(Contact {
                    name: r.get::<_, Option<String>>("name")?.unwrap_or_default(),
                    website: opt_text(r, "website")?,
                    phone: opt_text(r, "phone")?,
                    coord: if online { None } else { coord(r)? },
                    address: {
                        let mut a = address(r, &["address1", "address2", "address3"])?;
                        a.extend(opt_text(r, "city")?);
                        a.extend(opt_text(r, "territory")?);
                        a
                    },
                })
            })?;
            rows.next().transpose()
        })
    }
}

fn summary_row(r: &Row, at: Option<Coord>) -> rusqlite::Result<MerchantSummary> {
    let physical: i64 = r.get("physical")?;
    let online: i64 = r.get("online")?;
    let kind = match (online > 0, physical > 0) {
        (true, true) => MerchantKind::Both,
        (true, false) => MerchantKind::Online,
        _ => MerchantKind::Physical,
    };
    let nearest = if physical > 0 {
        location_row(r, at)?
    } else {
        None
    };
    let payment = match r.get::<_, Option<String>>("paymentMethod")?.as_deref() {
        Some("dash") => PaymentMethod::Dash,
        _ => PaymentMethod::GiftCard,
    };
    Ok(MerchantSummary {
        merchant_id: r.get("merchantId")?,
        row_id: r.get("id")?,
        name: r
            .get::<_, Option<String>>("name")?
            .unwrap_or_default()
            .trim()
            .trim_end_matches(',')
            .to_owned(),
        kind,
        payment,
        discount_bps: r
            .get::<_, Option<i64>>("discount")?
            .unwrap_or(0)
            .clamp(0, 10_000) as u32,
        locations: physical.clamp(0, u32::MAX as i64) as u32,
        nearest,
        has_logo: r.get::<_, Option<bool>>("has_logo")?.unwrap_or(false),
    })
}

fn location_row(r: &Row, at: Option<Coord>) -> rusqlite::Result<Option<ExploreLocation>> {
    let Some(c) = coord(r)? else { return Ok(None) };
    Ok(Some(ExploreLocation {
        id: r.get("id")?,
        address: address(r, &["address1", "address2", "address3"])?,
        city: opt_text(r, "city")?,
        territory: opt_text(r, "territory")?,
        coord: c,
        distance_km: at.map(|a| a.km_to(c)),
        phone: opt_text(r, "phone")?,
    }))
}

fn atm_row(r: &Row, at: Option<Coord>) -> rusqlite::Result<Option<AtmSummary>> {
    let Some(c) = coord(r)? else { return Ok(None) };
    let kind = match r.get::<_, Option<String>>("type")?.as_deref() {
        Some("Buy and Sell") => AtmKind::BuyAndSell,
        Some("Sell Only") => AtmKind::Sell,
        _ => AtmKind::Buy,
    };
    let city = opt_text(r, "city")?;
    // The source writes the whole address in address1, often ending with the city and country.
    let mut lines = address(r, &["address1", "address2"])?;
    if lines.len() > 1
        && lines
            .last()
            .is_some_and(|l| l.chars().all(|c| c.is_alphabetic() || c == ' '))
    {
        lines.pop();
    }
    Ok(Some(AtmSummary {
        id: r.get("id")?,
        name: r
            .get::<_, Option<String>>("name")?
            .unwrap_or_default()
            .trim()
            .to_owned(),
        manufacturer: opt_text(r, "manufacturer")?,
        kind,
        address: lines,
        city,
        territory: opt_text(r, "territory")?,
        postcode: opt_text(r, "postcode")?,
        coord: c,
        distance_km: at.map(|a| a.km_to(c)),
        phone: opt_text(r, "phone")?,
        has_website: opt_text(r, "website")?.is_some(),
    }))
}
