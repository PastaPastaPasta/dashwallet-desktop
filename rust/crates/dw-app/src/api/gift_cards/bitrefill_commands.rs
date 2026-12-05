//! Bitrefill gift card commands: guest browsing, OAuth 2.1 PKCE browser sign-in,
//! multi-country/multi-currency catalog, Dash checkout, and order tracking.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use dashcore::hashes::sha256;
#[cfg(not(test))]
use dw_engine::DashNetwork;
use dw_engine::{NetworkSession, WalletId};
use dw_vault::LockState;
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::watch;
use zeroize::Zeroizing;

use super::bitrefill::{
    ApiError, Bitrefill, InvoiceOrderCard, InvoiceStatusData, PkceFlow, TokenError,
    await_loopback_callback,
};
use super::store::WalletStore;
use super::{
    BitrefillAccount, BitrefillCardSecret, BitrefillMerchant, BitrefillMerchantDetails,
    BitrefillOrder, BitrefillOrderDetails, BitrefillOrderStatus, BitrefillPurchase, GiftInvoice,
    checked_id, claim_url, fail, logo_cache_dir, now,
};
use crate::error::AppError;
use crate::settings;
use crate::state::{AppState, parse_wallet_id};

const BITREFILL_AUTH: &str = "giftcards.bitrefill.auth";
const BITREFILL_ORDER: &str = "giftcards.bitrefill.order.";
const BITREFILL_AUTH_PURPOSE: &str = "giftcards.bitrefill.auth";
const BITREFILL_ORDER_PURPOSE: &str = "giftcards.bitrefill.order";
const CATALOG_TTL: Duration = Duration::from_secs(600);
const OAUTH_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Clone, Default, Serialize, Deserialize)]
struct StoredAuth {
    client_id: Option<String>,
    #[serde(default)]
    guest_client_id: Option<String>,
    redirect_uri: Option<String>,
    refresh_token: Option<Zeroizing<String>>,
    guest_email: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredOrder {
    view: BitrefillOrder,
    access_token: Option<Zeroizing<String>>,
    #[serde(default)]
    is_guest: bool,
    #[serde(default)]
    payment_link: Option<String>,
}

impl StoredOrder {
    fn invoice_key(&self) -> [u8; 32] {
        bitrefill_invoice_key(&self.view.id)
    }
}

pub(in crate::api) struct CachedCatalog {
    pub merchants: Vec<BitrefillMerchant>,
    pub fetched: tokio::time::Instant,
}

fn check_bitrefill_enabled(state: &AppState, session: &Arc<NetworkSession>) -> Result<(), AppError> {
    if !state
        .session_now()
        .is_some_and(|active| Arc::ptr_eq(&active, session))
    {
        return Err(fail("The wallet network changed."));
    }
    let dir_name = session.network().dir_name();
    if !settings::read(&state.data_root)
        .bitrefill_gift_cards_networks
        .contains(&dir_name)
    {
        return Err(fail(
            "Enable experimental Bitrefill gift cards in Settings first.",
        ));
    }
    #[cfg(not(test))]
    if !matches!(session.network(), DashNetwork::Mainnet) {
        return Err(fail("Bitrefill gift cards are available on mainnet only."));
    }
    if !matches!(
        session.vault().status().state,
        LockState::Unlocked | LockState::Unencrypted
    ) {
        return Err(fail("Unlock the wallet to use Bitrefill gift cards."));
    }
    Ok(())
}

async fn bitrefill_session(state: &AppState) -> Result<(Arc<NetworkSession>, u64), AppError> {
    let (session, epoch) = state.session_and_epoch().await?;
    check_bitrefill_enabled(state, &session)?;
    Ok((session, epoch))
}

fn bitrefill_client(state: &AppState) -> Result<&Bitrefill, AppError> {
    #[cfg(test)]
    if let Some(injected) = state.gift_cards.bitrefill_test.get() {
        return injected.as_ref().map_err(Clone::clone);
    }
    state
        .gift_cards
        .bitrefill
        .get_or_init(Bitrefill::new)
        .as_ref()
        .map_err(Clone::clone)
}

pub(super) fn bitrefill_invoice_key(order_id: &str) -> [u8; 32] {
    sha256::Hash::hash(format!("bitrefill.v1:{order_id}").as_bytes()).to_byte_array()
}

fn normalize_country(raw: &str) -> Result<String, AppError> {
    let code = raw.trim().to_ascii_uppercase();
    if code.len() != 2 || !code.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(fail("Choose a valid 2-letter country code."));
    }
    Ok(code)
}

fn validate_email(raw: &str) -> Result<String, AppError> {
    let email = raw.trim();
    let mut parts = email.split('@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next().unwrap_or("");
    if local.is_empty()
        || domain.is_empty()
        || !domain.contains('.')
        || parts.next().is_some()
        || email.len() > 254
        || email.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(fail("Enter a valid email address for your receipt."));
    }
    Ok(email.to_owned())
}

fn parse_exact_package_value(raw: &str) -> Result<(String, u32), AppError> {
    let s = raw.trim();
    if s.is_empty()
        || s.len() > 32
        || !s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
    {
        return Err(fail("Choose a valid gift card amount."));
    }
    let mut parts = s.split('.');
    let whole_str = parts.next().unwrap_or("");
    let frac_str = parts.next();
    if parts.next().is_some() || (whole_str.is_empty() && frac_str.is_none_or(str::is_empty)) {
        return Err(fail("Choose a valid gift card amount."));
    }
    let whole: u64 = if whole_str.is_empty() {
        0
    } else {
        whole_str
            .parse()
            .map_err(|_| fail("Choose a valid gift card amount."))?
    };
    let frac: u64 = match frac_str {
        None => 0,
        Some(f) => {
            let trimmed = f.trim_end_matches('0');
            if trimmed.len() > 2 {
                return Err(fail("Choose a valid gift card amount."));
            }
            match trimmed.len() {
                0 => 0,
                1 => trimmed
                    .parse::<u64>()
                    .map_err(|_| fail("Choose a valid gift card amount."))?
                    * 10,
                2 => trimmed
                    .parse::<u64>()
                    .map_err(|_| fail("Choose a valid gift card amount."))?,
                _ => return Err(fail("Choose a valid gift card amount.")),
            }
        }
    };
    let minor = whole
        .checked_mul(100)
        .and_then(|w| w.checked_add(frac))
        .filter(|&m| (1..=2_000_000_000).contains(&m))
        .ok_or_else(|| fail("Choose a valid gift card amount."))?;
    Ok((s.to_owned(), minor as u32))
}

fn format_exact_minor(minor: u32) -> String {
    let whole = minor / 100;
    let frac = minor % 100;
    if frac == 0 {
        whole.to_string()
    } else {
        format!("{whole}.{frac:02}")
    }
}

