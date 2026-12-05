//! CTX gift card commands: email login, merchant browse, purchase and
//! order tracking.  Separated from the PiggyCards flow; both share the
//! `gift_cards` domain and IPC namespace.

use std::collections::HashMap;
use std::sync::Arc;

use dashcore::hashes::sha256;
use dw_engine::{DashNetwork, NetworkSession, WalletId};
use dw_vault::LockState;
use zeroize::Zeroizing;

use super::ctx::{Ctx, GiftCardResponse, TokenPair};
use super::store::WalletStore;
use super::{
    CtxAccount, CtxMerchant, CtxOrder, CtxOrderDetails, CtxOrderStatus, GiftInvoice,
    INVOICE_WINDOW_SECS, checked_id, fail, logo_cache_dir, now, refuse_if_paid,
};
use crate::error::AppError;
use crate::settings;
use crate::state::{AppState, parse_wallet_id};

const CTX_ACCOUNT: &str = "giftcards.ctx.tokens.";
const CTX_STAGING_ACCOUNT: &str = "giftcards.ctx.staging.tokens.";
const CTX_ORDER: &str = "giftcards.ctx.order.";
const CTX_ACTIVE: &str = "giftcards.ctx.active";
const CTX_STAGING_ACTIVE: &str = "giftcards.ctx.staging.active";
const CTX_ACCOUNT_PURPOSE: &str = "giftcards.ctx.tokens";
const CTX_STAGING_ACCOUNT_PURPOSE: &str = "giftcards.ctx.staging.tokens";
const CTX_ORDER_PURPOSE: &str = "giftcards.ctx.order";

fn ctx_account_prefix(staging: bool) -> &'static str {
    if staging {
        CTX_STAGING_ACCOUNT
    } else {
        CTX_ACCOUNT
    }
}

fn ctx_active_key(staging: bool) -> &'static str {
    if staging {
        CTX_STAGING_ACTIVE
    } else {
        CTX_ACTIVE
    }
}

fn ctx_account_purpose(staging: bool) -> &'static str {
    if staging {
        CTX_STAGING_ACCOUNT_PURPOSE
    } else {
        CTX_ACCOUNT_PURPOSE
    }
}

fn check_ctx_enabled(state: &AppState, session: &Arc<NetworkSession>) -> Result<(), AppError> {
    if !state
        .session_now()
        .is_some_and(|active| Arc::ptr_eq(&active, session))
    {
        return Err(fail("The wallet network changed."));
    }
    let dir_name = session.network().dir_name();
    if !settings::read(&state.data_root)
        .ctx_gift_cards_networks
        .contains(&dir_name)
    {
        return Err(fail(
            "Enable experimental CTX gift cards in Settings first.",
        ));
    }
    if !matches!(
        session.vault().status().state,
        LockState::Unlocked | LockState::Unencrypted
    ) {
        return Err(fail("Unlock the wallet to use CTX gift cards."));
    }
    Ok(())
}

async fn ctx_session(
    state: &AppState,
) -> Result<(Arc<NetworkSession>, u64), AppError> {
    let (session, epoch) = state.session_and_epoch().await?;
    check_ctx_enabled(state, &session)?;
    Ok((session, epoch))
}

fn is_staging(session: &NetworkSession) -> bool {
    !matches!(session.network(), DashNetwork::Mainnet)
}

fn ctx_logos<'a>(state: &'a AppState, session: &NetworkSession) -> &'a super::logo::Logos {
    if is_staging(session) {
        &state.gift_cards.ctx_staging_logos
    } else {
        &state.gift_cards.ctx_logos
    }
}

fn ctx_client<'a>(state: &'a AppState, session: &NetworkSession) -> Result<&'a Ctx, AppError> {
    #[cfg(test)]
    if let Some(injected) = state.gift_cards.ctx_test.get() {
        return injected.as_ref().map_err(Clone::clone);
    }
    if !is_staging(session) {
        state
            .gift_cards
            .ctx
            .get_or_init(|| Ctx::new(false))
            .as_ref()
            .map_err(Clone::clone)
    } else {
        state
            .gift_cards
            .ctx_staging
            .get_or_init(|| Ctx::new(true))
            .as_ref()
            .map_err(Clone::clone)
    }
}

