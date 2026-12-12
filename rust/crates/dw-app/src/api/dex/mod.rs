//! Dash DEX: non-custodial cross-chain swaps powered directly by NEAR Intents
//! 1Click (Buy + Sell, memo-free) and Maya Protocol (Sell + Maya-only assets),
//! requiring zero private API keys.

mod address;
mod known;
mod providers;
mod store;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use dashcore::hashes::sha256;
use dw_engine::{
    ChangePolicy, CoinSource, DashNetwork, EngineError, FeeMode, HistoryFilter, HistoryQuery, HistorySort, NetworkSession, PreparedOutput,
    PreparedSummary, Recipient, SendFailure, TxCategory, TxRecord, TxStatusKind, TxType, WalletId,
};
use dw_vault::LockState;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use self::address::{
    canonical_chain, chain_display_name, example_address, validate_external_address,
};
use self::providers::{
    DexClients, MayaOutcome, NearQuoteBody, NearStatusEnvelope, base_units_to_human,
    format_rfc3339_utc, human_to_base_units, maya_memo_limit, maya_outcome, maya_pool_usd_price,
};
use self::store::DexStore;
use super::send::{self, BroadcastOutcome};
use crate::error::{AppError, ErrorData};
use crate::ipc::commands;
use crate::state::{AppState, parse_wallet_id};

pub(crate) const EXCLUDED: &[(&str, &str)] = &[];

const CATALOG_TTL: Duration = Duration::from_secs(60);
const SLIPPAGE_BPS: u32 = 200; // 2%
const QUOTE_DEADLINE_SECS: u64 = 3_600; // 1 hour deposit window
const MAYA_MIN_DEPOSIT_DUFFS: u64 = 10_000;
const MAX_SWAP_MEMO_BYTES: usize = 80;
const WALLET_MATCH_SKEW_SECS: u64 = 300;
const WALLET_MATCH_HISTORY_LIMIT: u32 = 200;
/// How long an issued Sell quote stays known after it expires, so a draft
/// made from it can still be broadcast or recorded once.
const SELL_QUOTE_GRACE_SECS: u64 = 86_400;
/// The fee a Sell deposit may pay beyond twice the minimum relay fee for
/// its size: change below Dash Core's dust threshold for a P2PKH output
/// (546 duffs) goes to the fee.
const SELL_FEE_DUST_ALLOWANCE: u64 = 546;
/// The fee rate the pre-signing reset sets: `FeeMode::Recommended` pays the
/// minimum relay fee on SPV.
const SELL_FEE_PER_KB: u64 = 1_000;
const SELL_FEE_MODE: FeeMode = FeeMode::Recommended { target_blocks: 6 };

pub(crate) struct Dex {
    clients: OnceLock<Result<DexClients, AppError>>,
    cache: Mutex<Option<CachedCatalog>>,
    /// Live Sell quotes this app issued, by [`SellQuote::key`]: the only
    /// deposits a Sell draft may pay, and the terms its order is saved with.
    sell_quotes: Mutex<HashMap<[u8; 32], (SellQuote, SellTerms)>>,
}

/// What an issued Sell quote swaps, for its order record: the provider, the
/// asset, the destination and the amounts the backend quoted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SellTerms {
    provider: DexProvider,
    asset_id: String,
    symbol: String,
    chain: String,
    to_address: String,
    from_amount: String,
    expected_to_amount: String,
}

impl SellTerms {
    fn of(quote: &DexQuote, asset: &DexAsset, to_address: &str) -> Self {
        Self {
            provider: quote.provider,
            asset_id: quote.asset_id.clone(),
            symbol: asset.symbol.clone(),
            chain: asset.chain.clone(),
            to_address: to_address.to_owned(),
            from_amount: quote.from_amount.clone(),
            expected_to_amount: quote.expected_to_amount.clone(),
        }
    }

    /// Refuses an order record that names other terms than the quote's.
    fn check_record(&self, input: &DexRecordSellInput) -> Result<(), AppError> {
        let same = self.provider == input.provider
            && self.asset_id == input.asset_id
            && self.symbol == input.symbol
            && self.chain == input.chain
            && self.to_address == input.to_address.trim()
            && self.from_amount == input.from_amount
            && self.expected_to_amount == input.expected_to_amount;
        if same {
            Ok(())
        } else {
            Err(fail("The swap order does not match the quote that was sent."))
        }
    }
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
    /// otherwise change to the wallet itself.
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
        let own_change = |o: &PreparedOutput| o.is_change && o.is_mine;
        let others = outputs.iter().any(|o| !deposit(o) && !memo(o) && !own_change(o));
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

    fn quotes(&self) -> std::sync::MutexGuard<'_, HashMap<[u8; 32], (SellQuote, SellTerms)>> {
        self.sell_quotes.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Remembers a live Sell quote handed to the renderer, with its terms.
    fn issue_sell(&self, quote: &DexQuote, amount_duffs: u64, terms: SellTerms, now: u64) {
        let (Some(address), Some(expires_at)) = (quote.deposit_address.as_deref(), quote.expires_at) else {
            return;
        };
        let issued = SellQuote::new(address, amount_duffs, quote.deposit_memo.as_deref(), expires_at);
        let mut quotes = self.quotes();
        quotes.retain(|_, (q, _)| q.expires_at.saturating_add(SELL_QUOTE_GRACE_SECS) > now);
        quotes.insert(issued.key(), (issued, terms));
    }

    /// The key of `quote`, refused unless this app issued exactly that quote.
    fn reviewed_sell(&self, quote: &SellQuote) -> Result<[u8; 32], AppError> {
        let key = quote.key();
        match self.quotes().get(&key) {
            Some((issued, _)) if issued == quote => Ok(key),
            _ => Err(fail("This swap quote changed. Review the swap again.")),
        }
    }

    pub(crate) fn sell_quote(&self, key: &[u8; 32]) -> Option<SellQuote> {
        self.quotes().get(key).map(|(q, _)| q.clone())
    }

    fn sell_terms(&self, key: &[u8; 32]) -> Option<SellTerms> {
        self.quotes().get(key).map(|(_, t)| t.clone())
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

fn amount_after<'a>(message: &'a str, phrase: &str) -> Option<&'a str> {
    let at = message.to_ascii_lowercase().find(phrase)?;
    let rest = &message[at + phrase.len()..];
    Some(&rest[..rest.bytes().take_while(u8::is_ascii_digit).count()])
}

fn sell_quote_error(err: AppError) -> AppError {
    let bound = |phrase| {
        amount_after(&err.message, phrase)?
            .parse::<u64>()
            .ok()
            .filter(|amount| *amount > 0)
    };
    let limit = bound("try at least ")
        .map(|duffs| ErrorData::DexSellLimit { duffs, minimum: true })
        .or_else(|| bound("try at most ")
            .map(|duffs| ErrorData::DexSellLimit { duffs, minimum: false }));
    let mut err = explain_near_quote_error(err, 8, "DASH");
    if let Some(limit) = limit {
        err.data = Some(limit);
    }
    err
}

fn explain_near_quote_error(mut err: AppError, decimals: u8, symbol: &str) -> AppError {
    let lower = err.message.to_ascii_lowercase();
    let minimum = amount_after(&err.message, "try at least ");
    if let Some(digits) = minimum.filter(|d| d.bytes().any(|b| b != b'0')) {
        err.message = format!(
            "The minimum for this swap is {} {symbol}.",
            base_units_to_human(digits, decimals)
        );
    } else if lower.trim().trim_end_matches('.') == "failed to get quote" {
        err.message = "NEAR Intents could not quote this amount. Try a larger amount.".into();
    }
    err
}