fn map_status(s: &str) -> BitrefillOrderStatus {
    match s.trim().to_ascii_lowercase().as_str() {
        "unpaid" | "awaiting_payment" => BitrefillOrderStatus::Unpaid,
        "payment_detected" | "payment_confirmed" | "processing" | "paid" => {
            BitrefillOrderStatus::Processing
        }
        "complete" | "completed" | "delivered" => BitrefillOrderStatus::Complete,
        "expired" | "blocked" | "refunded" | "cancelled" | "canceled" | "failed" | "error" => {
            BitrefillOrderStatus::Failed
        }
        _ => BitrefillOrderStatus::Unknown,
    }
}

/// Terminal Bitrefill order states where the provider no longer owes a card or
/// refund for a recorded payment. Deliberately excludes `"expired"`, `"blocked"`,
/// and `"failed"`, because an expired/blocked/failed paid order may still need
/// compliance resolution, support, or a refund.
fn bitrefill_finished(s: &str) -> bool {
    matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "complete" | "completed" | "delivered" | "refunded" | "cancelled" | "canceled"
    )
}

fn verify_bitrefill_quote(
    data: &InvoiceStatusData,
    invoice: &GiftInvoice,
    network: dashcore::Network,
) -> Result<(), AppError> {
    if !matches!(map_status(&data.status), BitrefillOrderStatus::Unpaid) {
        return Err(fail("This Bitrefill order is no longer awaiting payment."));
    }
    let Some(uri) = &data.payment_uri else {
        return Err(fail(
            "Bitrefill did not confirm payment instructions for this order. Create a new order before paying.",
        ));
    };
    let fresh = GiftInvoice::parse(uri, network)?;
    if fresh.address() != invoice.address() || fresh.duffs() != invoice.duffs() {
        return Err(fail(
            "The Bitrefill invoice changed. Create a new order before paying.",
        ));
    }
    Ok(())
}

struct BitrefillContext<'a> {
    session: Arc<NetworkSession>,
    epoch: u64,
    store: WalletStore,
    state: &'a AppState,
    _guard: tokio::sync::MutexGuard<'a, ()>,
}

impl<'a> BitrefillContext<'a> {
    async fn open(state: &'a AppState, wallet_id: &str) -> Result<Self, AppError> {
        Self::open_wallet(state, parse_wallet_id(wallet_id)?).await
    }

    async fn open_wallet(state: &'a AppState, wallet: WalletId) -> Result<Self, AppError> {
        let guard = state.gift_cards.bitrefill_serial.lock().await;
        let (session, epoch) = bitrefill_session(state).await?;
        if session.wallet_info(&wallet).is_err() || !session.vault().has_wallet_secret(&wallet.0) {
            return Err(fail("Choose a wallet that can send DASH to buy a gift card."));
        }
        Ok(Self {
            store: WalletStore::new(Arc::clone(&session), wallet),
            session,
            epoch,
            state,
            _guard: guard,
        })
    }