fn ctx_invoice_key(order_id: &str) -> [u8; 32] {
    sha256::Hash::hash(format!("ctx.v1:{order_id}").as_bytes()).to_byte_array()
}

pub(super) struct CtxContext<'a> {
    pub session: Arc<NetworkSession>,
    pub epoch: u64,
    pub store: WalletStore,
    pub state: &'a AppState,
    _guard: tokio::sync::MutexGuard<'a, ()>,
}

impl<'a> CtxContext<'a> {
    pub async fn open(state: &'a AppState, wallet_id: &str) -> Result<Self, AppError> {
        Self::open_wallet(state, parse_wallet_id(wallet_id)?).await
    }

    pub async fn open_wallet(state: &'a AppState, wallet: WalletId) -> Result<Self, AppError> {
        let cards = &state.gift_cards;
        let guard = cards.ctx_serial.lock().await;
        let (session, epoch) = ctx_session(state).await?;
        if session.wallet_info(&wallet).is_err()
            || !session.vault().has_wallet_secret(&wallet.0)
        {
            return Err(fail(
                "Choose a wallet that can send DASH to buy a gift card.",
            ));
        }
        Ok(Self {
            store: WalletStore::new(Arc::clone(&session), wallet),
            session,
            epoch,
            state,
            _guard: guard,
        })
    }

    pub async fn live_access(&self) -> Result<Zeroizing<String>, AppError> {
        let email = self.active_email().await?;
        let cards = &self.state.gift_cards;
        let staging = is_staging(&self.session);
        let wallet = self.store.wallet();
        if let Some(access) = cards.ctx_live_token(staging, wallet, &email) {
            return Ok(access);
        }
        let refresh = self.stored_refresh(&email).await?;
        let ctx = ctx_client(self.state, &self.session)?;
        let pair = ctx.refresh_token(&refresh).await?;
        cards.ctx_keep_token(staging, wallet, email.clone(), &pair);
        self.save_tokens(&email, &pair).await?;
        Ok(pair.access_token.clone())
    }

    async fn active_email(&self) -> Result<String, AppError> {
        let rows = self
            .session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| fail("Could not read CTX account data."))?;
        let active_key = ctx_active_key(is_staging(&self.session));
        for (key, value) in &rows {
            if key == active_key {
                return Ok(value.clone());
            }
        }
        Err(fail("Sign in to CTX first."))
    }

    async fn stored_refresh(&self, email: &str) -> Result<Zeroizing<String>, AppError> {
        let rows = self
            .session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| fail("Could not read CTX account data."))?;
        let staging = is_staging(&self.session);
        let key = format!("{}{}", ctx_account_prefix(staging), email_key(email));
        let purpose = ctx_account_purpose(staging);
        for (k, v) in &rows {
            if *k == key {
                let pair: TokenPair = self.store.open_ctx(purpose, v)?;
                return Ok(pair.refresh_token.clone());
            }
        }
        Err(fail("CTX session expired. Sign in again."))
    }

    pub async fn save_tokens(&self, email: &str, pair: &TokenPair) -> Result<(), AppError> {
        let staging = is_staging(&self.session);
        let key = format!("{}{}", ctx_account_prefix(staging), email_key(email));
        let sealed = self.store.seal_ctx(ctx_account_purpose(staging), pair)?;
        let writes = vec![
            (self.store.wallet(), key, Some(sealed)),
            (
                self.store.wallet(),
                ctx_active_key(staging).to_owned(),
                Some(email.to_owned()),
            ),
        ];
        self.session
            .write_gift_card_rows(writes)
            .await
            .map_err(|_| fail("Could not save CTX tokens."))
    }

    pub async fn read_ctx_orders(&self) -> Result<Vec<CtxStoredOrder>, AppError> {
        let rows = self
            .session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| fail("Could not read CTX orders."))?;
        let mut orders = Vec::new();
        for (key, value) in &rows {
            if key.starts_with(CTX_ORDER)
                && let Ok(order) = self.store.open_ctx::<CtxStoredOrder>(CTX_ORDER_PURPOSE, value)
            {
                orders.push(order);
            }
        }
        orders.sort_by_key(|o| std::cmp::Reverse(o.created_at));
        Ok(orders)
    }

    pub async fn save_ctx_order(&self, order: &CtxStoredOrder) -> Result<(), AppError> {
        let key = format!("{CTX_ORDER}{}", order.view.id);
        let sealed = self.store.seal_ctx(CTX_ORDER_PURPOSE, order)?;
        let writes = vec![(self.store.wallet(), key, Some(sealed))];
        self.session
            .write_gift_card_rows(writes)
            .await
            .map_err(|_| fail("Could not save the CTX order."))
    }
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct CtxStoredOrder {
    pub view: CtxOrder,
    pub email: String,
    pub created_at: u64,
}