fn explain_address_refusal(err: AppError, direction: DexDirection, chain: &str) -> AppError {
    let message = err.message.to_ascii_lowercase();
    let (refused, role) = match direction {
        DexDirection::Buy => (message.contains("refundto is not valid"), "refund"),
        DexDirection::Sell => (
            message.contains("recipient is not valid")
                || message.contains("bad destination address"),
            "destination",
        ),
    };
    if !refused {
        return err;
    }
    fail(format!(
        "That {role} address isn't a valid {} address. Check it and try again.",
        chain_display_name(chain)
    ))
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
    pub amount: String,
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub exact_output: bool,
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

enum SellAmount {
    Dash(u64),
    Receive(String),
}

impl SellAmount {
    fn parse(amount: &str, exact_output: bool, decimals: u8) -> Result<Self, AppError> {
        if exact_output {
            if amount.trim().split_once('.').is_some_and(|(_, fraction)| fraction.len() > usize::from(decimals)) {
                return Err(fail("Too many decimal places for the receive asset."));
            }
            Ok(Self::Receive(human_to_base_units(amount, decimals)?))
        } else {
            human_to_base_units(amount, 8)?
                .parse().map(Self::Dash).map_err(|_| fail("Amount is too large."))
        }
    }

    fn deposit(&self, quote: &providers::NearQuoteDetail) -> Result<u64, AppError> {
        match self {
            Self::Dash(duffs) => Ok(*duffs),
            Self::Receive(target) => {
                if quote.amount_out.as_ref() != Some(target) || quote.min_amount_out.as_ref() != Some(target) {
                    return Err(fail("The quote does not guarantee the requested receive amount."));
                }
                quote.amount_in.as_deref()
                    .and_then(|raw| raw.parse::<u64>().ok())
                    .filter(|duffs| *duffs > 0)
                    .ok_or_else(|| fail("The quote has no valid DASH deposit amount."))
            }
        }
    }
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

struct NearFold {
    assets: BTreeMap<String, DexAsset>,
    dash_near_id: Option<String>,
    dash_price_usd: f64,
}

/// Catalog id for one token-list row. A symbol containing `.` or `-` is not
/// written into `{chain}.{symbol}[-{contract}]`: that is how a canonical id is
/// spelled, and the symbol must not be able to take one. A row that is not the
/// known asset also never keeps an id that known asset owns.
fn catalog_asset_id(chain: &str, symbol: &str, contract: Option<&str>, near_asset_id: &str) -> String {
    let contract = contract.map(str::trim).filter(|c| !c.is_empty());
    let safe_symbol = if known::symbol_has_id_separator(symbol) {
        symbol.replace(['-', '.'], "_")
    } else {
        symbol.to_owned()
    };
    let id = match contract {
        Some(c) => format!("{chain}.{safe_symbol}-{c}"),
        None => format!("{chain}.{safe_symbol}"),
    };
    if known::is_canonical_row(chain, symbol, contract) || !known::id_spells_canonical(&id) {
        id
    } else {
        let tag = near_asset_id.replace(['-', '.', ':', '/', '~'], "_");
        format!("{id}~{tag}")
    }
}

/// Whether `incoming` may replace `existing` under one catalog id.
/// An unverified row never replaces a verified one. Otherwise an existing
/// `nep141:` representation is kept.
fn should_replace(existing: &DexAsset, incoming_canonical: bool) -> bool {
    let existing_canonical = known::asset_is_canonical(existing);
    if existing_canonical != incoming_canonical {
        return incoming_canonical;
    }
    !existing
        .near_asset_id
        .as_deref()
        .is_some_and(|id| id.starts_with("nep141:"))
}

fn fold_near_tokens(tokens: &[providers::NearToken]) -> NearFold {
    let mut assets: BTreeMap<String, DexAsset> = BTreeMap::new();
    let mut dash_near_id: Option<String> = None;
    let mut dash_price_usd = 0.0;

    for tok in tokens {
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
        let contract = tok.contract_address.as_deref();
        let canonical = known::is_canonical_row(&chain, &symbol, contract);
        let id = catalog_asset_id(&chain, &symbol, contract, &tok.asset_id);
        let key = id.to_ascii_uppercase();
        if let Some(existing) = assets.get(&key)
            && !should_replace(existing, canonical)
        {
            continue;
        }
        let chain_name = chain_display_name(&chain).to_owned();
        let name = if symbol == chain || (chain == "BTC" && symbol == "BTC") {
            chain_name.clone()
        } else {
            format!("{symbol} ({chain_name})")
        };
        assets.insert(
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

    NearFold {
        assets,
        dash_near_id,
        dash_price_usd,
    }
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

    let folded = fold_near_tokens(&near_tokens);
    let dash_near_id = folded.dash_near_id;
    let mut dash_price_usd = folded.dash_price_usd;
    let mut by_key = folded.assets;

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

fn is_active_status(status: DexOrderStatus) -> bool {
    matches!(
        status,
        DexOrderStatus::AwaitingDeposit | DexOrderStatus::Pending | DexOrderStatus::Swapping
    )
}

fn is_active_buy(order: &DexOrder) -> bool {
    order.direction == DexDirection::Buy && is_active_status(order.status)
}

fn is_settled_receive(record: &TxRecord) -> bool {
    record.amount > 0
        && matches!(
            record.tx_type,
            TxType::RecvWithAddress | TxType::RecvFromOther
        )
        && record.status.dropped.is_none()
        && !matches!(
            record.status.kind,
            TxStatusKind::Conflicted
                | TxStatusKind::Abandoned
                | TxStatusKind::NotAccepted
                | TxStatusKind::Immature
        )
        && (record.status.instant_locked || record.status.confirmations > 0)
}

fn parse_positive_duffs(raw: &str) -> Option<u64> {
    human_to_base_units(raw, 8)
        .ok()?
        .parse::<u64>()
        .ok()
        .filter(|&v| v > 0)
}

fn is_positive_decimal(raw: &str) -> bool {
    let s = raw.trim();
    !s.is_empty()
        && s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && s.bytes().filter(|&b| b == b'.').count() <= 1
        && s.bytes().any(|b| matches!(b, b'1'..=b'9'))
}

fn expected_duffs(order: &DexOrder) -> Option<u64> {
    order
        .actual_to_amount
        .as_deref()
        .and_then(parse_positive_duffs)
        .or_else(|| parse_positive_duffs(&order.expected_to_amount))
}

fn amount_matches_expected(got: u64, expected: u64) -> bool {
    let min = (expected.saturating_mul(90) / 100).max(1);
    let max = (expected.saturating_mul(110) / 100).max(1);
    got >= min && got <= max
}

const COMPLETED_BACKFILL_WINDOW_SECS: u64 = 7_200;
const COMPLETED_BACKFILL_MAX_AGE_SECS: u64 = 86_400;
const WALLET_MATCH_HEURISTIC_MAX_SECS: u64 = 86_400;

fn needs_buy_reconcile(order: &DexOrder, now: u64) -> bool {
    if is_active_buy(order) {
        return true;
    }
    if order.direction != DexDirection::Buy
        || order.status != DexOrderStatus::Completed
        || order.dash_txid.is_some()
    {
        return false;
    }
    order
        .outbound_tx_hash
        .as_deref()
        .is_some_and(|h| !normalize_txid(h).is_empty())
        || now <= order.created_at.saturating_add(COMPLETED_BACKFILL_MAX_AGE_SECS)
}

fn normalize_txid(raw: &str) -> String {
    raw.trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
        .unwrap_or(raw.trim())
        .to_ascii_lowercase()
}

fn amount_matches_tight(got: u64, expected: u64) -> bool {
    let min = (expected.saturating_mul(99) / 100).max(1);
    let max = (expected.saturating_mul(101) / 100).max(1);
    got >= min && got <= max
}

fn buy_match_priority(order: &DexOrder) -> (u8, std::cmp::Reverse<u64>) {
    let stage = match order.status {
        DexOrderStatus::Swapping => 0,
        DexOrderStatus::Pending => 1,
        DexOrderStatus::AwaitingDeposit => 2,
        _ => 3,
    };
    (stage, std::cmp::Reverse(order.created_at))
}

fn apply_wallet_receipt(order: &mut DexOrder, record: &TxRecord, now: u64) {
    order.status = DexOrderStatus::Completed;
    order.dash_txid = Some(record.txid.clone());
    order.actual_to_amount = Some(base_units_to_human(&record.amount.to_string(), 8));
    order.updated_at = now;
}

fn reconcile_buy_orders(orders: &mut [DexOrder], received: &[TxRecord], now: u64) -> Vec<usize> {
    let mut changed = Vec::new();

    // First backfill dash_txid on already-Completed Buy orders that only recorded outbound_tx_hash.
    for (i, o) in orders.iter_mut().enumerate() {
        if o.direction == DexDirection::Buy
            && o.status == DexOrderStatus::Completed
            && o.dash_txid.is_none()
            && let Some(norm) = o
                .outbound_tx_hash
                .as_deref()
                .map(normalize_txid)
                .filter(|s| !s.is_empty())
        {
            o.dash_txid = Some(norm);
            changed.push(i);
        }
    }

    let settled: Vec<&TxRecord> = received.iter().filter(|r| is_settled_receive(r)).collect();
    if settled.is_empty() {
        return changed;
    }

    let mut claimed: HashSet<String> = HashSet::new();
    for o in orders.iter() {
        if o.direction == DexDirection::Buy && !is_active_status(o.status) {
            if let Some(txid) = &o.dash_txid {
                claimed.insert(normalize_txid(txid));
            }
            if let Some(hash) = &o.outbound_tx_hash {
                claimed.insert(normalize_txid(hash));
            }
        }
    }

    let mut active_indices: Vec<usize> = orders
        .iter()
        .enumerate()
        .filter_map(|(i, o)| is_active_buy(o).then_some(i))
        .collect();
    active_indices.sort_by_key(|&i| (buy_match_priority(&orders[i]), i));

    // Pass 1: exact txid match when NEAR already reported a destination tx hash.
    for &i in &active_indices {
        let known_hash = orders[i]
            .outbound_tx_hash
            .as_deref()
            .or(orders[i].dash_txid.as_deref());
        let Some(hash) = known_hash else {
            continue;
        };
        let norm_hash = normalize_txid(hash);
        let to_addr = orders[i].to_address.as_str();
        let matched = settled
            .iter()
            .copied()
            .find(|r| {
                r.txid.eq_ignore_ascii_case(&norm_hash)
                    && r.address.as_deref() == Some(to_addr)
                    && !claimed.contains(&r.txid.to_ascii_lowercase())
            })
            .or_else(|| {
                let mut same_tx = settled
                    .iter()
                    .copied()
                    .filter(|r| r.txid.eq_ignore_ascii_case(&norm_hash));
                let first = same_tx.next()?;
                if same_tx.next().is_some() {
                    return None;
                }
                (first.address.is_none() && !claimed.contains(&first.txid.to_ascii_lowercase()))
                    .then_some(first)
            });
        if let Some(rec) = matched {
            claimed.insert(rec.txid.to_ascii_lowercase());
            apply_wallet_receipt(&mut orders[i], rec, now);
            changed.push(i);
        }
    }

    // Pass 2: address + recency + expected-amount match for in-flight Buy orders
    // whose deposit NEAR already acknowledged (never AwaitingDeposit, so an unrelated
    // receipt cannot hide deposit instructions on an unfunded order).
    for &i in &active_indices {
        if !is_active_buy(&orders[i]) || orders[i].status == DexOrderStatus::AwaitingDeposit {
            continue;
        }
        let Some(exp) = expected_duffs(&orders[i]) else {
            continue;
        };
        let to_addr = orders[i].to_address.as_str();
        let created_at = orders[i].created_at;
        let match_deadline = created_at.saturating_add(WALLET_MATCH_HEURISTIC_MAX_SECS);
        let matched = settled
            .iter()
            .copied()
            .filter(|r| {
                !claimed.contains(&r.txid.to_ascii_lowercase())
                    && r.address.as_deref() == Some(to_addr)
                    && r.timestamp.is_some_and(|ts| {
                        ts.saturating_add(WALLET_MATCH_SKEW_SECS) >= created_at
                            && ts <= match_deadline
                    })
                    && amount_matches_expected(r.amount as u64, exp)
            })
            .min_by_key(|r| {
                (
                    (r.amount as u64).abs_diff(exp),
                    r.timestamp.unwrap_or(u64::MAX),
                )
            });
        if let Some(rec) = matched {
            claimed.insert(rec.txid.to_ascii_lowercase());
            apply_wallet_receipt(&mut orders[i], rec, now);
            changed.push(i);
        }
    }

    // Pass 3: tightly backfill dash_txid on recent Completed Buy orders missing a txid,
    // oldest-first and only when there is a unique matching receive within the creation window.
    let mut backfill_indices: Vec<usize> = orders
        .iter()
        .enumerate()
        .filter_map(|(i, o)| {
            (o.direction == DexDirection::Buy
                && o.status == DexOrderStatus::Completed
                && o.dash_txid.is_none())
            .then_some(i)
        })
        .collect();
    backfill_indices.sort_by_key(|&i| (orders[i].created_at, i));
    for i in backfill_indices {
        let Some(exp) = expected_duffs(&orders[i]) else {
            continue;
        };
        let to_addr = orders[i].to_address.as_str();
        let start = orders[i].created_at;
        let end = start.saturating_add(COMPLETED_BACKFILL_WINDOW_SECS);
        let mut candidates = settled.iter().copied().filter(|r| {
            !claimed.contains(&r.txid.to_ascii_lowercase())
                && r.address.as_deref() == Some(to_addr)
                && r.timestamp.is_some_and(|ts| {
                    ts.saturating_add(WALLET_MATCH_SKEW_SECS) >= start && ts <= end
                })
                && amount_matches_tight(r.amount as u64, exp)
        });
        if let Some(rec) = candidates.next()
            && candidates.next().is_none()
        {
            claimed.insert(rec.txid.to_ascii_lowercase());
            orders[i].dash_txid = Some(rec.txid.clone());
            changed.push(i);
        }
    }

    changed
}

fn apply_near_status(order: &mut DexOrder, env: NearStatusEnvelope) {
    let next_status = map_near_status(&env.status);
    let provider_terminal_failure = matches!(
        next_status,
        DexOrderStatus::Refunded | DexOrderStatus::Failed
    );
    let heuristic_completion = order.direction == DexDirection::Buy
        && order.status == DexOrderStatus::Completed
        && order.outbound_tx_hash.is_none();
    if heuristic_completion && provider_terminal_failure {
        order.status = next_status;
        order.dash_txid = None;
        order.actual_to_amount = None;
    } else {
        let regress_completed = order.status == DexOrderStatus::Completed;
        let regress_deposit = next_status == DexOrderStatus::AwaitingDeposit
            && order.status != DexOrderStatus::AwaitingDeposit;
        if !regress_completed && !regress_deposit {
            order.status = next_status;
        }
    }
    if let Some(details) = env.swap_details {
        if let Some(out) = details
            .amount_out_formatted
            .filter(|s| is_positive_decimal(s))
            && (order.direction != DexDirection::Buy || order.dash_txid.is_none())
        {
            order.actual_to_amount = Some(out);
        }
        if let Some(reason) = details.refund_reason.filter(|s| !s.is_empty()) {
            order.refund_reason = Some(reason);
        }
        if let Some(dest_tx) = details.destination_chain_tx_hashes.first() {
            order.outbound_tx_hash = Some(dest_tx.hash.clone());
            if order.direction == DexDirection::Buy && order.dash_txid.is_none() {
                let norm = normalize_txid(&dest_tx.hash);
                if !norm.is_empty() {
                    order.dash_txid = Some(norm);
                }
            }
            if let Some(url) = &dest_tx.explorer_url {
                order.explorer_url = Some(url.clone());
            }
        }
    }
}

async fn load_received_history(session: &Arc<NetworkSession>, wid: WalletId) -> Vec<TxRecord> {
    let query = HistoryQuery {
        filter: HistoryFilter {
            categories: vec![TxCategory::Received],
            ..HistoryFilter::default()
        },
        sort: HistorySort::NewestFirst,
        cursor: None,
        limit: WALLET_MATCH_HISTORY_LIMIT,
    };
    let records = match session.history_page(wid, query).await {
        Ok(page) => page.records,
        Err(e) => {
            tracing::debug!("dex: could not read wallet receive history: {e}");
            return Vec::new();
        }
    };
    match session.asset_unlock_txids(wid).await {
        Ok(unlocks) => without_unlocks(records, &unlocks),
        Err(e) => {
            tracing::debug!("dex: could not read the wallet's asset unlocks: {e}");
            Vec::new()
        }
    }
}

/// `records` less those of asset unlocks: Platform pays them, never a swap,
/// though one another wallet of this install paid reads as received
/// (issue 2098).
fn without_unlocks(records: Vec<TxRecord>, unlocks: &HashSet<String>) -> Vec<TxRecord> {
    (records.into_iter())
        .filter(|r| !unlocks.contains(&normalize_txid(&r.txid)))
        .collect()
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
/// recipient, the deposit for the quote's amount, the quote's memo, change
/// back to the wallet and the wallet's ordinary coins. Refused once the quote
/// expired or a payment for it was recorded.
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
    d.set_change(ChangePolicy::Auto)?;
    d.set_source(CoinSource::Any)?;
    d.set_fee(SELL_FEE_MODE)?;
    Ok(())
}

/// Refuses a deposit whose fee is more than a recommended-rate fee for its
/// size and a dust change: what a CoinJoin-only source or a raised fee rate
/// set between the pre-signing reset and signing would pay.
fn check_sell_fee(summary: &PreparedSummary) -> Result<(), AppError> {
    let normal = u64::from(summary.size_bytes)
        .saturating_mul(SELL_FEE_PER_KB)
        .div_ceil(1000);
    if summary.fee > normal.saturating_mul(2).saturating_add(SELL_FEE_DUST_ALLOWANCE) {
        return Err(fail("The swap deposit pays more fee than expected. Review the swap again."));
    }
    Ok(())
}

/// A hand-off the quote's expiry cut short says the quote expired, not that
/// a lease's deadline passed.
fn name_the_quote(e: EngineError, expires_at: u64, now_secs: u64) -> EngineError {
    match e {
        EngineError::Send(SendFailure::BroadcastUnknown { reason })
            if now_secs >= expires_at && reason.contains("deadline passed") =>
        {
            SendFailure::BroadcastUnknown {
                reason: "the swap quote expired during the hand-off".into(),
            }
            .into()
        }
        e => e,
    }
}

/// When the engine must have handed a Sell deposit to the network: the
/// quote's expiry, `now_secs` being `now`. A quote already expired gives
/// `now`, so a first broadcast is refused and a retry stays unknown.
fn sell_deadline(expires_at: u64, now_secs: u64, now: tokio::time::Instant) -> tokio::time::Instant {
    now + Duration::from_secs(expires_at.saturating_sub(now_secs))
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

/// Estimates a full-balance deposit with the engine's selector, output scripts and fee rate.
async fn sell_capacity(
    session: &Arc<NetworkSession>,
    wallet_id: WalletId,
    spendable: u64,
    address: &str,
    memo: Option<&str>,
) -> Result<u64, AppError> {
    let estimate = |amount: u64| async move {
        let draft = session.new_tx_draft(wallet_id)?;
        let quote = SellQuote::new(address, amount, memo, 0);
        let mut recipient = deposit_recipient(&quote);
        recipient.subtract_fee_from_amount = true;
        draft.set_recipients(vec![recipient])?;
        draft.set_fee(SELL_FEE_MODE)?;
        draft.set_swap_memo(quote.memo.map(String::into_bytes))?;
        draft.estimate().await
    };
    // A swap deposit never spends the CoinJoin account's denominations,
    // which an ordinary payment's `spendable` may count: it then pays from
    // what the deposit reaches.
    match estimate(spendable).await {
        Err(EngineError::Send(
            SendFailure::AmountExceedsBalance { available }
            | SendFailure::AmountWithFeeExceedsBalance { available, .. },
        )) if available > 0 && available < spendable => Ok(estimate(available).await?.total_sent),
        estimated => Ok(estimated?.total_sent),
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

/// The order record names the quote the sent transaction paid, with the
/// terms this app issued that quote with.
async fn check_recorded_sell(
    dex: &Dex,
    session: &NetworkSession,
    input: &DexRecordSellInput,
) -> Result<SellTerms, AppError> {
    let mismatch = || fail("The swap order does not match the sent transaction.");
    let amount_duffs = human_to_base_units(&input.from_amount, 8)?
        .parse::<u64>()
        .map_err(|_| mismatch())?;
    let expires_at = input.expires_at.ok_or_else(mismatch)?;
    let quote = SellQuote::new(&input.deposit_address, amount_duffs, input.deposit_memo.as_deref(), expires_at);
    let terms = dex.sell_terms(&quote.key()).ok_or_else(mismatch)?;
    terms.check_record(input)?;
    match session.invoice_payment(quote.key()).await? {
        Some(txid) if txid == input.dash_txid => Ok(terms),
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
                if request.exact_output {
                    return Err(fail("A fixed receive amount requires selling DASH."));
                }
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
                let resp = clients
                    .near_quote(&body)
                    .await
                    .map_err(|e| {
                        explain_address_refusal(
                            explain_near_quote_error(e, asset.decimals, &asset.symbol),
                            DexDirection::Buy,
                            &asset.chain,
                        )
                    })?;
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

                let amount = SellAmount::parse(&request.amount, request.exact_output, asset.decimals)?;

                // Try NEAR Intents when available; fall back or compare with Maya.
                let near_future = async {
                    let (Some(near_dash), Some(near_dest)) =
                        (dash_near_id.as_deref(), asset.near_asset_id.as_deref())
                    else {
                        return None;
                    };
                    let (swap_type, units) = match &amount {
                        SellAmount::Dash(duffs) => ("EXACT_INPUT", duffs.to_string()),
                        SellAmount::Receive(target) => ("EXACT_OUTPUT", target.clone()),
                    };
                    let body = NearQuoteBody {
                        dry: request.dry,
                        swap_type,
                        slippage_tolerance: SLIPPAGE_BPS,
                        origin_asset: near_dash,
                        deposit_type: "ORIGIN_CHAIN",
                        destination_asset: near_dest,
                        amount: &units,
                        refund_to: &wallet_receive,
                        refund_type: "ORIGIN_CHAIN",
                        recipient: &dest_addr,
                        recipient_type: "DESTINATION_CHAIN",
                        deadline: &deadline_iso,
                        deposit_mode: "SIMPLE",
                    };
                    Some(
                        clients
                            .near_quote(&body)
                            .await
                            .map_err(|err| if request.exact_output {
                                explain_near_quote_error(err, asset.decimals, &asset.symbol)
                            } else {
                                sell_quote_error(err)
                            }),
                    )
                };

                let maya_future = async {
                    let SellAmount::Dash(duffs) = amount else { return None };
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
                    let duffs = amount.deposit(&near.quote)?;
                    if !request.dry && (near.quote.deposit_address.as_deref().is_none_or(|address| address.trim().is_empty())
                        || near.quote.deposit_memo.as_deref().is_some_and(|memo| !memo.trim().is_empty())) {
                        return Err(fail("The quote requires an unsupported DASH deposit."));
                    }
                    let expected = near.quote.amount_out.as_deref()
                        .map(|raw| base_units_to_human(raw, asset.decimals))
                        .or_else(|| near.quote.amount_out_formatted.clone())
                        .unwrap_or_else(|| "0".into());
                    let min_out = near
                        .quote
                        .min_amount_out
                        .as_deref()
                        .map(|v| base_units_to_human(v, asset.decimals));
                    let quote = DexQuote {
                        direction: DexDirection::Sell,
                        provider: DexProvider::Near,
                        asset_id: asset.id.clone(),
                        from_amount: base_units_to_human(&duffs.to_string(), 8),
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
                        state.dex.issue_sell(&quote, duffs, SellTerms::of(&quote, &asset, &dest_addr), now);
                    }
                    return Ok(quote);
                }

                let explain = |e| explain_address_refusal(e, DexDirection::Sell, &asset.chain);
                let SellAmount::Dash(duffs) = amount else {
                    return Err(near_opt.and_then(Result::err).map(explain).unwrap_or_else(|| {
                        fail("Fixed receive amounts require a NEAR Intents route. Enter a DASH amount instead.")
                    }));
                };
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
                        asset_id: asset.id.clone(),
                        from_amount: base_units_to_human(&duffs.to_string(), 8),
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
                        state.dex.issue_sell(&quote, duffs, SellTerms::of(&quote, &asset, &dest_addr), now);
                    }
                    return Ok(quote);
                }

                // Surface the most informative provider error.
                if let Some(Err(e)) = near_opt {
                    return Err(explain(e));
                }
                if let Some(Err(e)) = maya_opt {
                    return Err(explain(sell_quote_error(e)));
                }
                if let Some(Ok(q)) = maya_opt
                    && let Some(err) = q.error
                {
                    return Err(explain(sell_quote_error(fail(err))));
                }
                if asset.maya_asset_id.is_some() && !asset.halted && duffs < MAYA_MIN_DEPOSIT_DUFFS {
                    return Err(fail("The amount is below the Maya swap minimum.").with(
                        ErrorData::DexSellLimit { duffs: MAYA_MIN_DEPOSIT_DUFFS, minimum: true },
                    ));
                }
                Err(fail("No swap route is currently available for this amount."))
            }
        }
    }

    /// Quotes the largest Sell deposit the wallet can fund, including its network fee.
    /// Supplying a limit requests a live quote for the actual destination, up to that amount.
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "NetworkSession::max_spendable",
        "NetworkSession::current_receive_address",
        "NetworkSession::new_tx_draft",
        "TxDraft::set_recipients",
        "TxDraft::set_fee",
        "TxDraft::set_swap_memo",
        "TxDraft::estimate"
    )]
    fn dex_sell_max(
        state, wallet_id: String, asset_id: String, address: Option<String>, limit: Option<u64>,
    ) -> Option<DexQuote> {
        let wid = check_wallet_id(&wallet_id)?;
        let (session, _) = open_mainnet(&state).await?;
        let spendable = session.max_spendable(wid, CoinSource::Any, SELL_FEE_MODE).await?;
        if spendable == 0 {
            return Ok(None);
        }

        let wallet_address = session.current_receive_address(wid).await?.address;
        let plain = sell_capacity(&session, wid, spendable, &wallet_address, None).await?;
        let mut amount = plain.min(limit.unwrap_or(plain));
        for _ in 0..4 {
            let request = DexQuoteRequest {
                direction: DexDirection::Sell,
                asset_id: asset_id.clone(),
                amount: base_units_to_human(&amount.to_string(), 8),
                exact_output: false,
                address: address.clone(),
                dry: limit.is_none(),
            };
            let quote = match dex_quote(state.clone(), wallet_id.clone(), request).await {
                Ok(quote) => quote,
                Err(err) => match err.data {
                    Some(ErrorData::DexSellLimit { duffs, minimum: false }) if duffs < amount => {
                        amount = duffs;
                        continue;
                    }
                    _ => return Err(err),
                },
            };
            let deposit_address = quote.deposit_address.as_deref().unwrap_or(&wallet_address);
            let memo = quote.deposit_memo.as_deref();
            if memo.is_none() && deposit_address == wallet_address {
                return Ok(Some(quote));
            }
            let net = sell_capacity(&session, wid, spendable, deposit_address, memo).await?;
            if amount <= net {
                return Ok(Some(quote));
            }
            amount = net;
        }
        Err(fail("The swap route changed while estimating its fee. Try again."))
    }

    /// Lists all persisted Dash DEX orders (Buy and Sell) for this wallet, newest first.
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "NetworkSession::dex_rows",
        "NetworkSession::history_page",
        "NetworkSession::asset_unlock_txids",
        "NetworkSession::write_dex_rows",
        "Vault::open_wallet_data",
        "Vault::seal_wallet_data"
    )]
    fn dex_orders(state, wallet_id: String) -> Vec<DexOrder> {
        let wid = check_wallet_id(&wallet_id)?;
        let (session, _) = open_mainnet(&state).await?;
        let store = DexStore::new(Arc::clone(&session), wid);
        let mut orders = store.list().await?;
        let now = now_secs();
        if orders.iter().any(|o| needs_buy_reconcile(o, now)) {
            let received = load_received_history(&session, wid).await;
            for idx in reconcile_buy_orders(&mut orders, &received, now) {
                store.save(&orders[idx]).await?;
            }
        }
        Ok(orders)
    }

    /// Refreshes a persisted DEX order's live status from NEAR Intents or Maya Protocol,
    /// completing Buy orders as soon as the wallet receives the Dash payout.
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "NetworkSession::dex_rows",
        "NetworkSession::history_page",
        "NetworkSession::asset_unlock_txids",
        "NetworkSession::write_dex_rows",
        "Vault::open_wallet_data",
        "Vault::seal_wallet_data"
    )]
    fn dex_refresh_order(state, wallet_id: String, order_id: String) -> DexOrder {
        let wid = check_wallet_id(&wallet_id)?;
        let (session, _) = open_mainnet(&state).await?;
        let store = DexStore::new(Arc::clone(&session), wid);
        let mut orders = store.list().await?;
        let idx = orders
            .iter()
            .position(|o| o.id == order_id)
            .ok_or_else(|| fail("Swap order not found for this wallet."))?;

        let now = now_secs();
        if is_active_buy(&orders[idx]) {
            let received = load_received_history(&session, wid).await;
            for i in reconcile_buy_orders(&mut orders, &received, now) {
                store.save(&orders[i]).await?;
            }
            if orders[idx].status == DexOrderStatus::Completed
                && orders[idx].outbound_tx_hash.is_some()
            {
                return Ok(orders.swap_remove(idx));
            }
        }

        let snapshot = orders[idx].clone();
        let clients = state.dex.clients()?;
        enum ProviderPoll {
            Near(Option<NearStatusEnvelope>),
            Maya(Option<MayaOutcome>),
        }
        let poll = match snapshot.provider {
            DexProvider::Near => ProviderPoll::Near(
                clients
                    .near_status(&snapshot.deposit_address, snapshot.deposit_memo.as_deref())
                    .await?,
            ),
            DexProvider::Maya => match &snapshot.dash_txid {
                Some(txid) => {
                    let resp = clients.maya_tx_status(txid).await?;
                    ProviderPoll::Maya(Some(maya_outcome(&resp, &snapshot.to_address)))
                }
                None => ProviderPoll::Maya(None),
            },
        };

        // Reload fresh from storage after the network await so a concurrent completion
        // (e.g. from `historyChanged` -> `dex_orders`) is never overwritten by a stale snapshot.
        let now = now_secs();
        let mut orders = store.list().await?;
        let idx = orders
            .iter()
            .position(|o| o.id == order_id)
            .ok_or_else(|| fail("Swap order not found for this wallet."))?;
        let before = serde_json::to_string(&orders[idx]).unwrap_or_default();

        match poll {
            ProviderPoll::Near(Some(env)) => {
                apply_near_status(&mut orders[idx], env);
            }
            ProviderPoll::Near(None) => {
                if orders[idx].status == DexOrderStatus::AwaitingDeposit
                    && orders[idx].expires_at.is_some_and(|exp| now > exp + 3_600)
                {
                    orders[idx].status = DexOrderStatus::Expired;
                }
            }
            ProviderPoll::Maya(Some(outcome)) => match outcome {
                MayaOutcome::NotSeen => {}
                MayaOutcome::InProgress => {
                    if orders[idx].status != DexOrderStatus::Completed {
                        orders[idx].status = DexOrderStatus::Swapping;
                    }
                }
                MayaOutcome::Delivered(hash) => {
                    orders[idx].status = DexOrderStatus::Completed;
                    orders[idx].outbound_tx_hash = Some(hash);
                }
                MayaOutcome::Refunded(hash) => {
                    if orders[idx].status != DexOrderStatus::Completed {
                        orders[idx].status = DexOrderStatus::Refunded;
                        if hash.is_some() {
                            orders[idx].outbound_tx_hash = hash;
                        }
                    }
                }
            },
            ProviderPoll::Maya(None) => {}
        }

        if needs_buy_reconcile(&orders[idx], now) {
            let received = load_received_history(&session, wid).await;
            for i in reconcile_buy_orders(&mut orders, &received, now) {
                if i != idx {
                    store.save(&orders[i]).await?;
                }
            }
        }

        let after = serde_json::to_string(&orders[idx]).unwrap_or_default();
        if after != before {
            orders[idx].updated_at = now;
            store.save(&orders[idx]).await?;
        }
        Ok(orders.swap_remove(idx))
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
    /// refuses a second transaction for it, and hands it off only before the
    /// quote expires.
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "PreparedTx::summary",
        "NetworkSession::invoice_payment",
        "TxDraft::broadcast_invoice_before"
    )]
    fn dex_sell_broadcast(state, draft: u64, prepared: u64) -> BroadcastOutcome {
        let not_swap = || fail("This draft is not a swap deposit.");
        let key = state.sends.invoice_key(draft)?.ok_or_else(not_swap)?;
        let quote = state.dex.sell_quote(&key).ok_or_else(not_swap)?;
        let (session, _) = open_mainnet(&state).await?;
        let d = state.sends.for_payment(draft, Some(key))?;
        let tx = send::prepared_of(&state, draft, prepared)?;
        quote.check_outputs(&tx.summary().outputs)?;
        check_sell_fee(tx.summary())?;
        refuse_paid(&session, key, Some(&tx.summary().txid)).await?;
        let deadline = sell_deadline(quote.expires_at, now_secs(), tokio::time::Instant::now());
        let sent = send::broadcast_before(&state, d, tx, prepared, key, deadline).await;
        Ok(sent.map_err(|e| name_the_quote(e, quote.expires_at, now_secs()))?.into())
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
        let terms = check_recorded_sell(&state.dex, &session, &input).await?;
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
            provider: terms.provider,
            asset_id: terms.asset_id,
            symbol: terms.symbol,
            chain: terms.chain,
            from_amount: terms.from_amount,
            expected_to_amount: terms.expected_to_amount,
            actual_to_amount: None,
            to_address: terms.to_address,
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
        tauri::async_runtime::spawn_blocking(move || crate::shell::open_detached(&target))
            .await
            .map_err(|_| open_failed())?
            .map_err(|_| open_failed())
    }
}

