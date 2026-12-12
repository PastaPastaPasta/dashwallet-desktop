//! CTX gift card commands: email login, merchant browse, purchase and
//! order tracking.  Separated from the PiggyCards flow; both share the
//! `gift_cards` domain and IPC namespace.

use std::collections::HashMap;
use std::sync::Arc;

use dashcore::hashes::sha256;
use dw_engine::{DashNetwork, NetworkSession, WalletId};
use dw_vault::LockState;
use zeroize::Zeroizing;

use super::ctx::{ACCESS_REFUSED, Ctx, GiftCardResponse, TokenPair};
use super::store::{AccessToken, WalletStore};
use super::{
    CtxAccount, CtxMerchant, CtxOrder, CtxOrderDetails, CtxOrderStatus, GiftInvoice,
    INVOICE_WINDOW_SECS, checked_id, fail, logo_cache_dir, now, refuse_if_paid,
};
use crate::error::AppError;
use crate::settings;
use crate::state::{AppState, parse_wallet_id};

const SESSION: &str = "giftcards.session.ctx";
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

pub(super) fn check_ctx_enabled(
    state: &AppState,
    session: &Arc<NetworkSession>,
) -> Result<(), AppError> {
    super::check_session(state, session)?;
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

#[derive(serde::Serialize, serde::Deserialize)]
struct StoredSession {
    email: String,
    refresh: Zeroizing<String>,
    access: Option<AccessToken>,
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

    async fn signed_in_session(&self) -> Result<StoredSession, AppError> {
        self.read_session()
            .await?
            .ok_or_else(|| fail("Sign in to CTX first."))
    }

    async fn resume(&self, saved: &StoredSession) -> Result<Zeroizing<String>, AppError> {
        if let Some(access) = saved.access.as_ref().and_then(AccessToken::live) {
            return Ok(access);
        }
        let ctx = ctx_client(self.state, &self.session)?;
        let pair = ctx.refresh_token(&saved.refresh).await?;
        self.save_tokens(&saved.email, &pair).await?;
        Ok(pair.access_token)
    }

    async fn with_access<T, F, Fut>(&self, mut request: F) -> Result<T, AppError>
    where
        F: FnMut(Zeroizing<String>) -> Fut,
        Fut: std::future::Future<Output = Result<T, AppError>>,
    {
        let saved = self.signed_in_session().await?;
        let access = self.resume(&saved).await?;
        let result = request(access.clone()).await;
        if result.as_ref().is_err_and(|error| error.message == ACCESS_REFUSED) {
            return self.retry_rejected(&saved.email, &access, request).await;
        }
        result
    }

    async fn retry_rejected<T, F, Fut>(
        &self,
        email: &str,
        rejected: &str,
        mut request: F,
    ) -> Result<T, AppError>
    where
        F: FnMut(Zeroizing<String>) -> Fut,
        Fut: std::future::Future<Output = Result<T, AppError>>,
    {
        let saved = self.invalidate_access(email, rejected).await?;
        let access = self.resume(&saved).await.map_err(|_| fail(ACCESS_REFUSED))?;
        let result = request(access.clone()).await;
        if result.as_ref().is_err_and(|error| error.message == ACCESS_REFUSED) {
            self.invalidate_access(email, &access).await?;
        }
        result
    }

    async fn invalidate_access(&self, email: &str, rejected: &str) -> Result<StoredSession, AppError> {
        let mut saved = self.read_session().await?
            .filter(|saved| saved.email == email)
            .ok_or_else(|| fail(ACCESS_REFUSED))?;
        if saved.access.as_ref().is_some_and(|access| access.value.as_str() == rejected) {
            saved.access = None;
            self.write_session(Some(&saved)).await?;
        }
        Ok(saved)
    }

    async fn order_status(&self, order_id: &str) -> Result<GiftCardResponse, AppError> {
        let ctx = ctx_client(self.state, &self.session)?;
        self.with_access(|access| async move { ctx.order_status(order_id, &access).await })
            .await
    }

    async fn active_email(&self) -> Result<String, AppError> {
        self.read_session()
            .await?
            .map(|saved| saved.email)
            .ok_or_else(|| fail("Sign in to CTX first."))
    }

    async fn read_session(&self) -> Result<Option<StoredSession>, AppError> {
        let rows = self
            .session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| super::store::storage_error())?;
        if let Some((_, sealed)) = rows.iter().find(|(key, _)| key == SESSION) {
            let saved = self.store.open_session(SESSION, sealed)?;
            if saved.is_none() {
                self.write_session(None).await?;
            }
            return Ok(saved);
        }

        let staging = is_staging(&self.session);
        let Some((_, email)) = rows.iter().find(|(key, _)| key == ctx_active_key(staging)) else {
            return Ok(None);
        };
        let key = format!("{}{}", ctx_account_prefix(staging), email_key(email));
        let Some((_, sealed)) = rows.iter().find(|(k, _)| *k == key) else {
            self.write_session(None).await?;
            return Ok(None);
        };
        let Some(pair): Option<TokenPair> = self
            .store
            .open_legacy_session(ctx_account_purpose(staging), sealed)?
        else {
            self.write_session(None).await?;
            return Ok(None);
        };
        let saved = StoredSession {
            email: email.clone(),
            refresh: pair.refresh_token,
            access: None,
        };
        self.write_session(Some(&saved)).await?;
        Ok(Some(saved))
    }

    async fn write_session(&self, saved: Option<&StoredSession>) -> Result<(), AppError> {
        let wallet = self.store.wallet();
        let rows = self
            .session
            .gift_card_rows(wallet)
            .await
            .map_err(|_| super::store::storage_error())?;
        let staging = is_staging(&self.session);
        let mut writes: Vec<_> = rows
            .into_iter()
            .filter(|(key, _)| {
                key == ctx_active_key(staging) || key.starts_with(ctx_account_prefix(staging))
            })
            .map(|(key, _)| (wallet, key, None))
            .collect();
        let sealed = saved
            .map(|saved| self.store.seal_session(SESSION, saved))
            .transpose()?;
        writes.push((wallet, SESSION.to_owned(), sealed));
        self.session
            .write_gift_card_rows(writes)
            .await
            .map_err(|_| super::store::storage_error())
    }

    pub async fn save_tokens(&self, email: &str, pair: &TokenPair) -> Result<(), AppError> {
        self.write_session(Some(&StoredSession {
            email: email.to_owned(),
            refresh: pair.refresh_token.clone(),
            access: Some(AccessToken::new(pair.access_token.clone(), 3600, 30)),
        }))
        .await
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
    let data = context.order_status(&stored.view.id).await?;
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
    let Some(saved) = context.read_session().await? else {
        return Ok(CtxAccount::SignedOut);
    };
    if context.resume(&saved).await.is_ok() {
        Ok(CtxAccount::SignedIn { email: saved.email })
    } else {
        Ok(CtxAccount::CanSignIn { email: saved.email })
    }
}

pub(super) async fn ctx_sign_out(
    state: &AppState,
    wallet_id: &str,
) -> Result<CtxAccount, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    context.write_session(None).await?;
    Ok(CtxAccount::SignedOut)
}