impl CtxStoredOrder {
    pub fn invoice_key(&self) -> [u8; 32] {
        ctx_invoice_key(&self.view.id)
    }
}

impl GiftCardResponse {
    fn verify_ctx_quote(
        &self,
        invoice: &GiftInvoice,
        network: dashcore::Network,
    ) -> Result<(), AppError> {
        if !matches!(ctx_order_status(&self.status), CtxOrderStatus::Unpaid) {
            return Err(fail(
                "This CTX order is no longer awaiting payment. Refresh its status.",
            ));
        }
        let uri = self.dash_payment_uri().ok_or_else(|| {
            fail("CTX has not returned a payable invoice. Refresh the order before paying.")
        })?;
        let current = GiftInvoice::parse(uri, network)?;
        if current.address() != invoice.address() || current.duffs() != invoice.duffs() {
            return Err(fail(
                "The CTX invoice changed. Get a new quote before paying.",
            ));
        }
        Ok(())
    }
}

pub(super) async fn ctx_check_before_prepare(
    state: &AppState,
    key: [u8; 32],
    wallet: WalletId,
) -> Result<(String, u64, tokio::time::Instant), AppError> {
    let context = CtxContext::open_wallet(state, wallet).await?;
    let orders = context.read_ctx_orders().await?;
    let stored = orders
        .iter()
        .find(|o| o.invoice_key() == key)
        .ok_or_else(|| fail("Refresh the CTX order before paying."))?;
    let invoice = stored
        .view
        .invoice
        .as_ref()
        .ok_or_else(|| fail("The CTX invoice is unavailable."))?;
    if context.session.invoice_payment(key).await?.is_some() {
        return Err(fail(
            "A payment was already started for this CTX order.",
        ));
    }
    let access = context.live_access().await?;
    let ctx = ctx_client(state, &context.session)?;
    let data = ctx.order_status(&stored.view.id, &access).await?;
    data.verify_ctx_quote(invoice, context.session.network().core_network())?;
    let deadline = state.gift_cards.open_quote(&key)?;
    check_ctx_enabled(state, &context.session)?;
    Ok((invoice.address().to_owned(), invoice.duffs(), deadline))
}

fn email_key(email: &str) -> String {
    sha256::Hash::hash(email.as_bytes()).to_string()
}

fn ctx_order_status(s: &str) -> CtxOrderStatus {
    match s.trim().to_ascii_lowercase().as_str() {
        "unpaid" => CtxOrderStatus::Unpaid,
        "paid" => CtxOrderStatus::Paid,
        "fulfilled" => CtxOrderStatus::Fulfilled,
        "rejected" | "expired" => CtxOrderStatus::Rejected,
        _ => CtxOrderStatus::Unknown,
    }
}