#[cfg(test)]
mod tests {
    use dw_engine::TxStatus;

    use super::providers::{NearSwapDetails, NearTxDetail};
    use super::*;

    const LIMITED: &str = "=:b:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4:2717540/1/0";
    const BUY_ADDR: &str = "Xo1a4YpmPuC22XaezfVFqC9gpnVAkZGumu";
    const DEPOSIT: &str = "yQWsoTNJq59DqBg4Z2Qup3k3qchPaWz29n";
    const PAID_TXID: &str = "abababababababababababababababababababababababababababababababab";

    fn buy_order(id: &str, status: DexOrderStatus, created_at: u64, expected: &str) -> DexOrder {
        DexOrder {
            id: id.into(),
            direction: DexDirection::Buy,
            provider: DexProvider::Near,
            asset_id: "SOL.USDC".into(),
            symbol: "USDC".into(),
            chain: "SOL".into(),
            from_amount: "25.0".into(),
            expected_to_amount: expected.into(),
            actual_to_amount: None,
            to_address: BUY_ADDR.into(),
            refund_address: Some("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU".into()),
            deposit_address: id.into(),
            deposit_memo: None,
            dash_txid: None,
            outbound_tx_hash: None,
            explorer_url: Some(format!("https://explorer.near-intents.org/transactions/{id}")),
            refund_reason: None,
            status,
            created_at,
            expires_at: Some(created_at + 3_600),
            updated_at: created_at,
        }
    }