    async fn read_auth(&self) -> Result<StoredAuth, AppError> {
        let rows = self
            .session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| super::store::storage_error())?;
        let Some((_, sealed)) = rows.into_iter().find(|(k, _)| k == BITREFILL_AUTH) else {
            return Ok(StoredAuth::default());
        };
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || store.open_ctx(BITREFILL_AUTH_PURPOSE, &sealed))
            .await
            .map_err(|_| super::store::storage_error())?
    }

    async fn write_auth(&self, auth: &StoredAuth) -> Result<(), AppError> {
        let store = self.store.clone();
        let data = auth.clone();
        let sealed =
            tokio::task::spawn_blocking(move || store.seal_ctx(BITREFILL_AUTH_PURPOSE, &data))
                .await
                .map_err(|_| super::store::storage_error())??;
        self.session
            .write_gift_card_rows(vec![(
                self.store.wallet(),
                BITREFILL_AUTH.to_owned(),
                Some(sealed),
            )])
            .await
            .map_err(|_| super::store::storage_error())
    }

    async fn read_orders(&self) -> Result<Vec<StoredOrder>, AppError> {
        let rows = self
            .session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| super::store::storage_error())?;
        let store = self.store.clone();
        let mut orders: Vec<StoredOrder> = tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            for (k, v) in rows {
                if k.starts_with(BITREFILL_ORDER)
                    && let Ok(order) = store.open_ctx::<StoredOrder>(BITREFILL_ORDER_PURPOSE, &v)
                {
                    out.push(order);
                }
            }
            out
        })
        .await
        .map_err(|_| super::store::storage_error())?;
        orders.sort_by_key(|o| std::cmp::Reverse(o.view.created_at));
        Ok(orders)
    }

    async fn read_order_by_key(&self, key: [u8; 32]) -> Result<Option<StoredOrder>, AppError> {
        let row_key = format!("{BITREFILL_ORDER}{}", hex::encode(key));
        let rows = self
            .session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| super::store::storage_error())?;
        let Some((_, sealed)) = rows.into_iter().find(|(k, _)| k == &row_key) else {
            return Ok(None);
        };
        let store = self.store.clone();
        let order = tokio::task::spawn_blocking(move || {
            store.open_ctx::<StoredOrder>(BITREFILL_ORDER_PURPOSE, &sealed)
        })
        .await
        .map_err(|_| super::store::storage_error())??;
        if order.invoice_key() != key {
            return Err(super::store::storage_error());
        }
        Ok(Some(order))
    }

    async fn read_order_by_id(&self, order_id: &str) -> Result<Option<StoredOrder>, AppError> {
        let Some(order) = self
            .read_order_by_key(bitrefill_invoice_key(order_id))
            .await?
        else {
            return Ok(None);
        };
        if order.view.id != order_id {
            return Err(super::store::storage_error());
        }
        Ok(Some(order))
    }

    async fn write_order(&self, order: &StoredOrder) -> Result<(), AppError> {
        let key = format!("{BITREFILL_ORDER}{}", hex::encode(order.invoice_key()));
        let store = self.store.clone();
        let data = order.clone();
        let sealed =
            tokio::task::spawn_blocking(move || store.seal_ctx(BITREFILL_ORDER_PURPOSE, &data))
                .await
                .map_err(|_| super::store::storage_error())??;
        self.session
            .write_gift_card_rows(vec![(self.store.wallet(), key, Some(sealed))])
            .await
            .map_err(|_| super::store::storage_error())
    }

    async fn delete_order_row(&self, key: [u8; 32]) -> Result<(), AppError> {
        let row_key = format!("{BITREFILL_ORDER}{}", hex::encode(key));
        self.session
            .write_gift_card_rows(vec![(self.store.wallet(), row_key, None)])
            .await
            .map_err(|_| super::store::storage_error())
    }

    fn ensure_ready(&self) -> Result<(), AppError> {
        check_bitrefill_enabled(self.state, &self.session)?;
        let wallet = self.store.wallet();
        if self.session.wallet_info(&wallet).is_err()
            || !self.session.vault().has_wallet_secret(&wallet.0)
        {
            return Err(fail(
                "Choose a wallet that can send DASH to buy a gift card.",
            ));
        }
        Ok(())
    }

    /// Ensures we have a dedicated registered OAuth client_id for guest
    /// `client_credentials` tokens, completely independent from the PKCE user
    /// sign-in `client_id` / `redirect_uri`.
    async fn ensure_guest_client_id(
        &self,
        start_gen: u64,
        force_register: bool,
    ) -> Result<String, AppError> {
        let wallet = self.store.wallet();
        if !force_register {
            let auth = self.read_auth().await?;
            if let Some(cid) = auth.guest_client_id {
                return Ok(cid);
            }
        }
        let client = bitrefill_client(self.state)?;
        let redirect_uri = "http://127.0.0.1:8098/callback";
        let cid = client.register_client(redirect_uri).await?;
        let _commit = self.state.gift_cards.bitrefill_auth_commit.lock().await;
        if self.state.gift_cards.bitrefill_wallet_generation(wallet) != start_gen
            || self.session.wallet_info(&wallet).is_err()
        {
            return Err(fail("This wallet is no longer available."));
        }
        let mut latest = self.read_auth().await?;
        latest.guest_client_id = Some(cid.clone());
        self.write_auth(&latest).await?;
        Ok(cid)
    }

    async fn refresh_user_session(&self) -> Result<Option<Zeroizing<String>>, AppError> {
        self.refresh_user_session_for(None).await
    }

    /// Refreshes a signed-in user session using the sealed single-use refresh token,
    /// atomically persisting the rotated refresh token before returning.
    /// Only clears the stored refresh token on explicit OAuth `invalid_grant` /
    /// `invalid_client` rejection; transient network / WAF 403 / 429 / 5xx errors
    /// preserve the token and propagate.
    async fn refresh_user_session_for(
        &self,
        pending: Option<&Arc<watch::Sender<bool>>>,
    ) -> Result<Option<Zeroizing<String>>, AppError> {
        let wallet = self.store.wallet();
        let start_gen = self.state.gift_cards.bitrefill_wallet_generation(wallet);
        let auth = self.read_auth().await?;
        let (Some(client_id), Some(refresh)) =
            (auth.client_id.clone(), auth.refresh_token.clone())
        else {
            return Ok(None);
        };
        let client = bitrefill_client(self.state)?;
        match client.refresh_token(&client_id, &refresh).await {
            Ok(tok) => {
                let _commit = self.state.gift_cards.bitrefill_auth_commit.lock().await;
                if self.state.gift_cards.bitrefill_wallet_generation(wallet) != start_gen
                    || self.session.wallet_info(&wallet).is_err()
                {
                    return Err(fail("This wallet is no longer available."));
                }
                let mut latest = self.read_auth().await?;
                if latest.client_id.as_deref() != Some(client_id.as_str())
                    || latest.refresh_token.as_deref().map(String::as_str)
                        != Some(refresh.as_str())
                {
                    return Ok(None);
                }
                if let Some(rotated) = tok.refresh_token {
                    latest.refresh_token = Some(rotated);
                    self.write_auth(&latest).await?;
                }
                if pending.is_some_and(|tx| {
                    !self
                        .state
                        .gift_cards
                        .bitrefill_is_pending_auth_current(wallet, tx)
                }) {
                    return Err(fail("Bitrefill sign-in was cancelled."));
                }
                let access = tok.access_token.clone();
                self.state
                    .gift_cards
                    .bitrefill_keep_user_token(wallet, tok.access_token, tok.expires_in);
                Ok(Some(access))
            }
            Err(TokenError::InvalidGrant(_)) => {
                let _commit = self.state.gift_cards.bitrefill_auth_commit.lock().await;
                if self.state.gift_cards.bitrefill_wallet_generation(wallet) == start_gen
                    && self.session.wallet_info(&wallet).is_ok()
                    && let Ok(mut latest) = self.read_auth().await
                    && latest.client_id.as_deref() == Some(client_id.as_str())
                    && latest.refresh_token.as_deref().map(String::as_str)
                        == Some(refresh.as_str())
                {
                    latest.refresh_token = None;
                    let _ = self.write_auth(&latest).await;
                    self.state.gift_cards.bitrefill_forget_user_token(wallet);
                }
                Ok(None)
            }
            Err(TokenError::InvalidClient(_)) => {
                let _commit = self.state.gift_cards.bitrefill_auth_commit.lock().await;
                if self.state.gift_cards.bitrefill_wallet_generation(wallet) == start_gen
                    && self.session.wallet_info(&wallet).is_ok()
                    && let Ok(mut latest) = self.read_auth().await
                    && latest.client_id.as_deref() == Some(client_id.as_str())
                    && latest.refresh_token.as_deref().map(String::as_str)
                        == Some(refresh.as_str())
                {
                    latest.client_id = None;
                    latest.redirect_uri = None;
                    latest.refresh_token = None;
                    let _ = self.write_auth(&latest).await;
                    self.state.gift_cards.bitrefill_forget_user_token(wallet);
                }
                Ok(None)
            }
            Err(TokenError::Transient(err)) => Err(err),
        }
    }

    async fn live_guest_access(&self, force_fresh: bool) -> Result<Zeroizing<String>, AppError> {
        let wallet = self.store.wallet();
        let start_gen = self.state.gift_cards.bitrefill_wallet_generation(wallet);
        if force_fresh {
            self.state.gift_cards.bitrefill_forget_guest_token(wallet);
        } else if let Some(tok) = self.state.gift_cards.bitrefill_live_guest_token(wallet) {
            return Ok(tok);
        }
        let cid = self.ensure_guest_client_id(start_gen, false).await?;
        let client = bitrefill_client(self.state)?;
        let tok = match client.mint_guest_token(&cid).await {
            Ok(tok) => tok,
            Err(TokenError::InvalidClient(_)) => {
                let fresh_cid = self.ensure_guest_client_id(start_gen, true).await?;
                client
                    .mint_guest_token(&fresh_cid)
                    .await
                    .map_err(TokenError::into_app)?
            }
            Err(err) => return Err(err.into_app()),
        };
        let access = tok.access_token.clone();
        let _commit = self.state.gift_cards.bitrefill_auth_commit.lock().await;
        if self.state.gift_cards.bitrefill_wallet_generation(wallet) != start_gen
            || self.session.wallet_info(&wallet).is_err()
        {
            return Err(fail("This wallet is no longer available."));
        }
        self.state
            .gift_cards
            .bitrefill_keep_guest_token(wallet, tok.access_token, tok.expires_in);
        Ok(access)
    }

    async fn live_user_access(&self, force_fresh: bool) -> Result<Zeroizing<String>, AppError> {
        let wallet = self.store.wallet();
        if force_fresh {
            self.state.gift_cards.bitrefill_forget_user_token(wallet);
        } else if let Some(tok) = self.state.gift_cards.bitrefill_live_user_token(wallet) {
            return Ok(tok);
        }
        if let Some(user_tok) = self.refresh_user_session().await? {
            return Ok(user_tok);
        }
        Err(fail(
            "Sign in with Bitrefill or check out as guest with a receipt email.",
        ))
    }

    /// Returns `(access_token, is_signed_in_user)`. Uses live user token if signed in,
    /// otherwise mints/reuses a 6-hour guest `client_credentials` token (re-registering
    /// the dynamic client once if Bitrefill returns `invalid_client`).
    async fn live_access(&self) -> Result<(Zeroizing<String>, bool), AppError> {
        let wallet = self.store.wallet();
        if let Some(tok) = self.state.gift_cards.bitrefill_live_user_token(wallet) {
            return Ok((tok, true));
        }
        if let Some(user_tok) = self.refresh_user_session().await? {
            return Ok((user_tok, true));
        }
        let guest_tok = self.live_guest_access(false).await?;
        Ok((guest_tok, false))
    }

    async fn run_mcp<T, F, Fut>(&self, f: F) -> Result<T, AppError>
    where
        F: FnMut(Zeroizing<String>, bool) -> Fut,
        Fut: std::future::Future<Output = Result<T, ApiError>>,
    {
        self.run_mcp_mode(McpAuthMode::Auto, f).await
    }

    async fn run_mcp_mode<T, F, Fut>(&self, mode: McpAuthMode, mut f: F) -> Result<T, AppError>
    where
        F: FnMut(Zeroizing<String>, bool) -> Fut,
        Fut: std::future::Future<Output = Result<T, ApiError>>,
    {
        let (tok, is_user) = match mode {
            McpAuthMode::Auto => self.live_access().await?,
            McpAuthMode::GuestOnly => (self.live_guest_access(false).await?, false),
            McpAuthMode::UserOnly => (self.live_user_access(false).await?, true),
        };
        match f(tok, is_user).await {
            Ok(v) => Ok(v),
            Err(ApiError::Unauthorized) => {
                let wallet = self.store.wallet();
                if is_user {
                    self.state.gift_cards.bitrefill_forget_user_token(wallet);
                } else {
                    self.state.gift_cards.bitrefill_forget_guest_token(wallet);
                }
                let (fresh, fresh_user) = match mode {
                    McpAuthMode::Auto => self.live_access().await?,
                    McpAuthMode::GuestOnly => (self.live_guest_access(true).await?, false),
                    McpAuthMode::UserOnly => (self.live_user_access(true).await?, true),
                };
                f(fresh, fresh_user).await.map_err(ApiError::into_app)
            }
            Err(ApiError::App(e)) => Err(e),
        }
    }

    async fn fetch_invoice_status(
        &self,
        order_id: &str,
        access_token: Option<&str>,
        mode: McpAuthMode,
        network: dashcore::Network,
    ) -> Result<InvoiceStatusData, AppError> {
        let client = bitrefill_client(self.state)?;
        let id = order_id.to_owned();
        let at = access_token.map(str::to_owned);
        self.run_mcp_mode(mode, |tok, _| {
            let id = id.clone();
            let at = at.clone();
            async move {
                self.ensure_ready().map_err(ApiError::App)?;
                client.invoice_status(&tok, &id, at.as_deref(), network).await
            }
        })
        .await
    }
}