/// Whether CTX has finished with an order: fulfilled or rejected. An
/// expired order may still receive a late payment that needs a refund.
fn ctx_finished(raw: &str) -> bool {
    matches!(raw.trim().to_ascii_lowercase().as_str(), "fulfilled" | "rejected")
}

pub(super) async fn ctx_login(state: &AppState, email: String) -> Result<(), AppError> {
    let (session, _) = ctx_session(state).await?;
    let ctx = ctx_client(state, &session)?;
    ctx.login(&email).await
}

pub(super) async fn ctx_verify(
    state: &AppState,
    wallet_id: &str,
    email: String,
    code: String,
) -> Result<CtxAccount, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    let ctx = ctx_client(state, &context.session)?;
    let pair = ctx.verify_email(&email, &code).await?;
    state
        .gift_cards
        .ctx_keep_token(is_staging(&context.session), context.store.wallet(), email.clone(), &pair);
    context.save_tokens(&email, &pair).await?;
    Ok(CtxAccount::SignedIn {
        email,
    })
}

pub(super) async fn ctx_account_status(
    state: &AppState,
    wallet_id: &str,
) -> Result<CtxAccount, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    match context.active_email().await {
        Ok(email) => {
            if context.live_access().await.is_ok() {
                Ok(CtxAccount::SignedIn { email })
            } else {
                Ok(CtxAccount::CanSignIn { email })
            }
        }
        Err(_) => Ok(CtxAccount::SignedOut),
    }
}

pub(super) async fn ctx_sign_out(
    state: &AppState,
    wallet_id: &str,
) -> Result<CtxAccount, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    let staging = is_staging(&context.session);
    let active = context.active_email().await.ok();
    let writes = vec![(context.store.wallet(), ctx_active_key(staging).to_owned(), None)];
    context
        .session
        .write_gift_card_rows(writes)
        .await
        .map_err(|_| super::store::storage_error())?;
    if let Some(email) = active {
        state
            .gift_cards
            .ctx_forget_token(staging, context.store.wallet(), &email);
    }
    Ok(CtxAccount::SignedOut)
}

pub(super) async fn ctx_sign_in(
    state: &AppState,
    wallet_id: &str,
) -> Result<CtxAccount, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    let email = context.active_email().await?;
    let refresh = context.stored_refresh(&email).await?;
    let ctx = ctx_client(state, &context.session)?;
    let pair = ctx.refresh_token(&refresh).await?;
    state
        .gift_cards
        .ctx_keep_token(is_staging(&context.session), context.store.wallet(), email.clone(), &pair);
    context.save_tokens(&email, &pair).await?;
    Ok(CtxAccount::SignedIn { email })
}

pub(super) async fn ctx_merchants(state: &AppState) -> Result<Vec<CtxMerchant>, AppError> {
    let (session, _) = ctx_session(state).await?;
    let ctx = ctx_client(state, &session)?;
    let raw = ctx.merchants().await?;
    let mut merchants = Vec::with_capacity(raw.len());
    let mut logo_sources = HashMap::new();
    for details in raw {
        let (merchant, logo_url) = details.to_ctx_merchant();
        if let Some(url) = logo_url {
            logo_sources.insert(merchant.id.clone(), url);
        }
        merchants.push(merchant);
    }
    check_ctx_enabled(state, &session)?;
    ctx_logos(state, &session).set_sources(logo_sources).await;
    Ok(merchants)
}

pub(super) async fn ctx_logo(
    state: &AppState,
    merchant_id: String,
) -> Result<Option<String>, AppError> {
    checked_id(&merchant_id)?;
    let (session, _) = ctx_session(state).await?;
    let ctx = ctx_client(state, &session)?;
    let cache_dir = logo_cache_dir(&state.data_root);
    let still_allowed = || check_ctx_enabled(state, &session).is_ok();
    Ok(ctx_logos(state, &session)
        .logo_cached(ctx.client(), &merchant_id, Some(&cache_dir), still_allowed)
        .await)
}