    fn receive_record(
        txid: &str,
        addr: &str,
        amount: i64,
        timestamp: Option<u64>,
        instant_locked: bool,
        confirmations: u32,
    ) -> TxRecord {
        TxRecord {
            txid: txid.into(),
            record_index: 0,
            tx_type: TxType::RecvWithAddress,
            category: TxCategory::Received,
            status: TxStatus {
                kind: if confirmations > 0 {
                    TxStatusKind::Confirmed
                } else {
                    TxStatusKind::Unconfirmed
                },
                confirmations,
                instant_locked,
                chain_locked: false,
                matures_in: None,
                dropped: None,
            },
            timestamp,
            block_height: (confirmations > 0).then_some(2_200_000),
            amount,
            fee: None,
            address: Some(addr.into()),
            label: None,
            counts_toward_balance: instant_locked || confirmations > 0,
            involves_watch_only: false,
            counterparty: None,
            fiat_then: None,
            purpose: None,
            spend_depth: 0,
        }
    }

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

    const DEST: &str = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

    fn terms(quote: &DexQuote) -> SellTerms {
        SellTerms {
            provider: quote.provider,
            asset_id: quote.asset_id.clone(),
            symbol: "BTC".into(),
            chain: "BTC".into(),
            to_address: DEST.into(),
            from_amount: quote.from_amount.clone(),
            expected_to_amount: quote.expected_to_amount.clone(),
        }
    }