pub(super) async fn ctx_sign_in(
    state: &AppState,
    wallet_id: &str,
) -> Result<CtxAccount, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    let saved = context
        .read_session()
        .await?
        .ok_or_else(|| fail("Sign in to CTX first."))?;
    context.resume(&saved).await?;
    Ok(CtxAccount::SignedIn { email: saved.email })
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
    let (session, email, access, ctx) = {
        let context = CtxContext::open(state, wallet_id).await?;
        let saved = context.signed_in_session().await?;
        let access = context.resume(&saved).await?;
        let ctx = ctx_client(state, &context.session)?;
        (Arc::clone(&context.session), saved.email, access, ctx)
    };
    let _permit = state
        .gift_cards
        .ctx_detail_slots
        .acquire()
        .await
        .map_err(|_| fail("CTX merchant details are unavailable."))?;
    check_ctx_enabled(state, &session)?;
    let merchant_id = merchant_id.as_str();
    let details = match ctx.merchant(merchant_id, &access).await {
        Err(error) if error.message == ACCESS_REFUSED => {
            let context = CtxContext::open(state, wallet_id).await?;
            check_ctx_enabled(state, &session)?;
            context.retry_rejected(&email, &access, |access| async move {
                ctx.merchant(merchant_id, &access).await
            }).await?
        }
        result => result?,
    };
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
    let email = context.active_email().await?;
    let ctx = ctx_client(state, &context.session)?;
    let fiat_amount = f64::from(cents) / 100.0;
    let merchant_id = merchant_id.as_str();
    let created = context
        .with_access(|access| async move { ctx.purchase(&access, merchant_id, fiat_amount, "USD").await })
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
        context.order_status(&order_id)
            .await.is_ok_and(|data| ctx_finished(&data.status))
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
    let data = context.order_status(&order_id).await?;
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
    if let Some(stored) = stored
        && matches!(status, CtxOrderStatus::Unpaid)
        && view.txid.is_none()
        && stored.view.created_at > 0
    {
        state.gift_cards.resume_quote(key, stored.view.expires_at);
    }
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
    let invoice_problem = (matches!(status, CtxOrderStatus::Unpaid)
        && !invoice_verifiable
        && view.txid.is_none()
        && view.expires_at > 0)
        .then(|| ctx_invoice_problem(&data, view.invoice.as_ref(), network))
        .flatten();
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
    let fulfilled = matches!(status, CtxOrderStatus::Fulfilled);
    let barcode = match (fulfilled, data.barcode_type.as_deref(), data.barcode_content.as_deref()) {
        (true, kind, Some(content)) => super::GiftBarcode::new(kind.unwrap_or(""), content),
        _ => None,
    };
    let extras = (data.redeem_url_challenge.filter(|_| fulfilled))
        .map(|value| super::GiftCardField { label: "Redeem page challenge".to_owned(), value: value.trim().to_owned() })
        .filter(|f| !f.value.is_empty())
        .into_iter()
        .collect();
    Ok(CtxOrderDetails {
        order: view,
        invoice_verifiable,
        finished: ctx_finished(&data.status),
        card_number,
        card_pin,
        redeem_url,
        barcode,
        extras,
        invoice_problem,
    })
}

/// Why CTX's answer gives no payable invoice matching the one shown.
fn ctx_invoice_problem(
    data: &GiftCardResponse,
    shown: Option<&GiftInvoice>,
    network: dashcore::Network,
) -> Option<super::CtxInvoiceProblem> {
    use super::CtxInvoiceProblem as Problem;
    let Some(uri) = data.dash_payment_uri() else {
        return Some(Problem::NoInvoice);
    };
    let Ok(current) = GiftInvoice::parse(uri, network) else {
        return Some(Problem::Unreadable);
    };
    shown
        .filter(|inv| inv.address() != current.address() || inv.duffs() != current.duffs())
        .map(|_| Problem::Changed)
}

pub(super) async fn ctx_open_claim(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
    host: String,
) -> Result<(), AppError> {
    checked_id(&order_id)?;
    let context = CtxContext::open(state, wallet_id).await?;
    let data = context.order_status(&order_id).await?;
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
    tauri::async_runtime::spawn_blocking(move || crate::shell::open_detached(url.as_str()))
        .await
        .map_err(|_| open_failed())?
        .map_err(|_| open_failed())
}