#[derive(Clone, Copy)]
enum McpAuthMode {
    Auto,
    GuestOnly,
    UserOnly,
}

pub(super) async fn bitrefill_account_status(
    state: &AppState,
    wallet_id: &str,
) -> Result<BitrefillAccount, AppError> {
    let context = BitrefillContext::open(state, wallet_id).await?;
    let mut auth = context.read_auth().await?;
    if state
        .gift_cards
        .bitrefill_is_signed_in(context.store.wallet())
    {
        return Ok(BitrefillAccount::SignedIn {
            guest_email: auth.guest_email,
        });
    }
    if auth.refresh_token.is_some() && auth.client_id.is_some() {
        // Refresh a lapsed access token silently before reporting CanSignIn (matching CTX #1617).
        if matches!(context.refresh_user_session().await, Ok(Some(_))) {
            return Ok(BitrefillAccount::SignedIn {
                guest_email: auth.guest_email,
            });
        }
        auth = context.read_auth().await?;
        if auth.refresh_token.is_some() && auth.client_id.is_some() {
            return Ok(BitrefillAccount::CanSignIn {
                guest_email: auth.guest_email,
            });
        }
    }
    Ok(BitrefillAccount::Guest {
        guest_email: auth.guest_email,
    })
}

/// Silent refresh-only auto-resume on launch (never opens a browser window).
pub(super) async fn bitrefill_resume(
    state: &AppState,
    wallet_id: &str,
) -> Result<BitrefillAccount, AppError> {
    let context = BitrefillContext::open(state, wallet_id).await?;
    let _ = context.refresh_user_session().await?;
    let auth = context.read_auth().await?;
    if state
        .gift_cards
        .bitrefill_is_signed_in(context.store.wallet())
    {
        Ok(BitrefillAccount::SignedIn {
            guest_email: auth.guest_email,
        })
    } else {
        Ok(BitrefillAccount::Guest {
            guest_email: auth.guest_email,
        })
    }
}

struct PendingAuthGuard<'a> {
    state: &'a AppState,
    wallet: WalletId,
    cancel_tx: Arc<watch::Sender<bool>>,
}

impl Drop for PendingAuthGuard<'_> {
    fn drop(&mut self) {
        self.state
            .gift_cards
            .bitrefill_clear_pending_auth(self.wallet, &self.cancel_tx);
    }
}