pub(super) async fn ctx_merchant_details(
    state: &AppState,
    wallet_id: &str,
    merchant_id: String,
) -> Result<CtxMerchant, AppError> {
    checked_id(&merchant_id)?;
    let (session, access, ctx) = {
        let context = CtxContext::open(state, wallet_id).await?;
        let access = context.live_access().await?;
        let ctx = ctx_client(state, &context.session)?;
        (Arc::clone(&context.session), access, ctx)
    };
    let _permit = state
        .gift_cards
        .ctx_detail_slots
        .acquire()
        .await
        .map_err(|_| fail("CTX merchant details are unavailable."))?;
    check_ctx_enabled(state, &session)?;
    let details = ctx.merchant(&merchant_id, &access).await?;
    check_ctx_enabled(state, &session)?;
    if !details.enabled {
        return Err(fail("This CTX merchant is currently unavailable."));
    }
    let (merchant, _) = details.to_ctx_merchant();
    Ok(merchant)
}

pub(super) async fn ctx_purchase(
    state: &AppState,
    wallet_id: &str,
    merchant_id: String,
    cents: u32,
) -> Result<CtxOrder, AppError> {
    checked_id(&merchant_id)?;
    if cents == 0 || cents > 250_000 {
        return Err(fail("Choose a valid gift card amount."));
    }
    let context = CtxContext::open(state, wallet_id).await?;
    let access = context.live_access().await?;
    let email = context.active_email().await?;
    let ctx = ctx_client(state, &context.session)?;
    let fiat_amount = f64::from(cents) / 100.0;
    let created = ctx
        .purchase(&access, &merchant_id, fiat_amount, "USD")
        .await?;
    checked_id(&created.id)?;
    let network = context.session.network().core_network();
    let invoice = created
        .dash_payment_uri()
        .and_then(|uri| GiftInvoice::parse(uri, network).ok());
    let merchant_name = created.merchant_name.clone().unwrap_or_default();
    let created_at = now();
    let view = CtxOrder {
        id: created.id.clone(),
        merchant_name,
        cents: Some(cents),
        status: ctx_order_status(&created.status),
        invoice: invoice.clone(),
        txid: None,
        payment_unknown: false,
        created_at,
        expires_at: created_at + INVOICE_WINDOW_SECS,
    };
    let stored = CtxStoredOrder {
        view: view.clone(),
        email,
        created_at,
    };
    context.save_ctx_order(&stored).await?;
    let key = stored.invoice_key();
    state.gift_cards.start_quote(key);
    Ok(view)
}

pub(super) async fn ctx_delete_order(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
) -> Result<(), AppError> {
    checked_id(&order_id)?;
    let context = CtxContext::open(state, wallet_id).await?;
    let orders = context.read_ctx_orders().await?;
    let stored = orders
        .iter()
        .find(|o| o.view.id == order_id)
        .ok_or_else(|| fail("This CTX order is unavailable."))?;
    let key = stored.invoice_key();
    let Some(deletion) = state.sends.reserve_invoice_deletion(key) else {
        return Err(fail(
            "Finish or cancel the active payment before deleting this order.",
        ));
    };
    refuse_if_paid(&context.session, key, || async {
        let Ok(access) = context.live_access().await else {
            return false;
        };
        let Ok(ctx) = ctx_client(state, &context.session) else {
            return false;
        };
        (ctx.order_status(&order_id, &access).await).is_ok_and(|data| ctx_finished(&data.status))
    })
    .await?;
    check_ctx_enabled(state, &context.session)?;
    let writes = vec![(context.store.wallet(), format!("{CTX_ORDER}{order_id}"), None)];
    context
        .session
        .write_gift_card_rows(writes)
        .await
        .map_err(|_| fail("Could not delete the CTX order."))?;
    deletion.commit();
    state.gift_cards.forget_quote(&key);
    state.gift_cards.forget_ctx_key(&key);
    Ok(())
}

