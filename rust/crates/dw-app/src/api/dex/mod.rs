//! Dash DEX: non-custodial cross-chain swaps powered directly by NEAR Intents
//! 1Click (Buy + Sell, memo-free) and Maya Protocol (Sell + Maya-only assets),
//! requiring zero private API keys.

mod address;
mod providers;
mod store;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use dashcore::hashes::sha256;
use dw_engine::{DashNetwork, NetworkSession, PreparedOutput, Recipient, WalletId};
use dw_vault::LockState;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use self::address::{
    canonical_chain, chain_display_name, example_address, validate_external_address,
};
use self::providers::{
    DexClients, MayaOutcome, NearQuoteBody, base_units_to_human, format_rfc3339_utc,
    human_to_base_units, maya_memo_limit, maya_outcome, maya_pool_usd_price,
};
use self::store::DexStore;
use super::send::{self, BroadcastOutcome};
use crate::error::AppError;
use crate::ipc::commands;
use crate::state::{AppState, parse_wallet_id};

pub(crate) const EXCLUDED: &[(&str, &str)] = &[];

const CATALOG_TTL: Duration = Duration::from_secs(60);
const SLIPPAGE_BPS: u32 = 200; // 2%
const QUOTE_DEADLINE_SECS: u64 = 3_600; // 1 hour deposit window
const MAYA_MIN_DEPOSIT_DUFFS: u64 = 10_000;
const MAX_SWAP_MEMO_BYTES: usize = 80;
/// How long an issued Sell quote stays known after it expires, so a draft
/// made from it can still be broadcast or recorded once.
const SELL_QUOTE_GRACE_SECS: u64 = 86_400;

pub(crate) struct Dex {
    clients: OnceLock<Result<DexClients, AppError>>,
    cache: Mutex<Option<CachedCatalog>>,
    /// Live Sell quotes this app issued, by [`SellQuote::key`]: the only
    /// deposits a Sell draft may pay.
    sell_quotes: Mutex<HashMap<[u8; 32], SellQuote>>,
}

/// What a Sell deposit pays: the reviewed quote's deposit address, amount,
/// swap memo (with its price limit) and expiry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SellQuote {
    deposit_address: String,
    amount_duffs: u64,
    memo: Option<String>,
    expires_at: u64,
}

impl SellQuote {
    fn new(deposit_address: &str, amount_duffs: u64, memo: Option<&str>, expires_at: u64) -> Self {
        Self {
            deposit_address: deposit_address.trim().to_owned(),
            amount_duffs,
            memo: memo.map(str::trim).filter(|m| !m.is_empty()).map(str::to_owned),
            expires_at,
        }
    }

    /// The deposit's one-shot payment key: a second transaction for the
    /// same quote is refused by the engine's invoice binding.
    fn key(&self) -> [u8; 32] {
        let text = format!(
            "dw.dex.sell.v1\n{}\n{}\n{}\n{}",
            self.deposit_address,
            self.amount_duffs,
            self.memo.as_deref().unwrap_or(""),
            self.expires_at
        );
        sha256::Hash::hash(text.as_bytes()).to_byte_array()
    }

    /// The prepared deposit pays exactly this quote: one output to the
    /// deposit address for the amount, the memo output only with a memo, and
    /// otherwise change.
    fn check_outputs(&self, outputs: &[PreparedOutput]) -> Result<(), AppError> {
        let deposit = |o: &PreparedOutput| {
            !o.is_change
                && !o.is_mine
                && o.address.as_deref() == Some(self.deposit_address.as_str())
                && o.amount == self.amount_duffs
        };
        let memo = |o: &PreparedOutput| !o.is_change && !o.is_mine && o.address.is_none() && o.amount == 0;
        let deposits = outputs.iter().filter(|o| deposit(o)).count();
        let memos = outputs.iter().filter(|o| memo(o)).count();
        let others = outputs.iter().any(|o| !deposit(o) && !memo(o) && !o.is_change);
        if deposits != 1 || memos != usize::from(self.memo.is_some()) || others {
            return Err(fail("The swap deposit differs from the reviewed quote. Review the swap again."));
        }
        Ok(())
    }
}

struct CachedCatalog {
    fetched_at: Instant,
    catalog: DexCatalog,
    dash_near_id: Option<String>,
}

impl Default for Dex {
    fn default() -> Self {
        Self {
            clients: OnceLock::new(),
            cache: Mutex::new(None),
            sell_quotes: Mutex::new(HashMap::new()),
        }
    }
}

impl Dex {
    fn clients(&self) -> Result<&DexClients, AppError> {
        self.clients
            .get_or_init(DexClients::new)
            .as_ref()
            .map_err(Clone::clone)
    }

    fn cached(&self) -> Option<(DexCatalog, Option<String>)> {
        let guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        let entry = guard.as_ref()?;
        (entry.fetched_at.elapsed() < CATALOG_TTL)
            .then(|| (entry.catalog.clone(), entry.dash_near_id.clone()))
    }

    fn quotes(&self) -> std::sync::MutexGuard<'_, HashMap<[u8; 32], SellQuote>> {
        self.sell_quotes.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Remembers a live Sell quote handed to the renderer.
    fn issue_sell(&self, quote: &DexQuote, amount_duffs: u64, now: u64) {
        let (Some(address), Some(expires_at)) = (quote.deposit_address.as_deref(), quote.expires_at) else {
            return;
        };
        let issued = SellQuote::new(address, amount_duffs, quote.deposit_memo.as_deref(), expires_at);
        let mut quotes = self.quotes();
        quotes.retain(|_, q| q.expires_at.saturating_add(SELL_QUOTE_GRACE_SECS) > now);
        quotes.insert(issued.key(), issued);
    }

    /// The key of `quote`, refused unless this app issued exactly that quote.
    fn reviewed_sell(&self, quote: &SellQuote) -> Result<[u8; 32], AppError> {
        let key = quote.key();
        match self.quotes().get(&key) {
            Some(issued) if issued == quote => Ok(key),
            _ => Err(fail("This swap quote changed. Review the swap again.")),
        }
    }

    pub(crate) fn sell_quote(&self, key: &[u8; 32]) -> Option<SellQuote> {
        self.quotes().get(key).cloned()
    }

    fn store_cache(&self, catalog: DexCatalog, dash_near_id: Option<String>) {
        let mut guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        *guard = Some(CachedCatalog {
            fetched_at: Instant::now(),
            catalog,
            dash_near_id,
        });
    }
}