/// Signs in to Bitrefill. Tries silent refresh if a refresh token is stored;
/// otherwise launches OAuth 2.1 PKCE in the system browser and waits for the
/// loopback callback (cancellable via `bitrefill_cancel_sign_in`).
pub(super) async fn bitrefill_sign_in(
    state: &AppState,
    wallet_id: &str,
) -> Result<BitrefillAccount, AppError> {
    let wallet = parse_wallet_id(wallet_id)?;
    let (tx, mut cancel_rx) = watch::channel(false);
    let cancel_tx = Arc::new(tx);
    let start_gen = {
        let _commit = state.gift_cards.bitrefill_auth_commit.lock().await;
        state
            .gift_cards
            .bitrefill_set_pending_auth(wallet, Arc::clone(&cancel_tx));
        state.gift_cards.bitrefill_wallet_generation(wallet)
    };
    let _pending_guard = PendingAuthGuard {
        state,
        wallet,
        cancel_tx: Arc::clone(&cancel_tx),
    };

    let (client_id, redirect_uri, listener, pkce, auth_url, issuer) = {
        let context = BitrefillContext::open_wallet(state, wallet).await?;
        if !state
            .gift_cards
            .bitrefill_is_pending_auth_current(wallet, &cancel_tx)
        {
            return Err(fail("Bitrefill sign-in was cancelled."));
        }
        if context.refresh_user_session_for(Some(&cancel_tx)).await?.is_some() {
            let auth = context.read_auth().await?;
            return Ok(BitrefillAccount::SignedIn {
                guest_email: auth.guest_email,
            });
        }
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|_| fail("Could not open local sign-in listener."))?;
        let port = listener
            .local_addr()
            .map_err(|_| fail("Could not determine local sign-in port."))?
            .port();
        let redirect_uri = format!("http://127.0.0.1:{port}/callback");
        let client = bitrefill_client(state)?;
        let client_id = tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    return Err(fail("Bitrefill sign-in was cancelled."));
                }
                client.register_client(&redirect_uri).await?
            }
            res = client.register_client(&redirect_uri) => res?,
        };
        if !state
            .gift_cards
            .bitrefill_is_pending_auth_current(wallet, &cancel_tx)
        {
            return Err(fail("Bitrefill sign-in was cancelled."));
        }
        let pkce = PkceFlow::generate()?;
        let auth_url = client.authorize_url(&client_id, &redirect_uri, &pkce)?;
        let issuer = client.oauth_issuer();
        (client_id, redirect_uri, listener, pkce, auth_url, issuer)
    };

    #[cfg(not(test))]
    {
        if !state
            .gift_cards
            .bitrefill_is_pending_auth_current(wallet, &cancel_tx)
        {
            return Err(fail("Bitrefill sign-in was cancelled."));
        }
        let open_url = auth_url.as_str().to_owned();
        let open_ok = tauri::async_runtime::spawn_blocking(move || open::that_detached(open_url))
            .await
            .is_ok_and(|res| res.is_ok());
        if !open_ok {
            return Err(fail("Could not open Bitrefill sign-in in your browser."));
        }
    }
    #[cfg(test)]
    let _ = auth_url;

    let code =
        await_loopback_callback(listener, &pkce.state, &issuer, cancel_rx, OAUTH_TIMEOUT).await?;

    let context = BitrefillContext::open_wallet(state, wallet).await?;
    if !state
        .gift_cards
        .bitrefill_is_pending_auth_current(wallet, &cancel_tx)
    {
        return Err(fail("Bitrefill sign-in was cancelled."));
    }
    let client = bitrefill_client(state)?;
    let tok = client
        .exchange_code(&client_id, &code, &pkce.verifier, &redirect_uri)
        .await?;
    let _commit = state.gift_cards.bitrefill_auth_commit.lock().await;
    if !state
        .gift_cards
        .bitrefill_is_pending_auth_current(wallet, &cancel_tx)
        || state.gift_cards.bitrefill_wallet_generation(wallet) != start_gen
        || context.session.wallet_info(&wallet).is_err()
    {
        return Err(fail("Bitrefill sign-in was cancelled."));
    }
    let mut auth = context.read_auth().await?;
    auth.client_id = Some(client_id);
    auth.redirect_uri = Some(redirect_uri);
    auth.refresh_token = tok.refresh_token;
    context.write_auth(&auth).await?;
    state
        .gift_cards
        .bitrefill_keep_user_token(wallet, tok.access_token, tok.expires_in);
    Ok(BitrefillAccount::SignedIn {
        guest_email: auth.guest_email,
    })
}

pub(super) async fn bitrefill_cancel_sign_in(
    state: &AppState,
    wallet_id: &str,
) -> Result<(), AppError> {
    let wallet = parse_wallet_id(wallet_id)?;
    let _commit = state.gift_cards.bitrefill_auth_commit.lock().await;
    state.gift_cards.bitrefill_cancel_pending_auth(wallet);
    Ok(())
}

pub(super) async fn bitrefill_sign_out(
    state: &AppState,
    wallet_id: &str,
) -> Result<BitrefillAccount, AppError> {
    let context = BitrefillContext::open(state, wallet_id).await?;
    let wallet = context.store.wallet();
    let start_gen = state.gift_cards.bitrefill_wallet_generation(wallet);
    {
        let _commit = state.gift_cards.bitrefill_auth_commit.lock().await;
        state.gift_cards.bitrefill_cancel_pending_auth(wallet);
    }
    let auth = context.read_auth().await?;
    if let (Some(cid), Some(refresh)) = (auth.client_id.as_deref(), auth.refresh_token.as_deref())
        && let Ok(client) = bitrefill_client(state)
    {
        let _ = client.revoke_token(cid, refresh, "refresh_token").await;
    }
    let _commit = state.gift_cards.bitrefill_auth_commit.lock().await;
    state.gift_cards.bitrefill_cancel_pending_auth(wallet);
    state.gift_cards.bitrefill_forget_user_token(wallet);
    if state.gift_cards.bitrefill_wallet_generation(wallet) != start_gen
        || context.session.wallet_info(&wallet).is_err()
    {
        return Err(fail("This wallet is no longer available."));
    }
    let mut latest = context.read_auth().await?;
    latest.client_id = None;
    latest.redirect_uri = None;
    latest.refresh_token = None;
    context.write_auth(&latest).await?;
    Ok(BitrefillAccount::Guest {
        guest_email: latest.guest_email,
    })
}

pub(super) async fn bitrefill_merchants(
    state: &AppState,
    wallet_id: &str,
    country: String,
) -> Result<Vec<BitrefillMerchant>, AppError> {
    let country = normalize_country(&country)?;
    let wallet = parse_wallet_id(wallet_id)?;
    let (session, _) = bitrefill_session(state).await?;
    if session.wallet_info(&wallet).is_err() || !session.vault().has_wallet_secret(&wallet.0) {
        return Err(fail("Choose a wallet that can send DASH to buy a gift card."));
    }
    // Serve from in-memory per-country cache if fresh (only after session/settings/wallet gates pass).
    {
        let cache = state.gift_cards.bitrefill_catalog.lock().await;
        if let Some(entry) = cache.get(&country)
            && entry.fetched.elapsed() < CATALOG_TTL
        {
            return Ok(entry.merchants.clone());
        }
    }
    let client = bitrefill_client(state)?;
    let (tok, is_user) = {
        let context = BitrefillContext::open_wallet(state, wallet).await?;
        context.live_access().await?
    };
    let pairs = match client.search_gift_cards(&tok, &country).await {
        Ok(pairs) => pairs,
        Err(ApiError::Unauthorized) => {
            let (fresh, _) = {
                let context = BitrefillContext::open_wallet(state, wallet).await?;
                state
                    .gift_cards
                    .bitrefill_forget_token_if_matches(wallet, is_user, &tok);
                context.live_access().await?
            };
            client
                .search_gift_cards(&fresh, &country)
                .await
                .map_err(ApiError::into_app)?
        }
        Err(ApiError::App(err)) => return Err(err),
    };

    let mut logo_sources = HashMap::new();
    let mut merchants = Vec::with_capacity(pairs.len());
    for (m, logo) in pairs {
        if let Some(url) = logo {
            logo_sources.insert(m.id.clone(), url);
        }
        merchants.push(m);
    }
    merchants.sort_by_key(|a| a.name.to_lowercase());
    state.gift_cards.bitrefill_logos.merge_sources(logo_sources).await;
    {
        let mut cache = state.gift_cards.bitrefill_catalog.lock().await;
        cache.insert(
            country,
            CachedCatalog {
                merchants: merchants.clone(),
                fetched: tokio::time::Instant::now(),
            },
        );
    }
    Ok(merchants)
}