    fn issue(dex: &Dex, quote: DexQuote, amount_duffs: u64, now: u64) {
        let t = terms(&quote);
        dex.issue_sell(&quote, amount_duffs, t, now);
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
    fn exact_output_pays_the_buffered_deposit_only_for_the_requested_minimum() {
        let amount = SellAmount::parse("10", true, 6).unwrap();
        let mut quote: providers::NearQuoteDetail = serde_json::from_str(r#"{
            "amountIn":"36262829", "minAmountIn":"35537572",
            "amountOut":"10000000", "minAmountOut":"10000000"
        }"#).unwrap();
        assert_eq!(amount.deposit(&quote).unwrap(), 36_262_829);
        assert_eq!(SellAmount::parse("1.5", false, 6).unwrap().deposit(&quote).unwrap(), 150_000_000);
        assert!(SellAmount::parse("10.0000001", true, 6).is_err());
        assert!(SellAmount::parse("0", true, 6).is_err());
        assert!(SellAmount::parse("10.000000000000000001", true, 18).unwrap().deposit(&quote).is_err());
        for invalid in [None, Some("0"), Some("1.5"), Some("18446744073709551616")] {
            quote.amount_in = invalid.map(str::to_owned);
            assert!(amount.deposit(&quote).is_err());
        }
        quote.amount_in = Some("36262829".into());
        for invalid in [None, Some("9999999"), Some("10000001")] {
            quote.min_amount_out = invalid.map(str::to_owned);
            assert!(amount.deposit(&quote).is_err());
        }
        quote.min_amount_out = Some("10000000".into());
        quote.amount_out = Some("9999999".into());
        assert!(amount.deposit(&quote).is_err());
    }

    #[test]
    fn sell_quote_limits_are_reported_in_input_duffs() {
        assert_eq!(
            sell_quote_error(fail("Amount is too low for bridge, try at least 150000")).data,
            Some(ErrorData::DexSellLimit { duffs: 150_000, minimum: true }),
        );
        assert_eq!(
            sell_quote_error(fail("Amount is too high for bridge, try at most 125000000")).data,
            Some(ErrorData::DexSellLimit { duffs: 125_000_000, minimum: false }),
        );
        assert_eq!(
            sell_quote_error(fail("Recipient is not valid")).data,
            None,
        );
    }

    #[test]
    fn near_too_low_names_the_minimum_in_the_origin_assets_unit() {
        let explain = |raw: &str, decimals, symbol| explain_near_quote_error(fail(raw), decimals, symbol);

        let btc = explain("Amount is too low for bridge, try at least 8300", 8, "BTC");
        assert_eq!(btc.message, "The minimum for this swap is 0.000083 BTC.");
        assert_eq!(btc.code, fail("").code);
        assert_eq!(
            explain("Amount is too low for bridge, try at least 150000", 8, "DASH").message,
            "The minimum for this swap is 0.0015 DASH."
        );
        assert_eq!(
            explain("Amount is too low for bridge, try at least 1250000", 6, "USDC").message,
            "The minimum for this swap is 1.25 USDC."
        );
        assert_eq!(
            explain("Amount is too low for bridge, try at least 2000000000000000", 18, "ETH").message,
            "The minimum for this swap is 0.002 ETH."
        );
        assert_eq!(
            explain("Amount is too low, Try At Least 8522.", 8, "BTC").message,
            "The minimum for this swap is 0.00008522 BTC."
        );
    }

    #[test]
    fn near_failed_quote_asks_for_a_larger_amount() {
        assert_eq!(
            explain_near_quote_error(fail("Failed to get quote"), 8, "BTC").message,
            "NEAR Intents could not quote this amount. Try a larger amount."
        );
        assert_eq!(
            explain_near_quote_error(fail(" failed to get quote. "), 8, "BTC").message,
            "NEAR Intents could not quote this amount. Try a larger amount."
        );
    }

    #[test]
    fn other_near_quote_errors_pass_through() {
        for raw in [
            "NEAR Intents declined the request (HTTP 500).",
            "Could not reach NEAR Intents. Check your connection and try again.",
            "Amount is too low for bridge, try at least",
            "try at least abc",
            "try at least 0",
        ] {
            assert_eq!(explain_near_quote_error(fail(raw), 8, "BTC").message, raw);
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
        issue(&dex, sell_quote(Some(LIMITED), 2_000), 150_000_000, 1_000);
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
        issue(&dex, sell_quote(None, 2_000), 150_000_000, 1_000);
        let first = SellQuote::new(DEPOSIT, 150_000_000, None, 2_000);
        assert!(dex.sell_quote(&first.key()).is_some());
        issue(&dex, sell_quote(None, 200_000), 150_000_000, 2_000 + SELL_QUOTE_GRACE_SECS);
        assert!(dex.sell_quote(&first.key()).is_none());
        let mut no_deposit = sell_quote(None, 3_000);
        no_deposit.deposit_address = None;
        issue(&dex, no_deposit, 150_000_000, 1_000);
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
            (&near, vec![pay.clone(), output(Some("yOther"), 5_000, true, false)]),
            (&maya, vec![pay.clone(), memo.clone(), output(Some("yOther"), 5_000, true, false)]),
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
        issue(&state.dex, sell_quote(Some(LIMITED), expires_at), 150_000_000, now_secs());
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
        let state = demo.state();
        dw_engine::test_support::bind_invoice_payment(&session, quote.key(), PAID_TXID);
        let input = |memo: &str, txid: &str| DexRecordSellInput {
            provider: DexProvider::Maya,
            asset_id: "BTC.BTC".into(),
            symbol: "BTC".into(),
            chain: "BTC".into(),
            from_amount: "1.5".into(),
            expected_to_amount: "0.0005".into(),
            to_address: DEST.into(),
            deposit_address: DEPOSIT.into(),
            deposit_memo: Some(memo.into()),
            dash_txid: txid.into(),
            expires_at: Some(quote.expires_at),
        };
        let check = |i: DexRecordSellInput| tauri::async_runtime::block_on(check_recorded_sell(&state.dex, &session, &i));
        let kept = check(input(LIMITED, PAID_TXID)).unwrap();
        assert_eq!(kept, terms(&sell_quote(Some(LIMITED), quote.expires_at)));
        let refetched = LIMITED.replace("2717540", "2600000");
        assert!(check(input(&refetched, PAID_TXID)).is_err(), "a re-fetched quote is not the one sent");
        assert!(check(input(LIMITED, &"cd".repeat(32))).is_err());
    }

    #[test]
    fn an_order_record_keeps_the_terms_the_quote_was_issued_with() {
        let demo = crate::ipc_tests::Demo::new();
        let (session, quote, _) = sell_draft(&demo);
        let state = demo.state();
        dw_engine::test_support::bind_invoice_payment(&session, quote.key(), PAID_TXID);
        let paid = DexRecordSellInput {
            provider: DexProvider::Maya,
            asset_id: "BTC.BTC".into(),
            symbol: "BTC".into(),
            chain: "BTC".into(),
            from_amount: "1.5".into(),
            expected_to_amount: "0.0005".into(),
            to_address: format!(" {DEST} "),
            deposit_address: DEPOSIT.into(),
            deposit_memo: Some(LIMITED.into()),
            dash_txid: PAID_TXID.into(),
            expires_at: Some(quote.expires_at),
        };
        let check = |i: &DexRecordSellInput| tauri::async_runtime::block_on(check_recorded_sell(&state.dex, &session, i));
        check(&paid).unwrap();
        let changed: [fn(&mut DexRecordSellInput); 6] = [
            |i| i.provider = DexProvider::Near,
            |i| i.asset_id = "ETH.ETH".into(),
            |i| i.symbol = "ETH".into(),
            |i| i.chain = "ETH".into(),
            |i| i.to_address = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq".into(),
            |i| i.expected_to_amount = "0.0006".into(),
        ];
        for change in changed {
            let mut other = paid.clone();
            change(&mut other);
            let err = check(&other).unwrap_err();
            assert!(err.message.contains("does not match"), "{other:?}: {}", err.message);
        }
        state.dex.quotes().clear();
        assert!(check(&paid).is_err(), "a quote this app did not issue has no terms to record");
    }

    fn summary(fee: u64, size_bytes: u32) -> PreparedSummary {
        PreparedSummary {
            txid: PAID_TXID.into(),
            fee,
            fee_rate_per_kb: fee.saturating_mul(1000) / u64::from(size_bytes),
            size_bytes,
            inputs: Vec::new(),
            outputs: vec![output(Some(DEPOSIT), 150_000_000, false, false)],
            total_sent: 150_000_000,
            external_sent: 150_000_000,
            total_debit: 150_000_000 + fee,
        }
    }

    #[test]
    fn a_sell_deposit_pays_no_more_than_a_recommended_fee_and_a_dust_change() {
        check_sell_fee(&summary(226, 226)).unwrap();
        check_sell_fee(&summary(226 + 545, 226)).unwrap();
        check_sell_fee(&summary(2 * 226 + SELL_FEE_DUST_ALLOWANCE, 226)).unwrap();
        // A CoinJoin-only source pays everything above the deposit as fee.
        for fee in [2 * 226 + SELL_FEE_DUST_ALLOWANCE + 1, 50_000, dw_engine::MAX_TX_FEE] {
            let err = check_sell_fee(&summary(fee, 226)).unwrap_err();
            assert!(err.message.contains("more fee than expected"), "{fee}: {}", err.message);
        }
    }

    #[test]
    fn a_hand_off_cut_by_the_quotes_expiry_names_the_quote() {
        let cut = || -> EngineError {
            SendFailure::BroadcastUnknown {
                reason: "the lease's deadline passed during the hand-off".into(),
            }
            .into()
        };
        let reason = |e: EngineError| match e {
            EngineError::Send(SendFailure::BroadcastUnknown { reason }) => reason,
            other => panic!("{other:?}"),
        };
        assert_eq!(reason(name_the_quote(cut(), 1_000, 1_000)), "the swap quote expired during the hand-off");
        assert!(reason(name_the_quote(cut(), 1_000, 999)).contains("lease"), "a lease cut before expiry keeps its reason");
        let other = SendFailure::BroadcastUnknown { reason: "no answer from the network".into() }.into();
        assert_eq!(reason(name_the_quote(other, 1_000, 2_000)), "no answer from the network");
        assert!(matches!(
            name_the_quote(SendFailure::Cancelled.into(), 1_000, 2_000),
            EngineError::Send(SendFailure::Cancelled)
        ));
    }

    #[test]
    fn a_sell_deposit_is_handed_off_only_before_its_quote_expires() {
        let now = tokio::time::Instant::now();
        assert_eq!(sell_deadline(1_600, 1_000, now), now + Duration::from_secs(600));
        assert_eq!(sell_deadline(1_000, 1_000, now), now);
        assert_eq!(sell_deadline(900, 1_000, now), now, "an expired quote leaves no time");
    }

    #[test]
    fn signing_a_swap_resets_change_and_coins_to_the_wallets_own() {
        let demo = crate::ipc_tests::Demo::new();
        let (_session, _quote, draft) = sell_draft(&demo);
        let state = demo.state();
        let d = state.sends.draft(draft).unwrap();
        d.set_recipients(vec![Recipient {
            address: DEPOSIT.into(),
            amount: 150_000_000,
            subtract_fee_from_amount: false,
            label: None,
            message: None,
        }])
        .unwrap();
        d.set_swap_memo(Some(LIMITED.as_bytes().to_vec())).unwrap();
        let estimate = || tauri::async_runtime::block_on(d.estimate()).unwrap_err().to_string();
        let prepare = || tauri::async_runtime::block_on(super::super::gift_cards::check_before_prepare(&state, draft));
        let edits: [&dyn Fn(); 2] = [
            &|| d.set_change(ChangePolicy::Address(DEPOSIT.into())).unwrap(),
            &|| d.set_source(CoinSource::FullyMixedOnly).unwrap(),
        ];
        for edit in edits {
            edit();
            assert!(estimate().contains("automatic change"), "the edit reached the draft");
            prepare().unwrap();
            let after = estimate();
            assert!(!after.contains("automatic change"), "{after}");
        }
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

    #[test]
    fn buy_order_completes_on_instantsend_receive() {
        let mut orders = vec![buy_order("ord-1", DexOrderStatus::Swapping, 10_000, "0.58540811")];
        let received = vec![receive_record(
            "aa11",
            BUY_ADDR,
            58_540_811,
            Some(10_023),
            true,
            0,
        )];
        let changed = reconcile_buy_orders(&mut orders, &received, 10_024);
        assert_eq!(changed, vec![0]);
        assert_eq!(orders[0].status, DexOrderStatus::Completed);
        assert_eq!(orders[0].dash_txid.as_deref(), Some("aa11"));
        assert_eq!(orders[0].actual_to_amount.as_deref(), Some("0.58540811"));
        assert_eq!(orders[0].updated_at, 10_024);
    }

    /// Issue 2098: an asset unlock another wallet of the install paid reads
    /// as received, at the quote's address and amount, yet never completes
    /// a Buy: Platform paid it, not the swap.
    #[test]
    fn buy_order_never_completes_on_an_asset_unlock() {
        let mut orders = vec![buy_order("ord-1", DexOrderStatus::Swapping, 10_000, "0.58540811")];
        let unlock = receive_record("AA11", BUY_ADDR, 58_540_811, Some(10_023), false, 1);
        let unlocks = HashSet::from(["aa11".to_owned()]);
        let received = without_unlocks(vec![unlock], &unlocks);
        assert!(reconcile_buy_orders(&mut orders, &received, 10_024).is_empty());
        assert_eq!(orders[0].status, DexOrderStatus::Swapping);
        assert_eq!(orders[0].dash_txid, None);

        let payout = receive_record("bb22", BUY_ADDR, 58_540_811, Some(10_023), true, 0);
        let received = without_unlocks(vec![payout], &unlocks);
        assert_eq!(reconcile_buy_orders(&mut orders, &received, 10_024), vec![0]);
        assert_eq!(orders[0].dash_txid.as_deref(), Some("bb22"));
    }

    #[test]
    fn buy_order_ignores_unsettled_dust_wrong_addr_or_stale_receives() {
        let mut orders = vec![buy_order("ord-1", DexOrderStatus::AwaitingDeposit, 10_000, "0.58540811")];
        let received = vec![
            // Unconfirmed without InstantSend lock
            receive_record("unlocked", BUY_ADDR, 58_540_811, Some(10_020), false, 0),
            // Dust to same address
            receive_record("dust", BUY_ADDR, 10_000, Some(10_020), true, 1),
            // Wrong address
            receive_record("other", "Xs6DNcUzKPYSvDDxpwFdDpGk4kNqhnUQ1T", 58_540_811, Some(10_020), true, 1),
            // Pre-order payment outside clock skew window
            receive_record("stale", BUY_ADDR, 58_540_811, Some(9_000), true, 6),
        ];
        assert!(reconcile_buy_orders(&mut orders, &received, 10_025).is_empty());
        assert_eq!(orders[0].status, DexOrderStatus::AwaitingDeposit);
        assert_eq!(orders[0].dash_txid, None);
    }

    #[test]
    fn buy_order_matches_exact_outbound_tx_hash_and_never_reuses_claimed_tx() {
        let mut done = buy_order("ord-old", DexOrderStatus::Completed, 9_000, "0.58540811");
        done.dash_txid = Some("already-used".into());

        let mut exact = buy_order("ord-exact", DexOrderStatus::Swapping, 10_000, "0.58540811");
        exact.outbound_tx_hash = Some("EXACT_TX".into());

        let mut orders = vec![exact, done];
        let received = vec![
            receive_record("already-used", BUY_ADDR, 58_540_811, Some(10_010), true, 1),
            // Amount differs by >20%, still matched by exact outbound tx hash
            receive_record("exact_tx", BUY_ADDR, 30_000_000, Some(10_020), false, 1),
        ];
        let changed = reconcile_buy_orders(&mut orders, &received, 10_030);
        assert_eq!(changed, vec![0]);
        assert_eq!(orders[0].status, DexOrderStatus::Completed);
        assert_eq!(orders[0].dash_txid.as_deref(), Some("exact_tx"));
        assert_eq!(orders[0].actual_to_amount.as_deref(), Some("0.3"));
    }

    #[test]
    fn near_processing_never_regresses_locally_completed_buy_order() {
        let mut order = buy_order("ord-1", DexOrderStatus::Completed, 10_000, "0.58540811");
        order.dash_txid = Some("aa11".into());
        order.actual_to_amount = Some("0.58540811".into());

        apply_near_status(
            &mut order,
            NearStatusEnvelope {
                status: "PROCESSING".into(),
                swap_details: Some(NearSwapDetails {
                    amount_out_formatted: Some("0.58".into()),
                    refund_reason: None,
                    destination_chain_tx_hashes: vec![NearTxDetail {
                        hash: "aa11".into(),
                        explorer_url: None,
                    }],
                }),
            },
        );
        assert_eq!(order.status, DexOrderStatus::Completed);
        assert_eq!(order.actual_to_amount.as_deref(), Some("0.58540811"));
        assert_eq!(order.outbound_tx_hash.as_deref(), Some("aa11"));
    }

    #[test]
    fn swapping_order_wins_over_abandoned_awaiting_deposit_on_same_address() {
        let abandoned = buy_order("ord-abandoned", DexOrderStatus::AwaitingDeposit, 9_500, "0.58540811");
        let active = buy_order("ord-swapping", DexOrderStatus::Swapping, 10_000, "0.58540811");
        let mut orders = vec![abandoned, active];
        let received = vec![receive_record(
            "swap-tx",
            BUY_ADDR,
            58_540_811,
            Some(10_020),
            true,
            0,
        )];
        let changed = reconcile_buy_orders(&mut orders, &received, 10_021);
        assert_eq!(changed, vec![1]);
        assert_eq!(orders[0].status, DexOrderStatus::AwaitingDeposit);
        assert_eq!(orders[0].dash_txid, None);
        assert_eq!(orders[1].status, DexOrderStatus::Completed);
        assert_eq!(orders[1].dash_txid.as_deref(), Some("swap-tx"));
    }

    #[test]
    fn expired_awaiting_deposit_does_not_claim_later_receive() {
        let mut orders = vec![buy_order("ord-expired", DexOrderStatus::AwaitingDeposit, 10_000, "0.58540811")];
        // expires_at is 13_600; grace ends at 14_200. Receive arrives at 20_000.
        let received = vec![receive_record(
            "later-tx",
            BUY_ADDR,
            58_540_811,
            Some(20_000),
            true,
            1,
        )];
        assert!(reconcile_buy_orders(&mut orders, &received, 20_005).is_empty());
        assert_eq!(orders[0].status, DexOrderStatus::AwaitingDeposit);
    }

    #[test]
    fn zero_amount_out_from_near_is_ignored_and_falls_back_to_expected() {
        let mut order = buy_order("ord-1", DexOrderStatus::Swapping, 10_000, "0.58540811");
        apply_near_status(
            &mut order,
            NearStatusEnvelope {
                status: "PROCESSING".into(),
                swap_details: Some(NearSwapDetails {
                    amount_out_formatted: Some("0".into()),
                    refund_reason: None,
                    destination_chain_tx_hashes: vec![],
                }),
            },
        );
        assert_eq!(order.actual_to_amount, None);
        assert_eq!(expected_duffs(&order), Some(58_540_811));
        // Even if a persisted order somehow held "0", expected_duffs still falls back.
        order.actual_to_amount = Some("0.0".into());
        assert_eq!(expected_duffs(&order), Some(58_540_811));
    }

    #[test]
    fn pass_one_picks_output_matching_order_address_on_multi_output_tx() {
        let mut order = buy_order("ord-multi", DexOrderStatus::Swapping, 10_000, "0.58540811");
        order.outbound_tx_hash = Some("batched-tx".into());
        let mut orders = vec![order];

        let mut other_out = receive_record(
            "batched-tx",
            "Xs6DNcUzKPYSvDDxpwFdDpGk4kNqhnUQ1T",
            12_345_678,
            Some(10_020),
            true,
            0,
        );
        other_out.record_index = 0;
        let mut our_out = receive_record("batched-tx", BUY_ADDR, 58_540_811, Some(10_020), true, 0);
        our_out.record_index = 1;

        let changed = reconcile_buy_orders(&mut orders, &[other_out, our_out], 10_025);
        assert_eq!(changed, vec![0]);
        assert_eq!(orders[0].status, DexOrderStatus::Completed);
        assert_eq!(orders[0].actual_to_amount.as_deref(), Some("0.58540811"));
    }

    #[test]
    fn completed_buy_orders_backfill_dash_txid_from_near_or_history() {
        let mut from_near = buy_order("ord-near", DexOrderStatus::Completed, 10_000, "0.58540811");
        from_near.outbound_tx_hash = Some("0xAABBCC".into());

        let mut from_hist = buy_order("ord-hist", DexOrderStatus::Completed, 11_000, "0.81451535");
        from_hist.actual_to_amount = Some("0.81451535".into());
        from_hist.updated_at = 11_060;

        let mut orders = vec![from_near, from_hist];
        let received = vec![receive_record(
            "hist-tx-1",
            BUY_ADDR,
            81_451_535,
            Some(11_030),
            true,
            2,
        )];
        let changed = reconcile_buy_orders(&mut orders, &received, 12_000);
        assert_eq!(changed, vec![0, 1]);
        assert_eq!(orders[0].dash_txid.as_deref(), Some("aabbcc"));
        assert_eq!(orders[1].dash_txid.as_deref(), Some("hist-tx-1"));
    }

    #[test]
    fn pass_one_does_not_attribute_batched_output_for_different_address() {
        let mut order = buy_order(
            "ord-batch-miss",
            DexOrderStatus::Swapping,
            10_000,
            "0.58540811",
        );
        order.outbound_tx_hash = Some("batched-tx".into());
        let mut orders = vec![order];

        let other_out = receive_record(
            "batched-tx",
            "Xs6DNcUzKPYSvDDxpwFdDpGk4kNqhnUQ1T",
            12_345_678,
            Some(10_020),
            true,
            0,
        );
        let changed = reconcile_buy_orders(&mut orders, &[other_out], 10_025);
        assert!(changed.is_empty());
        assert_eq!(orders[0].status, DexOrderStatus::Swapping);
        assert_eq!(orders[0].actual_to_amount, None);
    }

    #[test]
    fn awaiting_deposit_is_never_heuristically_completed_by_unrelated_receive() {
        let mut orders = vec![buy_order(
            "ord-unfunded",
            DexOrderStatus::AwaitingDeposit,
            10_000,
            "0.58540811",
        )];
        let received = vec![receive_record(
            "unrelated-tx",
            BUY_ADDR,
            58_540_811,
            Some(10_020),
            true,
            1,
        )];
        assert!(reconcile_buy_orders(&mut orders, &received, 10_025).is_empty());
        assert_eq!(orders[0].status, DexOrderStatus::AwaitingDeposit);
        assert_eq!(orders[0].dash_txid, None);
    }

    #[test]
    fn provider_refund_or_failure_overrides_heuristic_completion_and_unlinks_txid() {
        let mut order = buy_order("ord-false-complete", DexOrderStatus::Completed, 10_000, "0.58540811");
        order.dash_txid = Some("unrelated-tx".into());
        order.actual_to_amount = Some("0.58540811".into());
        order.outbound_tx_hash = None;

        apply_near_status(
            &mut order,
            NearStatusEnvelope {
                status: "REFUNDED".into(),
                swap_details: Some(NearSwapDetails {
                    amount_out_formatted: None,
                    refund_reason: Some("slippage exceeded".into()),
                    destination_chain_tx_hashes: vec![],
                }),
            },
        );
        assert_eq!(order.status, DexOrderStatus::Refunded);
        assert_eq!(order.dash_txid, None);
        assert_eq!(order.actual_to_amount, None);
        assert_eq!(order.refund_reason.as_deref(), Some("slippage exceeded"));
    }

    #[test]
    fn provider_address_refusals_read_as_plain_text() {
        let explained = |message: &str, direction| {
            explain_address_refusal(fail(message), direction, "BTC").message
        };
        assert_eq!(
            explained("refundTo is not valid", DexDirection::Buy),
            "That refund address isn't a valid Bitcoin address. Check it and try again."
        );
        let destination =
            "That destination address isn't a valid Bitcoin address. Check it and try again.";
        assert_eq!(explained("recipient is not valid", DexDirection::Sell), destination);
        assert_eq!(
            explained(
                "bad destination address: unable to parse address: MAYAName doesn't exist: \
                 bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdx / address format not supported",
                DexDirection::Sell,
            ),
            destination
        );
        assert_eq!(
            explain_address_refusal(fail("recipient is not valid"), DexDirection::Sell, "LTC").message,
            "That destination address isn't a valid Litecoin address. Check it and try again."
        );
        assert_eq!(
            explained("recipient is not valid", DexDirection::Buy),
            "recipient is not valid"
        );
        assert_eq!(
            explained("refundTo is not valid", DexDirection::Sell),
            "refundTo is not valid"
        );
        assert_eq!(
            explained("Amount is too low for bridge", DexDirection::Buy),
            "Amount is too low for bridge"
        );
    }

    #[test]
    fn stale_swapping_buy_order_does_not_claim_receive_after_heuristic_window() {
        let mut orders = vec![buy_order(
            "ord-stale",
            DexOrderStatus::Swapping,
            10_000,
            "0.58540811",
        )];
        let late_tx = receive_record(
            "late-unrelated",
            BUY_ADDR,
            58_540_811,
            Some(10_000 + WALLET_MATCH_HEURISTIC_MAX_SECS + 60),
            true,
            1,
        );
        let changed = reconcile_buy_orders(
            &mut orders,
            &[late_tx],
            10_000 + WALLET_MATCH_HEURISTIC_MAX_SECS + 120,
        );
        assert!(changed.is_empty());
        assert_eq!(orders[0].status, DexOrderStatus::Swapping);
    }

    const USDC_ETH: &str = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

    fn near_token(
        asset_id: &str,
        blockchain: &str,
        symbol: &str,
        contract: Option<&str>,
    ) -> super::providers::NearToken {
        super::providers::NearToken {
            asset_id: asset_id.into(),
            decimals: 6,
            blockchain: blockchain.into(),
            symbol: symbol.into(),
            price: 1.0,
            contract_address: contract.map(str::to_owned),
        }
    }

    fn usdc_asset(near_asset_id: &str, symbol: &str) -> DexAsset {
        let chain = "ETH".to_owned();
        let id = format!("{chain}.USDC-{USDC_ETH}");
        DexAsset {
            id,
            symbol: symbol.into(),
            name: symbol.into(),
            chain,
            chain_name: "Ethereum".into(),
            decimals: 6,
            price_usd: 1.0,
            near_asset_id: Some(near_asset_id.into()),
            maya_asset_id: None,
            supports_buy: true,
            supports_sell: true,
            halted: false,
            example_address: None,
        }
    }

    #[test]
    fn a_token_list_symbol_cannot_take_a_canonical_asset_id() {
        let real_near = "nep245:v2_1.omni.hot.tg:1_usdc";
        let forged_near = "nep141:forged-usdc.omft.near";
        let real = near_token(real_near, "eth", "USDC", Some(USDC_ETH));
        let forged = near_token(
            forged_near,
            "eth",
            &format!("USDC-{USDC_ETH}"),
            None,
        );
        let canonical = format!("ETH.USDC-{USDC_ETH}").to_ascii_uppercase();

        for tokens in [vec![real.clone(), forged.clone()], vec![forged, real]] {
            let folded = fold_near_tokens(&tokens);
            let kept = folded.assets.get(&canonical).expect("real USDC");
            assert_eq!(kept.symbol, "USDC");
            assert_eq!(kept.near_asset_id.as_deref(), Some(real_near));
            assert!(super::known::asset_is_canonical(kept));
            let forged_row = folded
                .assets
                .values()
                .find(|asset| asset.near_asset_id.as_deref() == Some(forged_near))
                .expect("forged row still listed");
            assert_ne!(forged_row.id.to_ascii_uppercase(), canonical);
            assert!(!super::known::asset_is_canonical(forged_row));
            assert!(forged_row.symbol.contains('-'));
        }
    }

    #[test]
    fn an_unverified_row_does_not_replace_a_verified_one() {
        let verified = usdc_asset("nep245:real-usdc", "USDC");
        let forged = usdc_asset("nep141:forged-usdc.omft.near", &format!("USDC-{USDC_ETH}"));
        assert!(super::known::asset_is_canonical(&verified));
        assert!(!super::known::asset_is_canonical(&forged));
        assert_eq!(verified.id.to_ascii_uppercase(), forged.id.to_ascii_uppercase());
        assert!(!should_replace(&verified, false));
        assert!(should_replace(&forged, true));
    }

    #[test]
    fn the_same_canonical_token_still_prefers_its_nep141_row() {
        let primary = near_token("nep141:eth-usdc.omft.near", "eth", "USDC", Some(USDC_ETH));
        let secondary = near_token("nep245:eth-usdc-other", "eth", "USDC", Some(USDC_ETH));
        for tokens in [vec![primary.clone(), secondary.clone()], vec![secondary, primary]] {
            let folded = fold_near_tokens(&tokens);
            let kept = folded
                .assets
                .values()
                .find(|asset| asset.symbol == "USDC" && asset.chain == "ETH")
                .expect("USDC");
            assert_eq!(kept.near_asset_id.as_deref(), Some("nep141:eth-usdc.omft.near"));
        }
    }

    #[test]
    fn added_real_tokens_and_native_coins_are_canonical() {
        let known = super::known::is_canonical_row;
        assert!(known("TRON", "USDT", Some("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t")));
        assert!(known(
            "BSC",
            "USDT",
            Some("0x55d398326f99059ff775485246999027b3197955"),
        ));
        assert!(known(
            "bsc",
            "usdt",
            Some("0x55D398326F99059FF775485246999027B3197955"),
        ));
        assert!(known("XLAYER", "OKB", None));
        assert!(known("MONAD", "MON", None));
        assert!(!known("TRON", "USDT", Some("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u")));
        assert!(!known("TRON", "USDT", None));
        assert!(!known("XLAYER", "XLAYER", None));
        assert!(!known("MONAD", "MONAD", None));
        assert!(!known("ETH", &format!("USDC-{USDC_ETH}"), None));
    }
}