pub(super) fn fail(message: impl Into<String>) -> AppError {
    AppError::invalid_argument(message)
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DexDirection {
    Sell,
    Buy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DexProvider {
    Near,
    Maya,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DexOrderStatus {
    AwaitingDeposit,
    Pending,
    Swapping,
    Completed,
    Refunded,
    Failed,
    Expired,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DexAsset {
    /// Canonical identifier, e.g. `"BTC.BTC"`, `"ARB.USDC-0xaf88..."`, `"THOR.RUNE"`.
    pub id: String,
    pub symbol: String,
    pub name: String,
    /// Upper-case chain code, e.g. `"BTC"`, `"ETH"`, `"ARB"`, `"SOL"`.
    pub chain: String,
    pub chain_name: String,
    pub decimals: u8,
    pub price_usd: f64,
    pub near_asset_id: Option<String>,
    pub maya_asset_id: Option<String>,
    pub supports_buy: bool,
    pub supports_sell: bool,
    pub halted: bool,
    pub example_address: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DexCatalog {
    pub assets: Vec<DexAsset>,
    pub dash_price_usd: f64,
    pub maya_global_halt: bool,
    /// Set when NEAR Intents could not be reached or parsed (Buy Dash unavailable).
    pub near_error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DexQuoteRequest {
    pub direction: DexDirection,
    /// Canonical `DexAsset.id` of the non-DASH asset.
    pub asset_id: String,
    /// Human-unit input amount: DASH for Sell, external asset for Buy.
    pub amount: String,
    /// Destination address for Sell; refund address for Buy. Optional when `dry` is true.
    pub address: Option<String>,
    /// True for indicative pricing only (no live deposit address or order created).
    pub dry: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DexQuote {
    pub direction: DexDirection,
    pub provider: DexProvider,
    pub asset_id: String,
    pub from_amount: String,
    pub expected_to_amount: String,
    pub min_to_amount: Option<String>,
    pub estimated_seconds: Option<u64>,
    pub fee_summary: Option<String>,
    pub requires_memo: bool,
    pub deposit_address: Option<String>,
    pub deposit_memo: Option<String>,
    pub expires_at: Option<u64>,
    /// Populated when `dry == false` for Buy orders (already persisted in the wallet).
    pub order_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DexOrder {
    pub id: String,
    pub direction: DexDirection,
    pub provider: DexProvider,
    pub asset_id: String,
    pub symbol: String,
    pub chain: String,
    pub from_amount: String,
    pub expected_to_amount: String,
    pub actual_to_amount: Option<String>,
    pub to_address: String,
    pub refund_address: Option<String>,
    pub deposit_address: String,
    pub deposit_memo: Option<String>,
    pub dash_txid: Option<String>,
    pub outbound_tx_hash: Option<String>,
    pub explorer_url: Option<String>,
    pub refund_reason: Option<String>,
    pub status: DexOrderStatus,
    pub created_at: u64,
    pub expires_at: Option<u64>,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DexRecordSellInput {
    pub provider: DexProvider,
    pub asset_id: String,
    pub symbol: String,
    pub chain: String,
    pub from_amount: String,
    pub expected_to_amount: String,
    pub to_address: String,
    pub deposit_address: String,
    pub deposit_memo: Option<String>,
    pub dash_txid: String,
    pub expires_at: Option<u64>,
}

async fn open_mainnet(state: &AppState) -> Result<(Arc<NetworkSession>, u64), AppError> {
    let (session, epoch) = state.session_and_epoch().await?;
    if *session.network() != DashNetwork::Mainnet {
        return Err(fail("Dash DEX is available on Mainnet only."));
    }
    if !matches!(
        session.vault().status().state,
        LockState::Unlocked | LockState::Unencrypted
    ) {
        return Err(AppError::from(dw_vault::VaultError::Locked));
    }
    Ok((session, epoch))
}

async fn load_catalog(state: &AppState) -> Result<(DexCatalog, Option<String>), AppError> {
    if let Some(hit) = state.dex.cached() {
        return Ok(hit);
    }
    let clients = state.dex.clients()?;
    let (near_res, maya_pools_res, maya_in_res) = tokio::join!(
        clients.near_tokens(),
        clients.maya_pools(),
        clients.maya_inbound_addresses(),
    );

    let (near_tokens, near_error) = match near_res {
        Ok(tokens) => (tokens, None),
        Err(e) => {
            tracing::warn!("dex: NEAR Intents token load failed: {}", e.message);
            (Vec::new(), Some(e.message))
        }
    };
    let maya_pools = match maya_pools_res {
        Ok(pools) => pools,
        Err(e) => {
            tracing::warn!("dex: Maya pools load failed: {}", e.message);
            Vec::new()
        }
    };
    let maya_inbounds = maya_in_res.unwrap_or_default();
    if near_tokens.is_empty() && maya_pools.is_empty() {
        return Err(fail(
            near_error.unwrap_or_else(|| {
                "Could not load swap markets from NEAR Intents or Maya Protocol.".into()
            }),
        ));
    }

    let maya_global_halt = maya_inbounds.iter().any(|a| a.global_trading_paused);
    let maya_halted_chains: HashSet<String> = maya_inbounds
        .iter()
        .filter(|a| a.halted || a.chain_trading_paused || a.global_trading_paused)
        .map(|a| a.chain.to_ascii_uppercase())
        .collect();

    let mut dash_near_id: Option<String> = None;
    let mut dash_price_usd: f64 = 0.0;
    let mut by_key: BTreeMap<String, DexAsset> = BTreeMap::new();

    for tok in &near_tokens {
        let chain = canonical_chain(&tok.blockchain);
        let symbol = tok.symbol.to_ascii_uppercase();
        if chain == "DASH" {
            // Prefer canonical `nep141:` / `omft.near` representation when multiple exist.
            let is_preferred = tok.asset_id.starts_with("nep141:") && tok.asset_id.contains("dash");
            if dash_near_id.is_none() || is_preferred {
                dash_near_id = Some(tok.asset_id.clone());
                if tok.price > 0.0 {
                    dash_price_usd = tok.price;
                }
            }
            continue;
        }
        let id = match &tok.contract_address {
            Some(contract) if !contract.trim().is_empty() => {
                format!("{chain}.{symbol}-{}", contract.trim())
            }
            _ => format!("{chain}.{symbol}"),
        };
        let key = id.to_ascii_uppercase();
        // Prefer `nep141:` canonical asset IDs over secondary representations.
        if let Some(existing) = by_key.get(&key)
            && existing
                .near_asset_id
                .as_deref()
                .is_some_and(|a| a.starts_with("nep141:"))
        {
            continue;
        }
        let chain_name = chain_display_name(&chain).to_owned();
        let name = if symbol == chain || (chain == "BTC" && symbol == "BTC") {
            chain_name.clone()
        } else {
            format!("{symbol} ({chain_name})")
        };
        by_key.insert(
            key,
            DexAsset {
                id,
                symbol,
                name,
                chain: chain.clone(),
                chain_name,
                decimals: tok.decimals,
                price_usd: tok.price,
                near_asset_id: Some(tok.asset_id.clone()),
                maya_asset_id: None,
                supports_buy: true,
                supports_sell: true,
                halted: false,
                example_address: example_address(&chain).map(str::to_owned),
            },
        );
    }

    for pool in &maya_pools {
        if !pool.status.eq_ignore_ascii_case("available") {
            continue;
        }
        if pool.asset.eq_ignore_ascii_case("DASH.DASH") {
            if dash_price_usd <= 0.0 {
                dash_price_usd = maya_pool_usd_price(pool, &maya_pools);
            }
            continue;
        }
        let key = pool.asset.to_ascii_uppercase();
        let chain = pool
            .asset
            .split('.')
            .next()
            .unwrap_or("")
            .to_ascii_uppercase();
        let sym_part = pool.asset.split('.').nth(1).unwrap_or("");
        let symbol = sym_part
            .split('-')
            .next()
            .unwrap_or(sym_part)
            .to_ascii_uppercase();
        let is_maya_halted = maya_global_halt || maya_halted_chains.contains(&chain);

        if let Some(existing) = by_key.get_mut(&key) {
            existing.maya_asset_id = Some(pool.asset.clone());
        } else {
            let chain_name = chain_display_name(&chain).to_owned();
            let name = if symbol == chain {
                chain_name.clone()
            } else {
                format!("{symbol} ({chain_name})")
            };
            let price_usd = maya_pool_usd_price(pool, &maya_pools);
            by_key.insert(
                key,
                DexAsset {
                    id: pool.asset.clone(),
                    symbol,
                    name,
                    chain: chain.clone(),
                    chain_name,
                    decimals: 8,
                    price_usd,
                    near_asset_id: None,
                    maya_asset_id: Some(pool.asset.clone()),
                    supports_buy: false,
                    supports_sell: true,
                    halted: is_maya_halted,
                    example_address: example_address(&chain).map(str::to_owned),
                },
            );
        }
    }

    let mut assets: Vec<DexAsset> = by_key.into_values().collect();
    assets.sort_by(|a, b| {
        asset_rank(&a.id)
            .cmp(&asset_rank(&b.id))
            .then_with(|| a.symbol.cmp(&b.symbol))
            .then_with(|| a.chain.cmp(&b.chain))
    });

    let catalog = DexCatalog {
        assets,
        dash_price_usd,
        maya_global_halt,
        near_error: near_error.clone(),
    };
    // Only cache complete catalogs so a transient NEAR Intents outage recovers on retry.
    if near_error.is_none() {
        state.dex.store_cache(catalog.clone(), dash_near_id.clone());
    }
    Ok((catalog, dash_near_id))
}

fn asset_rank(id: &str) -> u8 {
    match id.to_ascii_uppercase().as_str() {
        "BTC.BTC" => 0,
        "ETH.ETH" => 1,
        "SOL.SOL" => 2,
        s if s.starts_with("ETH.USDC-") || s.starts_with("ARB.USDC-") => 3,
        s if s.starts_with("ETH.USDT-") || s.starts_with("TRON.USDT-") => 4,
        "LTC.LTC" => 5,
        "DOGE.DOGE" => 6,
        "BCH.BCH" => 7,
        "ZEC.ZEC" => 8,
        "XRP.XRP" => 9,
        "ADA.ADA" => 10,
        "NEAR.NEAR" => 11,
        "THOR.RUNE" => 12,
        "MAYA.CACAO" => 13,
        _ => 50,
    }
}

fn map_near_status(raw: &str) -> DexOrderStatus {
    match raw.to_ascii_uppercase().as_str() {
        "PENDING_DEPOSIT" => DexOrderStatus::AwaitingDeposit,
        "KNOWN_DEPOSIT_TX" | "INCOMPLETE_DEPOSIT" => DexOrderStatus::Pending,
        "PROCESSING" => DexOrderStatus::Swapping,
        "SUCCESS" => DexOrderStatus::Completed,
        "REFUNDED" => DexOrderStatus::Refunded,
        "FAILED" => DexOrderStatus::Failed,
        _ => DexOrderStatus::Pending,
    }
}

fn allowed_explorer_url(raw: &str) -> Result<reqwest::Url, AppError> {
    let url = reqwest::Url::parse(raw.trim())
        .map_err(|_| fail("Invalid explorer URL."))?;
    if url.scheme() != "https" {
        return Err(fail("Explorer URL must use HTTPS."));
    }
    let host = url.host_str().unwrap_or("");
    let ok = matches!(
        host,
        "explorer.near-intents.org" | "www.mayascan.org" | "mayascan.org"
    );
    if !ok {
        return Err(fail("Explorer host is not recognized."));
    }
    Ok(url)
}

fn check_wallet_id(wallet_id: &str) -> Result<WalletId, AppError> {
    parse_wallet_id(wallet_id)
}

/// Refuses a Sell deposit whose quote has expired or whose swap memo carries no price limit.
fn check_sell_draft(
    memo: Option<String>,
    expires_at: u64,
    now: u64,
) -> Result<Option<String>, AppError> {
    if expires_at <= now {
        return Err(fail("This swap quote has expired. Refresh the quote and try again."));
    }
    let memo = memo.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    if let Some(m) = &memo
        && maya_memo_limit(m).is_none()
    {
        return Err(fail("This swap has no price limit. Refresh the quote and try again."));
    }
    Ok(memo)
}

/// Points `draft` at `quote` again right before it is signed: its one
/// recipient, the deposit for the quote's amount, and the quote's memo.
/// Refused once the quote expired or a payment for it was recorded.
pub(crate) async fn check_sell_before_prepare(
    state: &AppState,
    draft: u64,
    key: [u8; 32],
    quote: SellQuote,
) -> Result<(), AppError> {
    if quote.expires_at <= now_secs() {
        return Err(fail("This swap quote has expired. Refresh the quote and try again."));
    }
    let d = state.sends.for_payment(draft, Some(key))?;
    let session = state.session().await?;
    refuse_paid(&session, key, None).await?;
    d.set_recipients(vec![deposit_recipient(&quote)])?;
    d.set_swap_memo(quote.memo.map(String::into_bytes))?;
    Ok(())
}

fn deposit_recipient(quote: &SellQuote) -> Recipient {
    Recipient {
        address: quote.deposit_address.clone(),
        amount: quote.amount_duffs,
        subtract_fee_from_amount: false,
        label: Some("Dash DEX".into()),
        message: None,
    }
}

/// Refuses a quote whose deposit was already paid by a transaction other
/// than `txid`.
async fn refuse_paid(session: &NetworkSession, key: [u8; 32], txid: Option<&str>) -> Result<(), AppError> {
    match session.invoice_payment(key).await? {
        Some(paid) if txid != Some(paid.as_str()) => Err(fail(
            "This swap was already sent. Its deposit address must not be paid again.",
        )),
        _ => Ok(()),
    }
}

/// The order record names the quote the sent transaction paid.
async fn check_recorded_sell(session: &NetworkSession, input: &DexRecordSellInput) -> Result<(), AppError> {
    let mismatch = || fail("The swap order does not match the sent transaction.");
    let amount_duffs = human_to_base_units(&input.from_amount, 8)?
        .parse::<u64>()
        .map_err(|_| mismatch())?;
    let expires_at = input.expires_at.ok_or_else(mismatch)?;
    let quote = SellQuote::new(&input.deposit_address, amount_duffs, input.deposit_memo.as_deref(), expires_at);
    match session.invoice_payment(quote.key()).await? {
        Some(txid) if txid == input.dash_txid => Ok(()),
        _ => Err(mismatch()),
    }
}

commands! {
    /// Lists Dash DEX assets supported by NEAR Intents and Maya Protocol with live USD prices.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn dex_assets(state, wallet_id: String) -> DexCatalog {
        let _ = check_wallet_id(&wallet_id)?;
        let _ = open_mainnet(&state).await?;
        let (catalog, _) = load_catalog(&state).await?;
        Ok(catalog)
    }

    /// Quotes a Sell (DASH → asset) or Buy (asset → DASH) swap; `dry: false` returns
    /// live deposit instructions and persists Buy orders for background tracking.
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "NetworkSession::current_receive_address",
        "NetworkSession::write_dex_rows",
        "Vault::seal_wallet_data"
    )]
    fn dex_quote(state, wallet_id: String, request: DexQuoteRequest) -> DexQuote {
        let wid = check_wallet_id(&wallet_id)?;
        let (session, _) = open_mainnet(&state).await?;
        let (catalog, dash_near_id) = load_catalog(&state).await?;
        let asset = catalog
            .assets
            .iter()
            .find(|a| a.id.eq_ignore_ascii_case(&request.asset_id))
            .cloned()
            .ok_or_else(|| fail("Selected swap asset is not available."))?;

        let wallet_receive = session.current_receive_address(wid).await?.address;
        let clients = state.dex.clients()?;
        let now = now_secs();
        let deadline_ts = now + QUOTE_DEADLINE_SECS;
        let deadline_iso = format_rfc3339_utc(deadline_ts);

        match request.direction {
            DexDirection::Buy => {
                if !asset.supports_buy {
                    return Err(fail("Buying Dash with this asset is not supported (Maya-only asset)."));
                }
                let near_origin = asset
                    .near_asset_id
                    .as_deref()
                    .ok_or_else(|| fail("This asset is not routable via NEAR Intents."))?;
                let near_dash = dash_near_id
                    .as_deref()
                    .ok_or_else(|| fail("DASH is temporarily unavailable on NEAR Intents."))?;
                let refund_addr = match request.address.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(addr) => {
                        validate_external_address(&asset.chain, addr).map_err(fail)?;
                        addr.to_owned()
                    }
                    None if request.dry => asset
                        .example_address
                        .clone()
                        .ok_or_else(|| fail("Enter a refund address to quote this asset."))?,
                    None => return Err(fail("A refund address is required to buy Dash.")),
                };
                let base_amount = human_to_base_units(&request.amount, asset.decimals)?;
                let body = NearQuoteBody {
                    dry: request.dry,
                    swap_type: "EXACT_INPUT",
                    slippage_tolerance: SLIPPAGE_BPS,
                    origin_asset: near_origin,
                    deposit_type: "ORIGIN_CHAIN",
                    destination_asset: near_dash,
                    amount: &base_amount,
                    refund_to: &refund_addr,
                    refund_type: "ORIGIN_CHAIN",
                    recipient: &wallet_receive,
                    recipient_type: "DESTINATION_CHAIN",
                    deadline: &deadline_iso,
                    deposit_mode: "SIMPLE",
                };
                let resp = clients.near_quote(&body).await?;
                let expected = resp
                    .quote
                    .amount_out_formatted
                    .clone()
                    .or_else(|| resp.quote.amount_out.as_deref().map(|v| base_units_to_human(v, 8)))
                    .unwrap_or_else(|| "0".into());
                let min_out = resp
                    .quote
                    .min_amount_out
                    .as_deref()
                    .map(|v| base_units_to_human(v, 8));
                let from_fmt = resp
                    .quote
                    .amount_in_formatted
                    .clone()
                    .unwrap_or_else(|| request.amount.trim().to_owned());

                let mut order_id = None;
                if !request.dry {
                    let deposit_address = resp
                        .quote
                        .deposit_address
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .ok_or_else(|| fail("NEAR Intents did not return a deposit address."))?;
                    let order = DexOrder {
                        id: deposit_address.clone(),
                        direction: DexDirection::Buy,
                        provider: DexProvider::Near,
                        asset_id: asset.id.clone(),
                        symbol: asset.symbol.clone(),
                        chain: asset.chain.clone(),
                        from_amount: from_fmt.clone(),
                        expected_to_amount: expected.clone(),
                        actual_to_amount: None,
                        to_address: wallet_receive.clone(),
                        refund_address: Some(refund_addr),
                        deposit_address: deposit_address.clone(),
                        deposit_memo: resp.quote.deposit_memo.clone().filter(|m| !m.is_empty()),
                        dash_txid: None,
                        outbound_tx_hash: None,
                        explorer_url: Some(format!(
                            "https://explorer.near-intents.org/transactions/{deposit_address}"
                        )),
                        refund_reason: None,
                        status: DexOrderStatus::AwaitingDeposit,
                        created_at: now,
                        expires_at: Some(deadline_ts),
                        updated_at: now,
                    };
                    DexStore::new(Arc::clone(&session), wid).save(&order).await?;
                    order_id = Some(order.id);
                }

                Ok(DexQuote {
                    direction: DexDirection::Buy,
                    provider: DexProvider::Near,
                    asset_id: asset.id,
                    from_amount: from_fmt,
                    expected_to_amount: expected,
                    min_to_amount: min_out,
                    estimated_seconds: resp.quote.time_estimate,
                    fee_summary: None,
                    requires_memo: resp
                        .quote
                        .deposit_memo
                        .as_deref()
                        .is_some_and(|m| !m.trim().is_empty()),
                    deposit_address: resp.quote.deposit_address,
                    deposit_memo: resp.quote.deposit_memo.filter(|m| !m.trim().is_empty()),
                    expires_at: Some(deadline_ts),
                    order_id,
                })
            }

            DexDirection::Sell => {
                let dest_addr = match request.address.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(addr) => {
                        validate_external_address(&asset.chain, addr).map_err(fail)?;
                        addr.to_owned()
                    }
                    None if request.dry => asset
                        .example_address
                        .clone()
                        .ok_or_else(|| fail("Enter a destination address to quote this asset."))?,
                    None => return Err(fail("Enter a destination address.")),
                };

                let duffs_str = human_to_base_units(&request.amount, 8)?;
                let duffs: u64 = duffs_str
                    .parse()
                    .map_err(|_| fail("Amount is too large."))?;

                // Try NEAR Intents when available; fall back or compare with Maya.
                let near_future = async {
                    let (Some(near_dash), Some(near_dest)) =
                        (dash_near_id.as_deref(), asset.near_asset_id.as_deref())
                    else {
                        return None;
                    };
                    let body = NearQuoteBody {
                        dry: request.dry,
                        swap_type: "EXACT_INPUT",
                        slippage_tolerance: SLIPPAGE_BPS,
                        origin_asset: near_dash,
                        deposit_type: "ORIGIN_CHAIN",
                        destination_asset: near_dest,
                        amount: &duffs_str,
                        refund_to: &wallet_receive,
                        refund_type: "ORIGIN_CHAIN",
                        recipient: &dest_addr,
                        recipient_type: "DESTINATION_CHAIN",
                        deadline: &deadline_iso,
                        deposit_mode: "SIMPLE",
                    };
                    Some(clients.near_quote(&body).await)
                };

                let maya_future = async {
                    let maya_id = asset.maya_asset_id.as_deref()?;
                    if asset.halted || duffs < MAYA_MIN_DEPOSIT_DUFFS {
                        return None;
                    }
                    Some(clients.maya_quote_swap(maya_id, duffs, &dest_addr).await)
                };

                let (near_opt, maya_opt) = tokio::join!(near_future, maya_future);

                let near_ok = near_opt.as_ref().and_then(|r| r.as_ref().ok());
                let maya_ok = maya_opt.as_ref().and_then(|r| {
                    r.as_ref().ok().filter(|q| {
                        q.error.is_none()
                            && q.expected_amount_out.is_some()
                            && q.expiry.is_some()
                            && q.memo.as_deref().is_some_and(|m| {
                                m.len() <= MAX_SWAP_MEMO_BYTES && maya_memo_limit(m).is_some()
                            })
                    })
                });

                // Prefer NEAR if it succeeded and either Maya didn't or NEAR pays >= Maya.
                let near_out_f = near_ok
                    .and_then(|q| q.quote.amount_out_formatted.as_deref())
                    .and_then(|s| s.parse::<f64>().ok())
                    .unwrap_or(0.0);
                let maya_out_human = maya_ok
                    .and_then(|q| q.expected_amount_out.as_deref())
                    .map(|raw| base_units_to_human(raw, 8));
                let maya_out_f = maya_out_human
                    .as_deref()
                    .and_then(|s| s.parse::<f64>().ok())
                    .unwrap_or(0.0);

                if let Some(near) = near_ok
                    && (maya_ok.is_none() || near_out_f >= maya_out_f)
                {
                    let expected = near
                        .quote
                        .amount_out_formatted
                        .clone()
                        .or_else(|| {
                            near.quote
                                .amount_out
                                .as_deref()
                                .map(|v| base_units_to_human(v, asset.decimals))
                        })
                        .unwrap_or_else(|| "0".into());
                    let min_out = near
                        .quote
                        .min_amount_out
                        .as_deref()
                        .map(|v| base_units_to_human(v, asset.decimals));
                    let quote = DexQuote {
                        direction: DexDirection::Sell,
                        provider: DexProvider::Near,
                        asset_id: asset.id,
                        from_amount: base_units_to_human(&duffs_str, 8),
                        expected_to_amount: expected,
                        min_to_amount: min_out,
                        estimated_seconds: near.quote.time_estimate,
                        fee_summary: None,
                        requires_memo: false,
                        deposit_address: near.quote.deposit_address.clone(),
                        deposit_memo: None,
                        expires_at: Some(deadline_ts),
                        order_id: None,
                    };
                    if !request.dry {
                        state.dex.issue_sell(&quote, duffs, now);
                    }
                    return Ok(quote);
                }

                if let Some(maya) = maya_ok {
                    let expected = maya_out_human.unwrap_or_else(|| "0".into());
                    let memo = maya.memo.clone().filter(|m| !m.trim().is_empty());
                    if let Some(m) = &memo
                        && m.len() > MAX_SWAP_MEMO_BYTES
                    {
                        return Err(fail("Maya swap memo exceeds the 80-byte OP_RETURN limit."));
                    }
                    let min_out = memo
                        .as_deref()
                        .and_then(maya_memo_limit)
                        .map(|lim| base_units_to_human(&lim.to_string(), 8));
                    let fee_summary = maya.fees.as_ref().and_then(|f| {
                        f.total
                            .as_deref()
                            .or(f.outbound.as_deref())
                            .map(|raw| format!("{} {}", base_units_to_human(raw, 8), asset.symbol))
                    });
                    let est = maya
                        .inbound_confirmation_seconds
                        .unwrap_or(60)
                        .saturating_add(maya.outbound_delay_seconds.unwrap_or(60));
                    let quote = DexQuote {
                        direction: DexDirection::Sell,
                        provider: DexProvider::Maya,
                        asset_id: asset.id,
                        from_amount: base_units_to_human(&duffs_str, 8),
                        expected_to_amount: expected,
                        min_to_amount: min_out,
                        estimated_seconds: Some(est),
                        fee_summary,
                        requires_memo: memo.is_some(),
                        deposit_address: maya.inbound_address.clone(),
                        deposit_memo: memo,
                        expires_at: maya.expiry,
                        order_id: None,
                    };
                    if !request.dry {
                        state.dex.issue_sell(&quote, duffs, now);
                    }
                    return Ok(quote);
                }

                // Surface the most informative provider error.
                if let Some(Err(e)) = near_opt {
                    return Err(e);
                }
                if let Some(Err(e)) = maya_opt {
                    return Err(e);
                }
                if let Some(Ok(q)) = maya_opt
                    && let Some(err) = q.error
                {
                    return Err(fail(err));
                }
                Err(fail("No swap route is currently available for this amount."))
            }
        }
    }

    /// Lists all persisted Dash DEX orders (Buy and Sell) for this wallet, newest first.
    #[facade("NetworkSession::vault", "Vault::status", "NetworkSession::dex_rows", "Vault::open_wallet_data")]
    fn dex_orders(state, wallet_id: String) -> Vec<DexOrder> {
        let wid = check_wallet_id(&wallet_id)?;
        let (session, _) = open_mainnet(&state).await?;
        DexStore::new(session, wid).list().await
    }

    /// Refreshes a persisted DEX order's live status from NEAR Intents or Maya Protocol.
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "NetworkSession::dex_rows",
        "NetworkSession::write_dex_rows",
        "Vault::open_wallet_data",
        "Vault::seal_wallet_data"
    )]
    fn dex_refresh_order(state, wallet_id: String, order_id: String) -> DexOrder {
        let wid = check_wallet_id(&wallet_id)?;
        let (session, _) = open_mainnet(&state).await?;
        let store = DexStore::new(session, wid);
        let orders = store.list().await?;
        let mut order = orders
            .into_iter()
            .find(|o| o.id == order_id)
            .ok_or_else(|| fail("Swap order not found for this wallet."))?;

        let clients = state.dex.clients()?;
        let now = now_secs();
        let before = serde_json::to_string(&order).unwrap_or_default();

        match order.provider {
            DexProvider::Near => {
                if let Some(env) = clients
                    .near_status(&order.deposit_address, order.deposit_memo.as_deref())
                    .await?
                {
                    let next_status = map_near_status(&env.status);
                    // Never regress out of a confirmed/in-progress state back to awaitingDeposit.
                    if !(next_status == DexOrderStatus::AwaitingDeposit
                        && order.status != DexOrderStatus::AwaitingDeposit)
                    {
                        order.status = next_status;
                    }
                    if let Some(details) = env.swap_details {
                        if let Some(out) = details.amount_out_formatted.filter(|s| !s.is_empty()) {
                            order.actual_to_amount = Some(out);
                        }
                        if let Some(reason) = details.refund_reason.filter(|s| !s.is_empty()) {
                            order.refund_reason = Some(reason);
                        }
                        if let Some(dest_tx) = details.destination_chain_tx_hashes.first() {
                            order.outbound_tx_hash = Some(dest_tx.hash.clone());
                            if let Some(url) = &dest_tx.explorer_url {
                                order.explorer_url = Some(url.clone());
                            }
                        }
                    }
                } else if order.status == DexOrderStatus::AwaitingDeposit
                    && order.expires_at.is_some_and(|exp| now > exp + 3_600)
                {
                    order.status = DexOrderStatus::Expired;
                }
            }
            DexProvider::Maya => {
                if let Some(txid) = &order.dash_txid {
                    let resp = clients.maya_tx_status(txid).await?;
                    match maya_outcome(&resp, &order.to_address) {
                        MayaOutcome::NotSeen => {}
                        MayaOutcome::InProgress => order.status = DexOrderStatus::Swapping,
                        MayaOutcome::Delivered(hash) => {
                            order.status = DexOrderStatus::Completed;
                            order.outbound_tx_hash = Some(hash);
                        }
                        MayaOutcome::Refunded(hash) => {
                            order.status = DexOrderStatus::Refunded;
                            if hash.is_some() {
                                order.outbound_tx_hash = hash;
                            }
                        }
                    }
                }
            }
        }

        order.updated_at = now;
        let after = serde_json::to_string(&order).unwrap_or_default();
        if after != before {
            store.save(&order).await?;
        }
        Ok(order)
    }

    /// Creates a `TxDraft` preconfigured for a Sell swap deposit (plain P2PKH for NEAR
    /// Intents, or Maya-ordered vault + zero-value OP_RETURN memo + change→VIN0 for Maya).
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "NetworkSession::invoice_payment",
        "NetworkSession::new_tx_draft",
        "TxDraft::set_recipients",
        "TxDraft::set_swap_memo",
        "TxDraft::keep_out_of_address_book"
    )]
    fn dex_prepare_sell_draft(
        state,
        wallet_id: String,
        deposit_address: String,
        amount_duffs: u64,
        memo: Option<String>,
        expires_at: u64,
    ) -> u64 {
        let wid = check_wallet_id(&wallet_id)?;
        let memo = check_sell_draft(memo, expires_at, now_secs())?;
        let quote = SellQuote::new(&deposit_address, amount_duffs, memo.as_deref(), expires_at);
        let key = state.dex.reviewed_sell(&quote)?;
        let (session, epoch) = open_mainnet(&state).await?;
        refuse_paid(&session, key, None).await?;
        let draft = session.new_tx_draft(wid)?;
        draft.set_recipients(vec![deposit_recipient(&quote)])?;
        draft.keep_out_of_address_book();
        if let Some(m) = quote.memo {
            draft.set_swap_memo(Some(m.into_bytes()))?;
        }
        state.sends.insert_send_draft(epoch, draft, Some(key))
    }

    /// Broadcasts a Sell deposit draft, at most one transaction per reviewed
    /// quote: the engine records the quote's payment before the hand-off and
    /// refuses a second transaction for it.
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "PreparedTx::summary",
        "NetworkSession::invoice_payment",
        "TxDraft::broadcast_invoice"
    )]
    fn dex_sell_broadcast(state, draft: u64, prepared: u64) -> BroadcastOutcome {
        let not_swap = || fail("This draft is not a swap deposit.");
        let key = state.sends.invoice_key(draft)?.ok_or_else(not_swap)?;
        let quote = state.dex.sell_quote(&key).ok_or_else(not_swap)?;
        let (session, _) = open_mainnet(&state).await?;
        let d = state.sends.for_payment(draft, Some(key))?;
        let tx = send::prepared_of(&state, draft, prepared)?;
        quote.check_outputs(&tx.summary().outputs)?;
        refuse_paid(&session, key, Some(&tx.summary().txid)).await?;
        Ok(send::broadcast(&state, d, tx, prepared, Some(key)).await?.into())
    }

    /// Persists a broadcast Sell order and (for NEAR Intents) submits the tx hash to
    /// speed up deposit detection. Refused unless the order names the quote the sent
    /// transaction paid.
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "NetworkSession::invoice_payment",
        "NetworkSession::write_dex_rows",
        "Vault::seal_wallet_data"
    )]
    fn dex_record_sell_order(state, wallet_id: String, input: DexRecordSellInput) -> DexOrder {
        let wid = check_wallet_id(&wallet_id)?;
        let (session, _) = open_mainnet(&state).await?;
        check_recorded_sell(&session, &input).await?;
        let now = now_secs();
        let explorer_url = match input.provider {
            DexProvider::Near => Some(format!(
                "https://explorer.near-intents.org/transactions/{}",
                input.deposit_address
            )),
            DexProvider::Maya => Some(format!(
                "https://www.mayascan.org/tx/{}",
                input.dash_txid.to_ascii_uppercase()
            )),
        };
        let order = DexOrder {
            id: input.dash_txid.clone(),
            direction: DexDirection::Sell,
            provider: input.provider,
            asset_id: input.asset_id,
            symbol: input.symbol,
            chain: input.chain,
            from_amount: input.from_amount,
            expected_to_amount: input.expected_to_amount,
            actual_to_amount: None,
            to_address: input.to_address,
            refund_address: None,
            deposit_address: input.deposit_address.clone(),
            deposit_memo: input.deposit_memo,
            dash_txid: Some(input.dash_txid.clone()),
            outbound_tx_hash: None,
            explorer_url,
            refund_reason: None,
            status: DexOrderStatus::Pending,
            created_at: now,
            expires_at: input.expires_at,
            updated_at: now,
        };
        DexStore::new(session, wid).save(&order).await?;

        // Best-effort deposit hash submission for NEAR Intents (cuts detection latency).
        if input.provider == DexProvider::Near
            && let Ok(clients) = state.dex.clients()
        {
            let _ = clients
                .near_submit_deposit(&input.dash_txid, &input.deposit_address)
                .await;
        }
        Ok(order)
    }

    /// Opens an allowlisted swap explorer URL (NEAR Intents Explorer or MayaScan) in the browser.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn dex_open_explorer(state, url: String) -> () {
        let _ = open_mainnet(&state).await?;
        let parsed = allowed_explorer_url(&url)?;
        let open_failed = || fail("Could not open the swap explorer link.");
        let target = parsed.to_string();
        tauri::async_runtime::spawn_blocking(move || open::that_detached(&target))
            .await
            .map_err(|_| open_failed())?
            .map_err(|_| open_failed())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITED: &str = "=:b:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4:2717540/1/0";
    const DEPOSIT: &str = "yQWsoTNJq59DqBg4Z2Qup3k3qchPaWz29n";
    const PAID_TXID: &str = "abababababababababababababababababababababababababababababababab";

    fn sell_quote(memo: Option<&str>, expires_at: u64) -> DexQuote {
        DexQuote {
            direction: DexDirection::Sell,
            provider: if memo.is_some() { DexProvider::Maya } else { DexProvider::Near },
            asset_id: "BTC.BTC".into(),
            from_amount: "1.5".into(),
            expected_to_amount: "0.0005".into(),
            min_to_amount: Some("0.0004".into()),
            estimated_seconds: Some(60),
            fee_summary: None,
            requires_memo: memo.is_some(),
            deposit_address: Some(DEPOSIT.into()),
            deposit_memo: memo.map(str::to_owned),
            expires_at: Some(expires_at),
            order_id: None,
        }
    }

    fn output(address: Option<&str>, amount: u64, is_change: bool, is_mine: bool) -> PreparedOutput {
        PreparedOutput {
            address: address.map(str::to_owned),
            amount,
            is_change,
            is_mine,
            label: None,
        }
    }

    #[test]
    fn the_sell_key_names_every_reviewed_field() {
        let base = SellQuote::new(DEPOSIT, 150_000_000, Some(LIMITED), 2_000);
        assert_eq!(base.key(), SellQuote::new(&format!(" {DEPOSIT} "), 150_000_000, Some(&format!(" {LIMITED} ")), 2_000).key());
        let other_limit = LIMITED.replace("2717540", "2717539");
        for changed in [
            SellQuote::new("yWdXnYxGbouNoo8yMvcbZmZ3Gdp6BpySxL", 150_000_000, Some(LIMITED), 2_000),
            SellQuote::new(DEPOSIT, 150_000_001, Some(LIMITED), 2_000),
            SellQuote::new(DEPOSIT, 150_000_000, Some(&other_limit), 2_000),
            SellQuote::new(DEPOSIT, 150_000_000, None, 2_000),
            SellQuote::new(DEPOSIT, 150_000_000, Some(LIMITED), 2_001),
        ] {
            assert_ne!(changed.key(), base.key(), "{changed:?}");
        }
    }

    #[test]
    fn a_sell_draft_must_name_the_quote_that_was_issued() {
        let dex = Dex::default();
        let reviewed = SellQuote::new(DEPOSIT, 150_000_000, Some(LIMITED), 2_000);
        assert!(dex.reviewed_sell(&reviewed).is_err(), "an unknown quote is refused");
        dex.issue_sell(&sell_quote(Some(LIMITED), 2_000), 150_000_000, 1_000);
        assert_eq!(dex.reviewed_sell(&reviewed).unwrap(), reviewed.key());
        // A newer quote's memo (another price limit) with the reviewed deposit.
        let refetched = LIMITED.replace("2717540", "2600000");
        for mismatch in [
            SellQuote::new(DEPOSIT, 150_000_000, Some(&refetched), 2_000),
            SellQuote::new(DEPOSIT, 150_000_000, None, 2_000),
            SellQuote::new(DEPOSIT, 140_000_000, Some(LIMITED), 2_000),
            SellQuote::new(DEPOSIT, 150_000_000, Some(LIMITED), 2_600),
            SellQuote::new("yWdXnYxGbouNoo8yMvcbZmZ3Gdp6BpySxL", 150_000_000, Some(LIMITED), 2_000),
        ] {
            let err = dex.reviewed_sell(&mismatch).unwrap_err();
            assert!(err.message.contains("Review the swap again"), "{mismatch:?}: {}", err.message);
        }
    }

    #[test]
    fn issued_sell_quotes_are_forgotten_a_day_after_they_expire() {
        let dex = Dex::default();
        dex.issue_sell(&sell_quote(None, 2_000), 150_000_000, 1_000);
        let first = SellQuote::new(DEPOSIT, 150_000_000, None, 2_000);
        assert!(dex.sell_quote(&first.key()).is_some());
        dex.issue_sell(&sell_quote(None, 200_000), 150_000_000, 2_000 + SELL_QUOTE_GRACE_SECS);
        assert!(dex.sell_quote(&first.key()).is_none());
        let mut no_deposit = sell_quote(None, 3_000);
        no_deposit.deposit_address = None;
        dex.issue_sell(&no_deposit, 150_000_000, 1_000);
        assert_eq!(dex.quotes().len(), 1);
    }

    #[test]
    fn a_sell_deposit_pays_exactly_the_reviewed_quote() {
        let near = SellQuote::new(DEPOSIT, 150_000_000, None, 2_000);
        let maya = SellQuote::new(DEPOSIT, 150_000_000, Some(LIMITED), 2_000);
        let pay = output(Some(DEPOSIT), 150_000_000, false, false);
        let change = output(Some("yMine"), 5_000, true, true);
        let memo = output(None, 0, false, false);
        near.check_outputs(&[pay.clone(), change.clone()]).unwrap();
        maya.check_outputs(&[pay.clone(), memo.clone(), change.clone()]).unwrap();
        for (quote, outputs) in [
            (&near, vec![pay.clone(), memo.clone()]),
            (&maya, vec![pay.clone(), change.clone()]),
            (&near, vec![output(Some(DEPOSIT), 149_999_999, false, false), change.clone()]),
            (&near, vec![pay.clone(), pay.clone()]),
            (&near, vec![pay.clone(), output(Some("yOther"), 1_000, false, false)]),
            (&near, vec![pay.clone(), output(Some("yMine"), 1_000, false, true)]),
        ] {
            assert!(quote.check_outputs(&outputs).is_err(), "{outputs:?}");
        }
    }

    /// A wallet with its session (regtest), a Sell quote issued for it, and
    /// a deposit draft bound to that quote.
    fn sell_draft(demo: &crate::ipc_tests::Demo) -> (Arc<NetworkSession>, SellQuote, u64) {
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let created = demo.ok("create_wallet", serde_json::json!({ "wordCount": 12 }));
        let wallet: WalletId = created["walletId"].as_str().unwrap().parse().unwrap();
        let state = demo.state();
        let expires_at = now_secs() + 600;
        state.dex.issue_sell(&sell_quote(Some(LIMITED), expires_at), 150_000_000, now_secs());
        let quote = SellQuote::new(DEPOSIT, 150_000_000, Some(LIMITED), expires_at);
        let (session, epoch) = tauri::async_runtime::block_on(state.session_and_epoch()).unwrap();
        let draft = state
            .sends
            .insert_send_draft(epoch, session.new_tx_draft(wallet).unwrap(), Some(quote.key()))
            .unwrap();
        (session, quote, draft)
    }

    #[test]
    fn a_sell_quote_is_paid_at_most_once() {
        let demo = crate::ipc_tests::Demo::new();
        let (session, quote, draft) = sell_draft(&demo);
        let state = demo.state();
        let prepare = || tauri::async_runtime::block_on(super::super::gift_cards::check_before_prepare(&state, draft));
        assert!(prepare().unwrap().is_none(), "a swap draft skips the gift card invoice check");
        dw_engine::test_support::bind_invoice_payment(&session, quote.key(), PAID_TXID);
        let again = prepare().unwrap_err();
        assert!(again.message.contains("already sent"), "{}", again.message);
        let paid = |txid| tauri::async_runtime::block_on(refuse_paid(&session, quote.key(), txid));
        let other = "cd".repeat(32);
        assert!(paid(None).is_err());
        assert!(paid(Some(other.as_str())).is_err(), "a second transaction is refused");
        assert!(paid(Some(PAID_TXID)).is_ok(), "the sent transaction may be retried");
    }

    #[test]
    fn an_order_record_must_name_the_quote_that_was_paid() {
        let demo = crate::ipc_tests::Demo::new();
        let (session, quote, _) = sell_draft(&demo);
        dw_engine::test_support::bind_invoice_payment(&session, quote.key(), PAID_TXID);
        let input = |memo: &str, txid: &str| DexRecordSellInput {
            provider: DexProvider::Maya,
            asset_id: "BTC.BTC".into(),
            symbol: "BTC".into(),
            chain: "BTC".into(),
            from_amount: "1.5".into(),
            expected_to_amount: "0.0005".into(),
            to_address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4".into(),
            deposit_address: DEPOSIT.into(),
            deposit_memo: Some(memo.into()),
            dash_txid: txid.into(),
            expires_at: Some(quote.expires_at),
        };
        let check = |i: DexRecordSellInput| tauri::async_runtime::block_on(check_recorded_sell(&session, &i));
        check(input(LIMITED, PAID_TXID)).unwrap();
        let refetched = LIMITED.replace("2717540", "2600000");
        assert!(check(input(&refetched, PAID_TXID)).is_err(), "a re-fetched quote is not the one sent");
        assert!(check(input(LIMITED, &"cd".repeat(32))).is_err());
    }

    #[test]
    fn sell_draft_refuses_an_expired_quote() {
        assert!(check_sell_draft(None, 1_000, 1_000).is_err());
        assert!(check_sell_draft(Some(LIMITED.into()), 999, 1_000).is_err());
        assert_eq!(check_sell_draft(None, 1_001, 1_000).unwrap(), None);
    }

    #[test]
    fn sell_draft_refuses_a_memo_without_a_price_limit() {
        for memo in [
            "=:b:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
            "=:b:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4:",
            "=:b:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4:0/1/0",
        ] {
            assert!(check_sell_draft(Some(memo.into()), 2_000, 1_000).is_err(), "{memo}");
        }
        assert_eq!(
            check_sell_draft(Some(format!(" {LIMITED} ")), 2_000, 1_000).unwrap(),
            Some(LIMITED.to_owned())
        );
        assert_eq!(check_sell_draft(Some("  ".into()), 2_000, 1_000).unwrap(), None);
    }
}