pub(super) async fn bitrefill_logo(
    state: &AppState,
    merchant_id: String,
) -> Result<Option<String>, AppError> {
    checked_id(&merchant_id)?;
    let (session, _) = bitrefill_session(state).await?;
    let client = bitrefill_client(state)?;
    let dir = logo_cache_dir(&state.data_root);
    Ok(state
        .gift_cards
        .bitrefill_logos
        .logo_cached(client.client(), &merchant_id, Some(&dir), || {
            check_bitrefill_enabled(state, &session).is_ok()
        })
        .await)
}

pub(super) async fn bitrefill_merchant_details(
    state: &AppState,
    wallet_id: &str,
    merchant_id: String,
    currency: String,
) -> Result<BitrefillMerchantDetails, AppError> {
    checked_id(&merchant_id)?;
    let context = BitrefillContext::open(state, wallet_id).await?;
    let client = bitrefill_client(state)?;
    context
        .run_mcp(|tok, _| {
            let id = merchant_id.clone();
            let cur = currency.clone();
            async move { client.product_details(&tok, &id, &cur).await }
        })
        .await
}

pub(super) async fn bitrefill_purchase(
    state: &AppState,
    wallet_id: &str,
    purchase: BitrefillPurchase,
) -> Result<BitrefillOrder, AppError> {
    let BitrefillPurchase {
        merchant_id,
        merchant_name,
        currency,
        package_value,
        face_minor,
        payment_minor,
        email,
        guest,
    } = purchase;
    checked_id(&merchant_id)?;
    let (pkg_val, derived_face_minor) = parse_exact_package_value(&package_value)?;
    if face_minor == 0 || face_minor != derived_face_minor || payment_minor == Some(0) {
        return Err(fail("Choose a valid gift card amount."));
    }
    let clean_currency = currency.trim().to_ascii_uppercase();
    if clean_currency.len() != 3 || !clean_currency.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(fail("Invalid gift card currency."));
    }
    let clean_name = merchant_name.trim().to_owned();
    if clean_name.is_empty() || clean_name.len() > 160 {
        return Err(fail("Invalid merchant name."));
    }

    let context = BitrefillContext::open(state, wallet_id).await?;
    let wallet = context.store.wallet();
    let start_gen = state.gift_cards.bitrefill_wallet_generation(wallet);
    let client = bitrefill_client(state)?;
    let network = context.session.network().core_network();
    let validated_email = match email.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(e) => Some(validate_email(e)?),
        None => None,
    };
    if guest && validated_email.is_none() {
        return Err(fail(
            "Enter an email address for your Bitrefill receipt, or sign in with Bitrefill.",
        ));
    }

    let auth_mode = if guest {
        McpAuthMode::GuestOnly
    } else {
        McpAuthMode::UserOnly
    };
    let product = context
        .run_mcp_mode(auth_mode, |tok, _| {
            let id = merchant_id.clone();
            let cur = clean_currency.clone();
            async move { client.product_details(&tok, &id, &cur).await }
        })
        .await?;
    if !product.in_stock || !product.supports_dash {
        return Err(fail(
            "This Bitrefill gift card is not currently available for Dash payment.",
        ));
    }
    let (verified_package_value, verified_face_minor, verified_payment_minor) = if let Some(pkg) =
        product
            .packages
            .iter()
            .find(|p| p.package_value == pkg_val && p.face_minor == derived_face_minor)
    {
        (pkg.package_value.clone(), pkg.face_minor, pkg.payment_minor)
    } else if let (Some(min), Some(max)) = (product.min_minor, product.max_minor)
        && derived_face_minor >= min
        && derived_face_minor <= max
        && (derived_face_minor - min).is_multiple_of(product.step_minor.unwrap_or(100).max(1))
    {
        (format_exact_minor(derived_face_minor), derived_face_minor, None)
    } else {
        return Err(fail("Choose an available gift card amount."));
    };
    let verified_name = if product.name.trim().is_empty() {
        clean_name
    } else {
        product.name.trim().to_owned()
    };
    let verified_currency = product.currency;

    let buy = context
        .run_mcp_mode(auth_mode, |tok, is_user| {
            let id = merchant_id.clone();
            let pv = verified_package_value.clone();
            let em = if guest { validated_email.clone() } else { None };
            let ready = context.ensure_ready();
            async move {
                ready.map_err(ApiError::App)?;
                if guest && is_user {
                    return Err(ApiError::App(fail(
                        "Guest checkout cannot use a Bitrefill account token.",
                    )));
                }
                if !guest && !is_user {
                    return Err(ApiError::App(fail(
                        "Sign in with Bitrefill or check out as guest with a receipt email.",
                    )));
                }
                if guest && em.is_none() {
                    return Err(ApiError::App(fail(
                        "Enter an email address for your Bitrefill receipt, or sign in with Bitrefill.",
                    )));
                }
                client.buy_product(&tok, &id, &pv, em.as_deref(), network).await
            }
        })
        .await?;
    let is_guest = guest;

    checked_id(&buy.invoice_id)?;
    let invoice = GiftInvoice::parse(&buy.payment_uri, network)?;
    let window_secs = (buy.expiration_minutes * 60)
        .clamp(60, 900)
        .saturating_sub(30)
        .max(30);
    let ts = now();
    let order = BitrefillOrder {
        id: buy.invoice_id,
        merchant_id,
        merchant_name: verified_name,
        currency: verified_currency,
        face_minor: verified_face_minor,
        payment_minor: verified_payment_minor,
        status: BitrefillOrderStatus::Unpaid,
        invoice: Some(invoice),
        txid: None,
        payment_unknown: false,
        created_at: ts,
        expires_at: ts.saturating_add(window_secs),
    };
    let stored = StoredOrder {
        view: order.clone(),
        access_token: buy.invoice_access_token,
        is_guest,
        payment_link: buy.payment_link,
    };
    let key = stored.invoice_key();
    context.write_order(&stored).await?;
    state.gift_cards.start_quote_for(key, window_secs);

    if is_guest && let Some(em) = validated_email {
        let _commit = state.gift_cards.bitrefill_auth_commit.lock().await;
        if state.gift_cards.bitrefill_wallet_generation(wallet) == start_gen
            && context.session.wallet_info(&wallet).is_ok()
            && let Ok(mut auth) = context.read_auth().await
            && auth.guest_email.as_deref() != Some(em.as_str())
        {
            auth.guest_email = Some(em);
            let _ = context.write_auth(&auth).await;
        }
    }

    Ok(order)
}