pub(super) async fn ctx_order_details(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
) -> Result<CtxOrderDetails, AppError> {
    checked_id(&order_id)?;
    let context = CtxContext::open(state, wallet_id).await?;
    let access = context.live_access().await?;
    let ctx = ctx_client(state, &context.session)?;
    let data = ctx.order_status(&order_id, &access).await?;
    let status = ctx_order_status(&data.status);
    let orders = context.read_ctx_orders().await?;
    let stored = orders.iter().find(|o| o.view.id == order_id);
    let key = ctx_invoice_key(&order_id);
    let payment = context.session.invoice_payment(key).await?;
    let mut view = stored
        .map(|s| s.view.clone())
        .unwrap_or_else(|| CtxOrder {
            id: order_id.clone(),
            merchant_name: data.merchant_name.clone().unwrap_or_default(),
            cents: data
                .payment_fiat_amount
                .and_then(super::ctx::f64_to_exact_cents),
            status: status.clone(),
            invoice: None,
            txid: None,
            payment_unknown: false,
            created_at: 0,
            expires_at: 0,
        });
    view.status = status.clone();
    view.txid = payment;
    view.payment_unknown = false;
    if state.gift_cards.quote_deadline(&key).is_none() {
        view.expires_at = 0;
    }
    let network = context.session.network().core_network();
    let derived_invoice =
        view.invoice.is_none() && matches!(status, CtxOrderStatus::Unpaid) && view.expires_at > 0;
    if derived_invoice {
        view.invoice = data
            .dash_payment_uri()
            .and_then(|uri| GiftInvoice::parse(uri, network).ok());
    }
    let invoice_verifiable = matches!(status, CtxOrderStatus::Unpaid)
        && view
            .invoice
            .as_ref()
            .is_some_and(|inv| data.verify_ctx_quote(inv, network).is_ok());
    if let Some(stored) = stored {
        let mut updated = stored.clone();
        let mut invoice_changed = false;
        if !matches!(status, CtxOrderStatus::Unknown) {
            updated.view.status = status.clone();
        }
        if updated.view.invoice.is_none() && view.invoice.is_some() {
            updated.view.invoice = view.invoice.clone();
            invoice_changed = true;
        }
        if updated.view != stored.view {
            if invoice_changed {
                context.save_ctx_order(&updated).await?;
            } else {
                let _ = context.save_ctx_order(&updated).await;
            }
        }
    }
    check_ctx_enabled(state, &context.session)?;
    let card_number = if matches!(status, CtxOrderStatus::Fulfilled) {
        data.card_number.clone()
    } else {
        None
    };
    let card_pin = if matches!(status, CtxOrderStatus::Fulfilled) {
        data.card_pin.clone()
    } else {
        None
    };
    let redeem_url = if matches!(status, CtxOrderStatus::Fulfilled) {
        data.redeem_url
            .as_deref()
            .and_then(super::claim_url)
            .and_then(|u| u.domain().map(str::to_owned))
    } else {
        None
    };
    Ok(CtxOrderDetails {
        order: view,
        invoice_verifiable,
        finished: ctx_finished(&data.status),
        card_number,
        card_pin,
        redeem_url,
    })
}

pub(super) async fn ctx_open_claim(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
    host: String,
) -> Result<(), AppError> {
    checked_id(&order_id)?;
    let context = CtxContext::open(state, wallet_id).await?;
    let access = context.live_access().await?;
    let ctx = ctx_client(state, &context.session)?;
    let data = ctx.order_status(&order_id, &access).await?;
    if !matches!(ctx_order_status(&data.status), CtxOrderStatus::Fulfilled) {
        return Err(fail("CTX has not completed this gift card."));
    }
    let url = data
        .redeem_url
        .as_deref()
        .and_then(super::claim_url)
        .filter(|url| url.domain() == Some(host.as_str()))
        .ok_or_else(|| {
            fail("The redemption link changed or is unavailable. Refresh the order.")
        })?;
    check_ctx_enabled(state, &context.session)?;
    let open_failed = || fail("Could not open the gift card redemption link.");
    tauri::async_runtime::spawn_blocking(move || open::that_detached(url.as_str()))
        .await
        .map_err(|_| open_failed())?
        .map_err(|_| open_failed())
}