pub(super) async fn ctx_orders(
    state: &AppState,
    wallet_id: &str,
) -> Result<Vec<CtxOrder>, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    context.resume(&context.signed_in_session().await?).await?;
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
        if view.txid.is_none()
            && !view.payment_unknown
            && matches!(view.status, CtxOrderStatus::Unpaid)
            && view.created_at > 0
        {
            state.gift_cards.resume_quote(key, view.expires_at);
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
    draft.keep_out_of_address_book();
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
        let data = context.order_status(&order_id).await?;
        data.verify_ctx_quote(invoice, context.session.network().core_network())?;
    }
    let deadline = state
        .gift_cards
        .first_dispatch_deadline(&key, previous.as_deref())?;
    check_ctx_enabled(state, &context.session)?;
    let d = state.sends.for_payment(draft, Some(key))?;
    let tx = super::send::prepared_of(state, draft, prepared)?;
    invoice.verify(&tx.summary().outputs)?;
    let outcome = match deadline {
        Some(deadline) => {
            super::send::broadcast_before(state, d, tx, prepared, key, deadline).await?
        }
        None => super::send::broadcast(state, d, tx, prepared, Some(key)).await?,
    };
    Ok(outcome.into())
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::thread;

    use reqwest::Url;
    use serde_json::json;
    use zeroize::Zeroizing;

    use super::*;
    use crate::ipc_tests::Demo;

    const EMAIL: &str = "buyer@example.com";
    /// A regtest address, for the demo session's network.
    const REGTEST_ADDR: &str = "yMsgnH1xKGa85n4bq2imrZbG2KgrmGttAV";
    const ORDER: &str = "order-1";

    const ADDR: &str = "Xs6DNcUzKPYSvDDxpwFdDpGk4kNqhnUQ1T";
    const URI: &str = "dash:Xs6DNcUzKPYSvDDxpwFdDpGk4kNqhnUQ1T?amount=0.12345678";

    fn make_response(status: &str, uri: Option<&str>) -> GiftCardResponse {
        let mut payment_urls = HashMap::new();
        if let Some(u) = uri {
            payment_urls.insert("DASH.DASH".to_owned(), u.to_owned());
        }
        GiftCardResponse {
            id: "order-1".into(),
            status: status.into(),
            payment_urls,
            merchant_name: Some("Test".into()),
            card_number: None,
            card_pin: None,
            barcode_type: None,
            barcode_content: None,
            redeem_url_challenge: None,
            redeem_url: None,
            payment_fiat_amount: Some(25.0),
        }
    }

    fn make_invoice() -> GiftInvoice {
        GiftInvoice::parse(URI, dashcore::Network::Mainnet).unwrap()
    }

    #[test]
    fn verify_ctx_quote_accepts_matching_unpaid_order() {
        let resp = make_response("unpaid", Some(URI));
        let invoice = make_invoice();
        assert!(resp.verify_ctx_quote(&invoice, dashcore::Network::Mainnet).is_ok());
    }

    #[test]
    fn verify_ctx_quote_rejects_paid_order() {
        let resp = make_response("paid", Some(URI));
        let invoice = make_invoice();
        let err = resp.verify_ctx_quote(&invoice, dashcore::Network::Mainnet).unwrap_err();
        assert!(
            err.message.contains("no longer awaiting"),
            "expected status rejection, got: {}", err.message
        );
    }

    #[test]
    fn verify_ctx_quote_rejects_fulfilled_order() {
        let resp = make_response("fulfilled", Some(URI));
        let invoice = make_invoice();
        assert!(resp.verify_ctx_quote(&invoice, dashcore::Network::Mainnet).is_err());
    }

    #[test]
    fn verify_ctx_quote_rejects_missing_payment_uri() {
        let resp = make_response("unpaid", None);
        let invoice = make_invoice();
        let err = resp.verify_ctx_quote(&invoice, dashcore::Network::Mainnet).unwrap_err();
        assert!(
            err.message.contains("not returned a payable"),
            "expected missing URI error, got: {}", err.message
        );
    }

    #[test]
    fn verify_ctx_quote_rejects_changed_address() {
        let different_uri = "dash:XwnLY9Tf7Zsef8gMGL2fhWA9ZmMjt4KPwg?amount=0.12345678";
        let resp = make_response("unpaid", Some(different_uri));
        let invoice = make_invoice();
        let err = resp.verify_ctx_quote(&invoice, dashcore::Network::Mainnet).unwrap_err();
        assert!(
            err.message.contains("invoice changed"),
            "expected address mismatch, got: {}", err.message
        );
    }

    #[test]
    fn verify_ctx_quote_rejects_changed_amount() {
        let different_amount =
            format!("dash:{ADDR}?amount=0.99999999");
        let resp = make_response("unpaid", Some(&different_amount));
        let invoice = make_invoice();
        let err = resp.verify_ctx_quote(&invoice, dashcore::Network::Mainnet).unwrap_err();
        assert!(
            err.message.contains("invoice changed"),
            "expected amount mismatch, got: {}", err.message
        );
    }

    #[test]
    fn verify_ctx_quote_checks_the_session_network() {
        let resp = make_response("unpaid", Some(URI));
        let invoice = make_invoice();
        assert!(resp.verify_ctx_quote(&invoice, dashcore::Network::Testnet).is_err());
    }

    #[test]
    fn ctx_draft_keys_are_remembered() {
        let cards = super::super::GiftCards::default();
        let key = ctx_invoice_key("order-1");
        assert!(!cards.is_ctx_key(&key));
        cards.mark_ctx_key(key, |_| false);
        assert!(cards.is_ctx_key(&key));
        assert!(!cards.is_ctx_key(&ctx_invoice_key("order-2")));
    }

    #[test]
    fn verify_ctx_quote_reads_the_status_regardless_of_case_and_spacing() {
        let invoice = make_invoice();
        for status in ["Unpaid", " UNPAID ", "unpaid\n"] {
            let resp = make_response(status, Some(URI));
            assert!(
                resp.verify_ctx_quote(&invoice, dashcore::Network::Mainnet)
                    .is_ok(),
                "{status:?}"
            );
        }
        for status in ["Paid", " paid", "unpaid-later", ""] {
            let resp = make_response(status, Some(URI));
            assert!(
                resp.verify_ctx_quote(&invoice, dashcore::Network::Mainnet)
                    .is_err(),
                "{status:?}"
            );
        }
        assert!(matches!(ctx_order_status(" Fulfilled"), CtxOrderStatus::Fulfilled));
    }

    #[test]
    fn marking_a_ctx_key_forgets_keys_whose_quote_closed() {
        let cards = super::super::GiftCards::default();
        let (closed, open) = (ctx_invoice_key("old"), ctx_invoice_key("new"));
        cards.quotes().insert(closed, tokio::time::Instant::now());
        cards.mark_ctx_key(closed, |_| false);
        cards.start_quote(open);
        cards.mark_ctx_key(open, |_| false);
        assert!(!cards.is_ctx_key(&closed));
        assert!(cards.is_ctx_key(&open));
        cards.mark_ctx_key(closed, |_| false);
        cards.mark_ctx_key(open, |k| *k == closed);
        assert!(cards.is_ctx_key(&closed), "a key still in use is kept");
    }

    /// Serves `responses` in order, one connection each, and returns the
    /// request lines it saw.
    fn mock_ctx(responses: Vec<&'static str>) -> (Url, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let server = thread::spawn(move || {
            let mut seen = Vec::new();
            for body in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                seen.push(line.trim_end().to_owned());
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    if header.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap();
                    }
                }
                let mut request_body = vec![0; length];
                reader.read_exact(&mut request_body).unwrap();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
            seen
        });
        (url, server)
    }

    fn order_json(status: &str, uri: &str) -> String {
        json!({ "id": ORDER, "status": status, "paymentUrls": { "DASH.DASH": uri } }).to_string()
    }

    /// A wallet with CTX enabled on its network, signed in to CTX and
    /// holding one unpaid order with an open quote.
    fn ctx_wallet(base: Url) -> (Demo, WalletId, [u8; 32]) {
        let demo = Demo::new();
        demo.open();
        demo.ok("create_vault", json!({ "passphrase": null }));
        let created = demo.ok("create_wallet", json!({ "wordCount": 12 }));
        let wallet: WalletId = created["walletId"].as_str().unwrap().parse().unwrap();
        let state = demo.state();
        assert!(state.gift_cards.ctx_test.set(Ctx::at(base)).is_ok());
        let key = tauri::async_runtime::block_on(async {
            let (session, _) = state.session_and_epoch().await.unwrap();
            let mut ui = settings::read(&state.data_root);
            ui.ctx_gift_cards_networks.push(session.network().dir_name());
            settings::write(&state.data_root, &ui).unwrap();
            let context = CtxContext::open_wallet(&state, wallet).await.unwrap();
            let pair = TokenPair {
                access_token: Zeroizing::new("access".into()),
                refresh_token: Zeroizing::new("refresh".into()),
            };
            context.save_tokens(EMAIL, &pair).await.unwrap();
            let network = session.network().core_network();
            let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
            let stored = CtxStoredOrder {
                view: CtxOrder {
                    id: ORDER.into(),
                    merchant_name: "Fixture".into(),
                    cents: Some(2500),
                    status: CtxOrderStatus::Unpaid,
                    invoice: Some(GiftInvoice::parse(&uri, network).unwrap()),
                    txid: None,
                    payment_unknown: false,
                    created_at: 1,
                    expires_at: 121,
                },
                email: EMAIL.into(),
                created_at: 1,
            };
            context.save_ctx_order(&stored).await.unwrap();
            stored.invoice_key()
        });
        state.gift_cards.start_quote(key);
        (demo, wallet, key)
    }

    #[test]
    fn a_ctx_prepare_rereads_the_order_and_refuses_unless_ctx_awaits_that_payment() {
        let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
        let bodies: Vec<&'static str> = vec![
            order_json("unpaid", &uri).leak(),
            order_json("paid", &uri).leak(),
            order_json("unpaid", &format!("dash:{REGTEST_ADDR}?amount=0.2")).leak(),
            order_json("unpaid", &uri).leak(),
        ];
        let (base, server) = mock_ctx(bodies);
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        let prepare = || {
            let draft = tauri::async_runtime::block_on(ctx_draft(
                &state,
                &wallet.to_string(),
                ORDER.into(),
            ))
            .unwrap();
            tauri::async_runtime::block_on(super::super::check_before_prepare(&state, draft))
        };
        let (address, duffs, _) = prepare().unwrap().expect("a CTX draft is checked");
        assert_eq!((address.as_str(), duffs), (REGTEST_ADDR, 12_345_678));
        let paid = prepare().err().unwrap();
        assert!(paid.message.contains("no longer awaiting"), "{}", paid.message);
        let changed = prepare().err().unwrap();
        assert!(changed.message.contains("invoice changed"), "{}", changed.message);
        let draft = tauri::async_runtime::block_on(ctx_draft(&state, &wallet.to_string(), ORDER.into()))
            .unwrap();
        state.gift_cards.quotes().insert(key, tokio::time::Instant::now());
        let expired = tauri::async_runtime::block_on(super::super::check_before_prepare(&state, draft))
            .err()
            .unwrap();
        assert!(expired.message.contains("quote expired"), "{}", expired.message);
        let seen = server.join().unwrap();
        assert_eq!(seen, vec![format!("GET /gift-cards/{ORDER} HTTP/1.1"); 4]);
    }

    #[test]
    fn only_a_ctx_draft_key_reaches_the_ctx_check() {
        let (base, _server) = mock_ctx(Vec::new());
        let (demo, wallet, _) = ctx_wallet(base);
        let state = demo.state();
        let (session, epoch) =
            tauri::async_runtime::block_on(state.session_and_epoch()).unwrap();
        let untagged = ctx_invoice_key("not-a-ctx-draft");
        let draft = state
            .sends
            .insert_send_draft(epoch, session.new_tx_draft(wallet).unwrap(), Some(untagged))
            .unwrap();
        let err = tauri::async_runtime::block_on(super::super::check_before_prepare(&state, draft))
            .err()
            .unwrap();
        assert!(!err.message.contains("CTX"), "reached the CTX check: {}", err.message);
        state.gift_cards.mark_ctx_key(untagged, |_| false);
        let err = tauri::async_runtime::block_on(super::super::check_before_prepare(&state, draft))
            .err()
            .unwrap();
        assert!(err.message.contains("CTX"), "skipped the CTX check: {}", err.message);
    }

    #[test]
    fn an_open_ctx_draft_keeps_its_key_after_the_quote_closes() {
        let (base, _server) = mock_ctx(Vec::new());
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        let draft = tauri::async_runtime::block_on(ctx_draft(&state, &wallet.to_string(), ORDER.into()))
            .unwrap();
        state.gift_cards.quotes().insert(key, tokio::time::Instant::now());
        let later = ctx_invoice_key("order-2");
        state.gift_cards.start_quote(later);
        state
            .gift_cards
            .mark_ctx_key(later, |k| state.sends.has_invoice_draft(k));
        assert!(state.gift_cards.is_ctx_key(&key), "an open draft keeps its key");
        assert!(state.sends.close_draft(draft));
        state
            .gift_cards
            .mark_ctx_key(later, |k| state.sends.has_invoice_draft(k));
        assert!(!state.gift_cards.is_ctx_key(&key));
    }

    #[test]
    fn ctx_invoice_key_is_deterministic() {
        let k1 = ctx_invoice_key("order-abc");
        let k2 = ctx_invoice_key("order-abc");
        assert_eq!(k1, k2);
        let k3 = ctx_invoice_key("order-xyz");
        assert_ne!(k1, k3);
    }

    const PAID_TXID: &str = "abababababababababababababababababababababababababababababababab";

    fn record_payment(demo: &Demo, key: [u8; 32]) {
        let (session, _) = tauri::async_runtime::block_on(demo.state().session_and_epoch()).unwrap();
        dw_engine::test_support::bind_invoice_payment(&session, key, PAID_TXID);
    }

    /// A paid order with no card yet, then one whose broadcast outcome is
    /// unknown (CTX still unpaid, a txid recorded), stay; once CTX reports
    /// it fulfilled the order can go.
    #[test]
    fn a_ctx_order_with_a_recorded_payment_stays_until_it_is_finished() {
        let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
        let (base, server) = mock_ctx(vec![
            order_json("paid", &uri).leak(),
            order_json("unpaid", &uri).leak(),
            order_json("fulfilled", &uri).leak(),
        ]);
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        record_payment(&demo, key);
        let delete = || tauri::async_runtime::block_on(ctx_delete_order(&state, &wallet.to_string(), ORDER.into()));
        for case in ["paid, no card yet", "outcome unknown"] {
            let err = delete().unwrap_err();
            assert!(err.message.contains("payment was recorded"), "{case}: {}", err.message);
            let orders = tauri::async_runtime::block_on(ctx_orders(&state, &wallet.to_string())).unwrap();
            assert_eq!(orders.len(), 1, "{case}");
        }
        delete().unwrap();
        let orders = tauri::async_runtime::block_on(ctx_orders(&state, &wallet.to_string())).unwrap();
        assert!(orders.is_empty());
        assert_eq!(server.join().unwrap(), vec![format!("GET /gift-cards/{ORDER} HTTP/1.1"); 3]);
    }

    #[test]
    fn a_paid_ctx_order_stays_when_ctx_cannot_be_reached() {
        let (base, _server) = mock_ctx(Vec::new());
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        record_payment(&demo, key);
        let err = tauri::async_runtime::block_on(ctx_delete_order(&state, &wallet.to_string(), ORDER.into()))
            .unwrap_err();
        assert!(err.message.contains("payment was recorded"), "{}", err.message);
    }

    #[test]
    fn a_paid_ctx_order_lists_as_paid_after_its_quote_closes() {
        let (base, _server) = mock_ctx(Vec::new());
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        record_payment(&demo, key);
        state.gift_cards.quotes().insert(key, tokio::time::Instant::now());
        let orders = tauri::async_runtime::block_on(ctx_orders(&state, &wallet.to_string())).unwrap();
        assert_eq!(orders[0].txid.as_deref(), Some(PAID_TXID));
        assert!(matches!(orders[0].status, CtxOrderStatus::Unpaid));
    }

    #[test]
    fn a_ctx_orders_latest_status_reaches_the_list() {
        let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
        let (base, server) = mock_ctx(vec![order_json("fulfilled", &uri).leak()]);
        let (demo, wallet, _) = ctx_wallet(base);
        let state = demo.state();
        let details =
            tauri::async_runtime::block_on(ctx_order_details(&state, &wallet.to_string(), ORDER.into())).unwrap();
        assert!(matches!(details.order.status, CtxOrderStatus::Fulfilled));
        let orders = tauri::async_runtime::block_on(ctx_orders(&state, &wallet.to_string())).unwrap();
        assert!(matches!(orders[0].status, CtxOrderStatus::Fulfilled));
        server.join().unwrap();
    }

    #[test]
    fn deleting_a_ctx_order_removes_it_and_respects_active_prepares() {
        let (base, _server) = mock_ctx(Vec::new());
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        let draft = tauri::async_runtime::block_on(ctx_draft(
            &state,
            &wallet.to_string(),
            ORDER.into(),
        ))
        .unwrap();
        let slot = state.sends.reserve_prepared(draft).unwrap();
        let busy = tauri::async_runtime::block_on(ctx_delete_order(
            &state,
            &wallet.to_string(),
            ORDER.into(),
        ))
        .unwrap_err();
        assert!(busy.message.contains("active payment"), "{}", busy.message);
        drop(slot);
        let deleting = state.sends.reserve_invoice_deletion(key).unwrap();
        let again = tauri::async_runtime::block_on(ctx_delete_order(&state, &wallet.to_string(), ORDER.into()))
            .unwrap_err();
        assert!(again.message.contains("active payment"), "{}", again.message);
        let blocked = state.sends.reserve_prepared(draft).err().unwrap();
        assert!(blocked.message.contains("being deleted"), "{}", blocked.message);
        drop(deleting);
        assert!(state.sends.has_invoice_draft(&key), "an abandoned deletion keeps the draft");
        tauri::async_runtime::block_on(ctx_delete_order(
            &state,
            &wallet.to_string(),
            ORDER.into(),
        ))
        .unwrap();
        assert!(!state.sends.has_invoice_draft(&key));
        assert!(state.gift_cards.quote_deadline(&key).is_none());
        assert!(!state.gift_cards.is_ctx_key(&key));
        let remaining = tauri::async_runtime::block_on(ctx_orders(&state, &wallet.to_string())).unwrap();
        assert!(remaining.is_empty());
        let missing = tauri::async_runtime::block_on(ctx_delete_order(
            &state,
            &wallet.to_string(),
            ORDER.into(),
        ))
        .unwrap_err();
        assert!(missing.message.contains("unavailable"), "{}", missing.message);
    }

    #[test]
    fn staging_ignores_legacy_production_ctx_tokens() {
        let demo = Demo::new();
        demo.open();
        demo.ok("create_vault", json!({ "passphrase": null }));
        let created = demo.ok("create_wallet", json!({ "wordCount": 12 }));
        let wallet: WalletId = created["walletId"].as_str().unwrap().parse().unwrap();
        let state = demo.state();
        let (base, _server) = mock_ctx(Vec::new());
        assert!(state.gift_cards.ctx_test.set(Ctx::at(base)).is_ok());
        tauri::async_runtime::block_on(async {
            let (session, _) = state.session_and_epoch().await.unwrap();
            assert!(is_staging(&session));
            let mut ui = settings::read(&state.data_root);
            ui.ctx_gift_cards_networks.push(session.network().dir_name());
            settings::write(&state.data_root, &ui).unwrap();
            let store = WalletStore::new(Arc::clone(&session), wallet);
            let legacy_pair = TokenPair {
                access_token: Zeroizing::new("prod-access".into()),
                refresh_token: Zeroizing::new("prod-refresh".into()),
            };
            let sealed = store.seal_ctx(CTX_ACCOUNT_PURPOSE, &legacy_pair).unwrap();
            session
                .write_gift_card_rows(vec![
                    (wallet, format!("{CTX_ACCOUNT}{}", email_key(EMAIL)), Some(sealed)),
                    (wallet, CTX_ACTIVE.to_owned(), Some(EMAIL.to_owned())),
                ])
                .await
                .unwrap();

            let account = ctx_account_status(&state, &wallet.to_string()).await.unwrap();
            assert!(matches!(account, CtxAccount::SignedOut));
            let Err(err) = ctx_sign_in(&state, &wallet.to_string()).await else {
                panic!("staging must not sign in using legacy production CTX tokens");
            };
            assert!(err.message.contains("Sign in to CTX first"), "{}", err.message);
        });
    }

    #[test]
    fn ctx_order_details_marks_omitted_payment_uri_unverifiable() {
        let missing_uri = json!({ "id": ORDER, "status": "unpaid" }).to_string().leak();
        let (base, server) = mock_ctx(vec![missing_uri]);
        let (demo, wallet, _) = ctx_wallet(base);
        let state = demo.state();
        let details = tauri::async_runtime::block_on(ctx_order_details(
            &state,
            &wallet.to_string(),
            ORDER.into(),
        ))
        .unwrap();
        assert!(details.order.invoice.is_some());
        assert!(!details.invoice_verifiable);
        server.join().unwrap();
    }

    /// The order view takes "finished" from the same rule as delete, so a
    /// paid order CTX marks expired keeps polling and offers no Delete.
    #[test]
    fn ctx_order_details_report_an_expired_order_unfinished() {
        let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
        let (base, server) = mock_ctx(vec![
            order_json("expired", &uri).leak(),
            order_json("rejected", &uri).leak(),
            order_json("fulfilled", &uri).leak(),
        ]);
        let (demo, wallet, _) = ctx_wallet(base);
        let state = demo.state();
        let details = || {
            tauri::async_runtime::block_on(ctx_order_details(&state, &wallet.to_string(), ORDER.into())).unwrap()
        };
        let expired = details();
        assert!(matches!(expired.order.status, CtxOrderStatus::Rejected));
        assert!(!expired.finished);
        assert!(details().finished, "rejected");
        assert!(details().finished, "fulfilled");
        server.join().unwrap();
    }

    #[test]
    fn mismatched_ctx_order_id_cannot_authorize_paid_deletion() {
        let wrong_id = json!({ "id": "other-ctx-order", "status": "fulfilled" })
            .to_string()
            .leak();
        let (base, server) = mock_ctx(vec![wrong_id]);
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        record_payment(&demo, key);
        let err = tauri::async_runtime::block_on(ctx_delete_order(
            &state,
            &wallet.to_string(),
            ORDER.into(),
        ))
        .unwrap_err();
        assert!(err.message.contains("payment was recorded"), "{}", err.message);
        server.join().unwrap();
    }

    /// CTX may still receive a late payment for an order it marked
    /// expired, and the order id is what a refund claim needs.
    #[test]
    fn a_paid_ctx_order_that_ctx_marks_expired_stays() {
        let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
        let (base, server) = mock_ctx(vec![
            order_json("expired", &uri).leak(),
            order_json("rejected", &uri).leak(),
        ]);
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        record_payment(&demo, key);
        let delete = || tauri::async_runtime::block_on(ctx_delete_order(&state, &wallet.to_string(), ORDER.into()));
        let err = delete().unwrap_err();
        assert!(err.message.contains("payment was recorded"), "{}", err.message);
        delete().unwrap();
        server.join().unwrap();
    }

    /// The deletion is reserved before the recorded payment is read, so no
    /// payment can start between the two.
    #[test]
    fn a_ctx_delete_reserves_the_order_before_it_reads_the_payment() {
        let (base, _server) = mock_ctx(Vec::new());
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        let draft = tauri::async_runtime::block_on(ctx_draft(&state, &wallet.to_string(), ORDER.into()))
            .unwrap();
        let _slot = state.sends.reserve_prepared(draft).unwrap();
        record_payment(&demo, key);
        let err = tauri::async_runtime::block_on(ctx_delete_order(&state, &wallet.to_string(), ORDER.into()))
            .unwrap_err();
        assert!(err.message.contains("active payment"), "{}", err.message);
    }

    /// An access token past its hour is refreshed with the stored refresh
    /// token before the account is reported; only a failed refresh leaves
    /// it to sign in again.
    #[test]
    fn an_expired_ctx_token_is_refreshed_before_the_account_is_reported() {
        let refreshed = json!({ "accessToken": "access-2", "refreshToken": "refresh-2" })
            .to_string()
            .leak();
        let (base, server) = mock_ctx(vec![refreshed]);
        let (demo, wallet, _) = ctx_wallet(base);
        let state = demo.state();
        let forget = || {
            tauri::async_runtime::block_on(async {
                let ctx = CtxContext::open_wallet(&state, wallet).await.unwrap();
                let mut saved = ctx.read_session().await.unwrap().unwrap();
                saved.access = None;
                ctx.write_session(Some(&saved)).await.unwrap();
            })
        };
        let status = || {
            tauri::async_runtime::block_on(ctx_account_status(&state, &wallet.to_string())).unwrap()
        };
        forget();
        assert!(matches!(status(), CtxAccount::SignedIn { email } if email == EMAIL));
        assert_eq!(server.join().unwrap(), vec!["POST /refresh-token HTTP/1.1".to_owned()]);
        assert!(matches!(status(), CtxAccount::SignedIn { .. }), "the refreshed token is kept");
        forget();
        assert!(matches!(status(), CtxAccount::CanSignIn { email } if email == EMAIL));
    }

    /// Rewrites the fixture order so its stored quote window, by the wall
    /// clock, is still open, as right after it was created.
    fn reopen_stored_quote(demo: &Demo, wallet: WalletId, invoice: Option<GiftInvoice>) {
        let state = demo.state();
        tauri::async_runtime::block_on(async {
            let context = CtxContext::open_wallet(&state, wallet).await.unwrap();
            let mut stored = context.read_ctx_orders().await.unwrap().remove(0);
            let created_at = super::super::now() - 10;
            stored.view.created_at = created_at;
            stored.view.expires_at = created_at + super::super::INVOICE_WINDOW_SECS;
            stored.view.invoice = invoice;
            stored.created_at = created_at;
            context.save_ctx_order(&stored).await.unwrap();
        });
    }

    fn details_json(demo: &Demo, wallet: WalletId) -> Result<serde_json::Value, AppError> {
        let state = demo.state();
        tauri::async_runtime::block_on(ctx_order_details(&state, &wallet.to_string(), ORDER.into()))
            .map(|d| serde_json::to_value(d).unwrap())
    }

    fn regtest_invoice(amount: &str) -> GiftInvoice {
        GiftInvoice::parse(&format!("dash:{REGTEST_ADDR}?amount={amount}"), dashcore::Network::Regtest).unwrap()
    }

    /// The app restarted inside the order's quote window: the in-memory
    /// deadline is gone but the stored order is unexpired, so it still
    /// reaches the pay step instead of reading as expired.
    #[test]
    fn an_unexpired_ctx_order_reaches_pay_after_a_restart() {
        let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
        let (base, _server) = mock_ctx(vec![order_json("unpaid", &uri).leak()]);
        let (demo, wallet, key) = ctx_wallet(base);
        reopen_stored_quote(&demo, wallet, Some(regtest_invoice("0.12345678")));
        demo.state().gift_cards.forget_run();
        assert!(demo.state().gift_cards.quote_deadline(&key).is_none());
        let details = details_json(&demo, wallet).unwrap();
        assert_eq!(details["invoiceVerifiable"], true);
        assert!(details["order"]["expiresAt"].as_u64().unwrap() > super::super::now(), "{details}");
        let state = demo.state();
        tauri::async_runtime::block_on(ctx_draft(&state, &wallet.to_string(), ORDER.into()))
            .expect("the pay step opens");
    }

    /// A restart after the stored window closed reopens nothing; a resumed
    /// quote never outlasts the stored expiry or a fresh window; a key this
    /// run already quoted (a wall clock stepped back) is never reopened.
    #[test]
    fn a_resumed_ctx_quote_never_outlasts_the_stored_window() {
        let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
        let (base, _server) = mock_ctx(vec![order_json("unpaid", &uri).leak()]);
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        state.gift_cards.forget_run();
        let details = details_json(&demo, wallet).unwrap();
        assert_eq!(details["order"]["expiresAt"], 0, "the stored window closed long ago: {details}");
        assert!(state.gift_cards.quote_deadline(&key).is_none());
        let err = tauri::async_runtime::block_on(ctx_draft(&state, &wallet.to_string(), ORDER.into()))
            .err()
            .unwrap();
        assert!(err.message.contains("expired"), "{}", err.message);

        let window = std::time::Duration::from_secs(super::super::INVOICE_WINDOW_SECS);
        let far = ctx_invoice_key("order-far");
        state.gift_cards.resume_quote(far, super::super::now() + 10_000);
        let deadline = state.gift_cards.quote_deadline(&far).unwrap();
        assert!(deadline <= tokio::time::Instant::now() + window);
        let near = ctx_invoice_key("order-near");
        state.gift_cards.resume_quote(near, super::super::now() + 30);
        let deadline = state.gift_cards.quote_deadline(&near).unwrap();
        assert!(deadline <= tokio::time::Instant::now() + std::time::Duration::from_secs(30));

        let again = ctx_invoice_key("order-again");
        state.gift_cards.start_quote(again);
        state.gift_cards.quotes().insert(again, tokio::time::Instant::now());
        state.gift_cards.resume_quote(again, super::super::now() + 100);
        assert!(state.gift_cards.quote_deadline(&again).is_none(), "a closed quote of this run stays closed");
    }

    /// No resume for an order with a recorded payment or one CTX no longer
    /// reports unpaid.
    #[test]
    fn a_ctx_quote_is_not_resumed_once_paid_or_no_longer_unpaid() {
        let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
        let (base, _server) = mock_ctx(vec![order_json("unpaid", &uri).leak()]);
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        reopen_stored_quote(&demo, wallet, Some(regtest_invoice("0.12345678")));

        record_payment(&demo, key);
        state.gift_cards.forget_run();
        let details = details_json(&demo, wallet).unwrap();
        assert!(state.gift_cards.quote_deadline(&key).is_none(), "{details}");
        let views = tauri::async_runtime::block_on(ctx_orders(&state, &wallet.to_string())).unwrap();
        assert_eq!(views[0].expires_at, 0);
        assert!(state.gift_cards.quote_deadline(&key).is_none());

        let (base, _server) = mock_ctx(vec![order_json("paid", &uri).leak()]);
        let (demo, wallet, key) = ctx_wallet(base);
        let state = demo.state();
        reopen_stored_quote(&demo, wallet, Some(regtest_invoice("0.12345678")));
        state.gift_cards.forget_run();
        let details = details_json(&demo, wallet).unwrap();
        assert!(state.gift_cards.quote_deadline(&key).is_none(), "{details}");
    }

    /// CTX answered the order read with no Dash payment URL: no pay step,
    /// and the reason is the one CTX's answer gives.
    #[test]
    fn a_ctx_read_without_a_payment_url_says_so() {
        let body = json!({ "id": ORDER, "status": "unpaid" }).to_string();
        let (base, _server) = mock_ctx(vec![body.leak()]);
        let (demo, wallet, _) = ctx_wallet(base);
        reopen_stored_quote(&demo, wallet, Some(regtest_invoice("0.12345678")));
        let details = details_json(&demo, wallet).unwrap();
        assert_eq!(details["invoiceVerifiable"], false);
        assert_eq!(details["invoiceProblem"], "noInvoice", "{details}");
    }

    /// CTX re-quoted the order (another amount): never paid, and the user
    /// is told the price changed.
    #[test]
    fn a_ctx_requote_is_reported_and_never_paid() {
        let changed = format!("dash:{REGTEST_ADDR}?amount=0.2");
        let (base, _server) = mock_ctx(vec![order_json("unpaid", &changed).leak()]);
        let (demo, wallet, _) = ctx_wallet(base);
        reopen_stored_quote(&demo, wallet, Some(regtest_invoice("0.12345678")));
        let details = details_json(&demo, wallet).unwrap();
        assert_eq!(details["invoiceVerifiable"], false);
        assert_eq!(details["order"]["invoice"]["duffs"], 12_345_678, "the shown invoice is the stored one");
        assert_eq!(details["invoiceProblem"], "changed", "{details}");
    }

    /// CTX sent a payment URL this wallet does not pay (a BIP70 `r=`).
    #[test]
    fn an_unreadable_ctx_payment_url_is_reported() {
        let bip70 = format!("dash:{REGTEST_ADDR}?amount=0.1&r=https://pay.example/i/1");
        let (base, _server) = mock_ctx(vec![order_json("unpaid", &bip70).leak()]);
        let (demo, wallet, _) = ctx_wallet(base);
        reopen_stored_quote(&demo, wallet, None);
        let details = details_json(&demo, wallet).unwrap();
        assert_eq!(details["invoiceVerifiable"], false);
        assert_eq!(details["invoiceProblem"], "unreadable", "{details}");
    }

    /// The purchase answer had no payment URL; a later read inside the
    /// window carries one, which is adopted, kept, and payable.
    #[test]
    fn a_late_ctx_payment_url_is_adopted_inside_the_window() {
        let uri = format!("dash:{REGTEST_ADDR}?amount=0.12345678");
        let (base, _server) = mock_ctx(vec![order_json("unpaid", &uri).leak(), order_json("unpaid", &uri).leak()]);
        let (demo, wallet, _) = ctx_wallet(base);
        reopen_stored_quote(&demo, wallet, None);
        let details = details_json(&demo, wallet).unwrap();
        assert_eq!(details["invoiceVerifiable"], true, "{details}");
        assert!(details["invoiceProblem"].is_null(), "{details}");
        let state = demo.state();
        let draft = tauri::async_runtime::block_on(ctx_draft(&state, &wallet.to_string(), ORDER.into())).unwrap();
        let (address, duffs, _) = tauri::async_runtime::block_on(super::super::check_before_prepare(&state, draft))
            .unwrap()
            .expect("a CTX draft is checked");
        assert_eq!((address.as_str(), duffs), (REGTEST_ADDR, 12_345_678));
    }

    /// A CTX answer that cannot be read is an error, not a waiting state.
    #[test]
    fn an_unreadable_ctx_order_read_is_an_error() {
        let (base, _server) = mock_ctx(vec![r#"{"id": "order-1"}"#, "not json"]);
        let (demo, wallet, _) = ctx_wallet(base);
        assert!(details_json(&demo, wallet).is_err());
        assert!(details_json(&demo, wallet).is_err());
    }
}