pub(super) async fn bitrefill_orders(
    state: &AppState,
    wallet_id: &str,
) -> Result<Vec<BitrefillOrder>, AppError> {
    let context = BitrefillContext::open(state, wallet_id).await?;
    let mut local = context.read_orders().await?;
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut persisted: HashSet<String> = HashSet::new();
    for (i, o) in local.iter().enumerate() {
        seen.insert(o.view.id.clone(), i);
        persisted.insert(o.view.id.clone());
    }

    // If signed in (or holding a refreshable user session), also merge recent account invoices.
    let has_user_session = state
        .gift_cards
        .bitrefill_is_signed_in(context.store.wallet())
        || context
            .read_auth()
            .await
            .ok()
            .is_some_and(|a| a.refresh_token.is_some() && a.client_id.is_some());
    if has_user_session
        && let Ok(client) = bitrefill_client(state)
        && let Ok(remote) = context
            .run_mcp(|tok, is_user| async move {
                if !is_user {
                    return Ok(Vec::new());
                }
                client.list_invoices(&tok, 25).await
            })
            .await
    {
        for item in remote {
            if let Some(&idx) = seen.get(&item.invoice_id) {
                let fresh = map_status(&item.status);
                if !matches!(fresh, BitrefillOrderStatus::Unknown)
                    && local[idx].view.status != fresh
                {
                    local[idx].view.status = fresh;
                    if persisted.contains(&item.invoice_id) {
                        let _ = context.write_order(&local[idx]).await;
                    }
                }
                continue;
            }
            if checked_id(&item.invoice_id).is_err() {
                continue;
            }
            seen.insert(item.invoice_id.clone(), local.len());
            local.push(StoredOrder {
                view: BitrefillOrder {
                    id: item.invoice_id,
                    merchant_id: String::new(),
                    merchant_name: item.merchant_name,
                    currency: item.currency,
                    face_minor: item.face_minor,
                    payment_minor: None,
                    status: map_status(&item.status),
                    invoice: None,
                    txid: None,
                    payment_unknown: false,
                    created_at: item.created_at,
                    expires_at: 0,
                },
                access_token: None,
                is_guest: false,
                payment_link: None,
            });
        }
    }

    local.sort_by_key(|o| std::cmp::Reverse(o.view.created_at));
    let keys: Vec<[u8; 32]> = local
        .iter()
        .filter(|o| o.view.txid.is_none())
        .map(|o| bitrefill_invoice_key(&o.view.id))
        .collect();
    let payments = context.session.invoice_payments(&keys).await;
    let mut views = Vec::with_capacity(local.len());
    for o in local {
        let mut view = o.view;
        let key = bitrefill_invoice_key(&view.id);
        if view.txid.is_none() {
            match &payments {
                Ok(map) => {
                    if let Some(txid) = map.get(&key) {
                        view.txid = Some(txid.clone());
                    }
                    view.payment_unknown = false;
                }
                Err(_) => {
                    view.payment_unknown = true;
                }
            }
        }
        if state.gift_cards.quote_deadline(&key).is_none() {
            view.invoice = None;
            view.expires_at = 0;
        }
        views.push(view);
    }
    Ok(views)
}

fn local_order_auth_mode(stored: &StoredOrder) -> McpAuthMode {
    if stored.is_guest {
        McpAuthMode::GuestOnly
    } else {
        McpAuthMode::UserOnly
    }
}

pub(super) async fn bitrefill_order_details(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
) -> Result<BitrefillOrderDetails, AppError> {
    checked_id(&order_id)?;
    let context = BitrefillContext::open(state, wallet_id).await?;
    let local_stored = context.read_order_by_id(&order_id).await?;
    let auth_mode = local_stored
        .as_ref()
        .map_or(McpAuthMode::UserOnly, local_order_auth_mode);
    let mut stored = local_stored.unwrap_or_else(|| StoredOrder {
        view: BitrefillOrder {
            id: order_id.clone(),
            merchant_id: String::new(),
            merchant_name: "Bitrefill Gift Card".to_owned(),
            currency: "USD".to_owned(),
            face_minor: 0,
            payment_minor: None,
            status: BitrefillOrderStatus::Unknown,
            invoice: None,
            txid: None,
            payment_unknown: false,
            created_at: 0,
            expires_at: 0,
        },
        access_token: None,
        is_guest: false,
        payment_link: None,
    });

    let network = context.session.network().core_network();
    let data = context
        .fetch_invoice_status(
            &order_id,
            stored.access_token.as_deref().map(String::as_str),
            auth_mode,
            network,
        )
        .await?;

    let key = stored.invoice_key();
    let txid = context.session.invoice_payment(key).await?;
    let status = map_status(&data.status);
    let finished = bitrefill_finished(&data.status);
    let mut view = stored.view.clone();
    view.status = status.clone();
    if view.created_at == 0 {
        if let Some(name) = data.merchant_name.as_ref() {
            view.merchant_name = name.clone();
        }
        if let Some(cur) = data.currency.as_ref() {
            view.currency = cur.clone();
        }
        if let Some(face) = data.face_minor {
            view.face_minor = face;
            view.payment_minor = None;
        }
    }
    view.txid = txid;
    view.payment_unknown = false;
    if state.gift_cards.quote_deadline(&key).is_none() {
        view.expires_at = 0;
    }
    let invoice_verifiable = matches!(status, BitrefillOrderStatus::Unpaid)
        && view.expires_at > 0
        && view
            .invoice
            .as_ref()
            .is_some_and(|inv| verify_bitrefill_quote(&data, inv, network).is_ok());
    if stored.view.created_at > 0 {
        let mut changed = false;
        if !matches!(status, BitrefillOrderStatus::Unknown) && stored.view.status != status {
            stored.view.status = status.clone();
            changed = true;
        }
        if view.txid.is_some() && stored.view.txid != view.txid {
            stored.view.txid = view.txid.clone();
            changed = true;
        }
        if (view.expires_at == 0
            || !matches!(
                status,
                BitrefillOrderStatus::Unpaid | BitrefillOrderStatus::Unknown
            ))
            && stored.view.expires_at != 0
        {
            stored.view.expires_at = 0;
            changed = true;
        }
        if changed {
            let _ = context.write_order(&stored).await;
        }
    }
    check_bitrefill_enabled(state, &context.session)?;

    let cards = if matches!(status, BitrefillOrderStatus::Complete) {
        data.cards
            .into_iter()
            .map(|c: InvoiceOrderCard| BitrefillCardSecret {
                code: c.code,
                pin: c.pin,
                claim_host: c
                    .claim_link
                    .as_deref()
                    .and_then(claim_url)
                    .and_then(|u| u.domain().map(str::to_owned)),
                instructions: c.instructions,
            })
            .collect()
    } else {
        Vec::new()
    };

    Ok(BitrefillOrderDetails {
        order: view,
        invoice_verifiable,
        finished,
        cards,
    })
}