pub(super) async fn ctx_orders(
    state: &AppState,
    wallet_id: &str,
) -> Result<Vec<CtxOrder>, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    let _ = context.live_access().await?;
    let orders = context.read_ctx_orders().await?;
    let keys: Vec<[u8; 32]> = orders
        .iter()
        .filter(|o| o.view.txid.is_none())
        .map(CtxStoredOrder::invoice_key)
        .collect();
    let payments = context.session.invoice_payments(&keys).await;
    let mut views = Vec::with_capacity(orders.len());
    for o in &orders {
        let mut view = o.view.clone();
        let key = o.invoice_key();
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

pub(super) async fn ctx_draft(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
) -> Result<u64, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    let orders = context.read_ctx_orders().await?;
    let stored = orders
        .iter()
        .find(|o| o.view.id == order_id)
        .ok_or_else(|| fail("This CTX order is unavailable."))?;
    let key = stored.invoice_key();
    if state.gift_cards.quote_deadline(&key).is_none() || stored.view.invoice.is_none() {
        return Err(fail("The CTX invoice is unavailable or has expired."));
    }
    if context.session.invoice_payment(key).await?.is_some() {
        return Err(fail(
            "A payment was already started for this CTX order.",
        ));
    }
    check_ctx_enabled(state, &context.session)?;
    let draft = context
        .session
        .new_tx_draft(context.store.wallet())?;
    let id = state
        .sends
        .insert_send_draft(context.epoch, draft, Some(key))?;
    state
        .gift_cards
        .mark_ctx_key(key, |k| state.sends.has_invoice_draft(k));
    Ok(id)
}

pub(super) async fn ctx_broadcast(
    state: &AppState,
    order_id: String,
    draft: u64,
    prepared: u64,
) -> Result<super::send::BroadcastOutcome, AppError> {
    let key = state
        .sends
        .invoice_key(draft)?
        .ok_or_else(|| fail("This draft belongs to a different payment flow."))?;
    let wallet = state.sends.for_payment(draft, Some(key))?.wallet_id();
    let context = CtxContext::open_wallet(state, wallet).await?;
    let orders = context.read_ctx_orders().await?;
    let stored = orders
        .iter()
        .find(|o| o.view.id == order_id)
        .ok_or_else(|| fail("This CTX order is unavailable."))?;
    if stored.invoice_key() != key {
        return Err(fail("This draft belongs to a different payment flow."));
    }
    let invoice = stored
        .view
        .invoice
        .as_ref()
        .ok_or_else(|| fail("The CTX invoice is unavailable."))?;
    let tx = super::send::prepared_of(state, draft, prepared)?;
    let previous = context.session.invoice_payment(key).await?;
    if previous
        .as_deref()
        .is_some_and(|id| id != tx.summary().txid)
    {
        return Err(fail(
            "A payment was already started for this CTX order.",
        ));
    }
    // A retry of the transaction already handed over spends nothing new.
    if previous.is_none() {
        let access = context.live_access().await?;
        let ctx = ctx_client(state, &context.session)?;
        let data = ctx.order_status(&order_id, &access).await?;
        data.verify_ctx_quote(invoice, context.session.network().core_network())?;
        state.gift_cards.open_quote(&key)?;
    }
    check_ctx_enabled(state, &context.session)?;
    let d = state.sends.for_payment(draft, Some(key))?;
    let tx = super::send::prepared_of(state, draft, prepared)?;
    invoice.verify(&tx.summary().outputs)?;
    Ok(
        super::send::broadcast(state, d, tx, prepared, Some(key))
            .await?
            .into(),
    )
}