pub(super) async fn bitrefill_open_claim(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
    card: u32,
    host: String,
) -> Result<(), AppError> {
    checked_id(&order_id)?;
    let context = BitrefillContext::open(state, wallet_id).await?;
    let matched = context.read_order_by_id(&order_id).await?;
    let access_token = matched
        .as_ref()
        .and_then(|o| o.access_token.as_deref().map(String::as_str));
    let auth_mode = matched
        .as_ref()
        .map_or(McpAuthMode::UserOnly, local_order_auth_mode);
    let network = context.session.network().core_network();
    let data = context
        .fetch_invoice_status(&order_id, access_token, auth_mode, network)
        .await?;
    if !matches!(map_status(&data.status), BitrefillOrderStatus::Complete) {
        return Err(fail("This Bitrefill gift card is not ready to redeem yet."));
    }
    let url = data
        .cards
        .get(card as usize)
        .and_then(|c| c.claim_link.as_deref())
        .and_then(claim_url)
        .filter(|u| u.domain() == Some(host.as_str()))
        .ok_or_else(|| {
            fail("The redemption link changed or is unavailable. Refresh the order.")
        })?;
    check_bitrefill_enabled(state, &context.session)?;
    let open_failed = || fail("Could not open the Bitrefill redemption link.");
    tauri::async_runtime::spawn_blocking(move || open::that_detached(url.as_str()))
        .await
        .map_err(|_| open_failed())?
        .map_err(|_| open_failed())
}

pub(super) async fn bitrefill_delete_order(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
) -> Result<(), AppError> {
    checked_id(&order_id)?;
    let context = BitrefillContext::open(state, wallet_id).await?;
    let stored = context
        .read_order_by_id(&order_id)
        .await?
        .ok_or_else(|| fail("This Bitrefill order is unavailable."))?;
    let key = stored.invoice_key();
    let Some(deletion) = state.sends.reserve_invoice_deletion(key) else {
        return Err(fail(
            "Finish or cancel the active payment before removing this order.",
        ));
    };
    let access_token = stored.access_token.as_deref().cloned();
    let auth_mode = local_order_auth_mode(&stored);
    let network = context.session.network().core_network();
    super::refuse_if_paid(&context.session, key, || async {
        context
            .fetch_invoice_status(&order_id, access_token.as_deref(), auth_mode, network)
            .await
            .is_ok_and(|data| bitrefill_finished(&data.status))
    })
    .await?;
    check_bitrefill_enabled(state, &context.session)?;
    context.delete_order_row(key).await?;
    deletion.commit();
    state.gift_cards.forget_quote(&key);
    state.gift_cards.forget_bitrefill_key(&key);
    Ok(())
}

pub(super) async fn bitrefill_check_before_prepare(
    state: &AppState,
    key: [u8; 32],
    wallet: WalletId,
) -> Result<(String, u64, tokio::time::Instant), AppError> {
    let context = BitrefillContext::open_wallet(state, wallet).await?;
    let stored = context
        .read_order_by_key(key)
        .await?
        .ok_or_else(|| fail("Refresh the Bitrefill order before paying."))?;
    let invoice = stored
        .view
        .invoice
        .as_ref()
        .ok_or_else(|| fail("The Bitrefill invoice is unavailable."))?;
    if context.session.invoice_payment(key).await?.is_some() {
        return Err(fail(
            "A payment was already started for this Bitrefill order.",
        ));
    }
    let network = context.session.network().core_network();
    let data = context
        .fetch_invoice_status(
            &stored.view.id,
            stored.access_token.as_deref().map(String::as_str),
            local_order_auth_mode(&stored),
            network,
        )
        .await?;
    verify_bitrefill_quote(&data, invoice, network)?;
    let deadline = state.gift_cards.open_quote(&key)?;
    check_bitrefill_enabled(state, &context.session)?;
    Ok((invoice.address().to_owned(), invoice.duffs(), deadline))
}

pub(super) async fn bitrefill_draft(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
) -> Result<u64, AppError> {
    checked_id(&order_id)?;
    let context = BitrefillContext::open(state, wallet_id).await?;
    let stored = context
        .read_order_by_id(&order_id)
        .await?
        .ok_or_else(|| fail("This Bitrefill order is unavailable."))?;
    let key = stored.invoice_key();
    let invoice = stored
        .view
        .invoice
        .as_ref()
        .ok_or_else(|| fail("The Bitrefill invoice is unavailable or has expired."))?;
    if state.gift_cards.quote_deadline(&key).is_none() {
        return Err(fail("The Bitrefill invoice is unavailable or has expired."));
    }
    if context.session.invoice_payment(key).await?.is_some() {
        return Err(fail(
            "A payment was already started for this Bitrefill order.",
        ));
    }
    let network = context.session.network().core_network();
    let data = context
        .fetch_invoice_status(
            &order_id,
            stored.access_token.as_deref().map(String::as_str),
            local_order_auth_mode(&stored),
            network,
        )
        .await?;
    verify_bitrefill_quote(&data, invoice, network)?;
    state.gift_cards.open_quote(&key)?;
    check_bitrefill_enabled(state, &context.session)?;
    let draft = context.session.new_tx_draft(context.store.wallet())?;
    let id = state
        .sends
        .insert_send_draft(context.epoch, draft, Some(key))?;
    state
        .gift_cards
        .mark_bitrefill_key(key, |k| state.sends.has_invoice_draft(k));
    Ok(id)
}

pub(super) async fn bitrefill_broadcast(
    state: &AppState,
    order_id: String,
    draft: u64,
    prepared: u64,
) -> Result<super::send::BroadcastOutcome, AppError> {
    checked_id(&order_id)?;
    let key = state
        .sends
        .invoice_key(draft)?
        .ok_or_else(|| fail("This draft belongs to a different payment flow."))?;
    let wallet = state.sends.for_payment(draft, Some(key))?.wallet_id();
    let context = BitrefillContext::open_wallet(state, wallet).await?;
    let stored = context
        .read_order_by_id(&order_id)
        .await?
        .ok_or_else(|| fail("This Bitrefill order is unavailable."))?;
    if stored.invoice_key() != key {
        return Err(fail("This draft belongs to a different payment flow."));
    }
    let invoice = stored
        .view
        .invoice
        .as_ref()
        .ok_or_else(|| fail("The Bitrefill invoice is unavailable."))?;
    let tx = super::send::prepared_of(state, draft, prepared)?;
    let previous = context.session.invoice_payment(key).await?;
    if previous
        .as_deref()
        .is_some_and(|id| id != tx.summary().txid)
    {
        return Err(fail(
            "A payment was already started for this Bitrefill order.",
        ));
    }
    let network = context.session.network().core_network();
    let data = context
        .fetch_invoice_status(
            &order_id,
            stored.access_token.as_deref().map(String::as_str),
            local_order_auth_mode(&stored),
            network,
        )
        .await?;
    verify_bitrefill_quote(&data, invoice, network)?;
    let deadline = state.gift_cards.open_quote(&key)?;
    check_bitrefill_enabled(state, &context.session)?;
    let d = state.sends.for_payment(draft, Some(key))?;
    let tx = super::send::prepared_of(state, draft, prepared)?;
    invoice.verify(&tx.summary().outputs)?;
    Ok(
        super::send::broadcast_before(state, d, tx, prepared, key, deadline)
            .await?
            .into(),
    )
}
