//! CTX gift card commands: email login, merchant browse, purchase and
//! order tracking.  Separated from the PiggyCards flow; both share the
//! `gift_cards` domain and IPC namespace.

use std::sync::Arc;

use dashcore::hashes::sha256;
use dw_engine::{NetworkSession, WalletId};
use dw_vault::LockState;

use super::ctx::{Ctx, GiftCardResponse, TokenPair};
use super::store::WalletStore;
use super::{
    CtxAccount, CtxMerchant, CtxOrder, CtxOrderDetails, CtxOrderStatus, GiftInvoice,
    checked_id, fail, now,
};
use crate::error::AppError;
use crate::settings;
use crate::state::{AppState, parse_wallet_id};

const CTX_ACCOUNT: &str = "giftcards.ctx.tokens.";
const CTX_ORDER: &str = "giftcards.ctx.order.";
const CTX_ACTIVE: &str = "giftcards.ctx.active";
const CTX_ACCOUNT_PURPOSE: &str = "giftcards.ctx.tokens";
const CTX_ORDER_PURPOSE: &str = "giftcards.ctx.order";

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
        .iter()
        .any(|n| *n == dir_name)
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

fn ctx_client(state: &AppState) -> Result<&Ctx, AppError> {
    state
        .gift_cards
        .ctx
        .get_or_init(|| Ctx::new(false))
        .as_ref()
        .map_err(Clone::clone)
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

    pub async fn live_access(&self) -> Result<String, AppError> {
        let email = self.active_email().await?;
        let cards = &self.state.gift_cards;
        if let Some(access) = cards.ctx_live_token(&email) {
            return Ok(access);
        }
        let refresh = self.stored_refresh(&email).await?;
        let ctx = ctx_client(self.state)?;
        let pair = ctx.refresh_token(&refresh).await?;
        cards.ctx_keep_token(email.clone(), &pair);
        self.save_tokens(&email, &pair).await?;
        Ok((*pair.access_token).clone())
    }

    async fn active_email(&self) -> Result<String, AppError> {
        let rows = self
            .session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| fail("Could not read CTX account data."))?;
        for (key, value) in &rows {
            if key == CTX_ACTIVE {
                return Ok(value.clone());
            }
        }
        Err(fail("Sign in to CTX first."))
    }

    async fn stored_refresh(&self, email: &str) -> Result<String, AppError> {
        let rows = self
            .session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| fail("Could not read CTX account data."))?;
        let key = format!("{CTX_ACCOUNT}{}", email_key(email));
        for (k, v) in &rows {
            if *k == key {
                let pair: TokenPair = self.store.open_ctx(CTX_ACCOUNT_PURPOSE, v)?;
                return Ok((*pair.refresh_token).clone());
            }
        }
        Err(fail("CTX session expired. Sign in again."))
    }

    pub async fn save_tokens(&self, email: &str, pair: &TokenPair) -> Result<(), AppError> {
        let key = format!("{CTX_ACCOUNT}{}", email_key(email));
        let sealed = self.store.seal_ctx(CTX_ACCOUNT_PURPOSE, pair)?;
        let writes = vec![
            (self.store.wallet(), key, Some(sealed)),
            (self.store.wallet(), CTX_ACTIVE.to_owned(), Some(email.to_owned())),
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
            if key.starts_with(CTX_ORDER) {
                if let Ok(order) = self.store.open_ctx::<CtxStoredOrder>(CTX_ORDER_PURPOSE, value) {
                    orders.push(order);
                }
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
        if self.status != "unpaid" {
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
    let ctx = ctx_client(state)?;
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
    match s {
        "unpaid" => CtxOrderStatus::Unpaid,
        "paid" => CtxOrderStatus::Paid,
        "fulfilled" => CtxOrderStatus::Fulfilled,
        "rejected" => CtxOrderStatus::Rejected,
        _ => CtxOrderStatus::Unknown,
    }
}

pub(super) async fn ctx_login(state: &AppState, email: String) -> Result<(), AppError> {
    let _ = ctx_session(state).await?;
    let ctx = ctx_client(state)?;
    ctx.login(&email).await
}

pub(super) async fn ctx_verify(
    state: &AppState,
    wallet_id: &str,
    email: String,
    code: String,
) -> Result<CtxAccount, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    let ctx = ctx_client(state)?;
    let pair = ctx.verify_email(&email, &code).await?;
    state.gift_cards.ctx_keep_token(email.clone(), &pair);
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
            if state.gift_cards.ctx_has_token(&email) {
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
    if let Ok(email) = context.active_email().await {
        state.gift_cards.ctx_forget_token(&email);
    }
    let writes = vec![(context.store.wallet(), CTX_ACTIVE.to_owned(), None)];
    let _ = context.session.write_gift_card_rows(writes).await;
    Ok(CtxAccount::SignedOut)
}

pub(super) async fn ctx_sign_in(
    state: &AppState,
    wallet_id: &str,
) -> Result<CtxAccount, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    let email = context.active_email().await?;
    let refresh = context.stored_refresh(&email).await?;
    let ctx = ctx_client(state)?;
    let pair = ctx.refresh_token(&refresh).await?;
    state.gift_cards.ctx_keep_token(email.clone(), &pair);
    context.save_tokens(&email, &pair).await?;
    Ok(CtxAccount::SignedIn { email })
}

pub(super) async fn ctx_merchant_details(
    state: &AppState,
    wallet_id: &str,
    merchant_id: String,
) -> Result<CtxMerchant, AppError> {
    checked_id(&merchant_id)?;
    let context = CtxContext::open(state, wallet_id).await?;
    let access = context.live_access().await?;
    let ctx = ctx_client(state)?;
    let details = ctx.merchant(&merchant_id, &access).await?;
    if !details.enabled {
        return Err(fail("This CTX merchant is currently unavailable."));
    }
    let values: Vec<u32> = details
        .denominations
        .iter()
        .filter_map(|&v| {
            let cents = (v * 100.0).round() as u32;
            (cents > 0 && cents <= 250_000).then_some(cents)
        })
        .collect();
    let min = details
        .min_cardvalue
        .map(|v| (v * 100.0).round() as u32)
        .filter(|&v| v > 0);
    let max = details
        .max_cardvalue
        .map(|v| (v * 100.0).round() as u32)
        .filter(|&v| v > 0);
    Ok(CtxMerchant {
        id: details.id,
        name: details.name,
        values,
        min,
        max,
        discount: details.percent_discount,
    })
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
    let ctx = ctx_client(state)?;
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
        cents,
        status: ctx_order_status(&created.status),
        invoice: invoice.clone(),
        txid: None,
        created_at,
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

pub(super) async fn ctx_order_details(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
) -> Result<CtxOrderDetails, AppError> {
    checked_id(&order_id)?;
    let context = CtxContext::open(state, wallet_id).await?;
    let access = context.live_access().await?;
    let ctx = ctx_client(state)?;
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
                .map(|v| (v * 100.0).round() as u32)
                .unwrap_or(0),
            status: status.clone(),
            invoice: None,
            txid: None,
            created_at: 0,
        });
    view.status = status.clone();
    view.txid = payment;
    if view.invoice.is_none() && matches!(status, CtxOrderStatus::Unpaid) {
        let network = context.session.network().core_network();
        view.invoice = data
            .dash_payment_uri()
            .and_then(|uri| GiftInvoice::parse(uri, network).ok());
        if view.invoice.is_some() {
            if let Some(stored) = stored {
                let mut updated = stored.clone();
                updated.view = view.clone();
                context.save_ctx_order(&updated).await?;
            }
        }
    }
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
        card_number,
        card_pin,
        redeem_url,
    })
}

pub(super) async fn ctx_orders(
    state: &AppState,
    wallet_id: &str,
) -> Result<Vec<CtxOrder>, AppError> {
    let context = CtxContext::open(state, wallet_id).await?;
    let _ = context.live_access().await?;
    let orders = context.read_ctx_orders().await?;
    Ok(orders.iter().map(|o| {
        let mut view = o.view.clone();
        if state.gift_cards.quote_deadline(&o.invoice_key()).is_none() {
            view.invoice = None;
        }
        view
    }).collect())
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
    state.gift_cards.mark_ctx_key(key);
    state
        .sends
        .insert_send_draft(context.epoch, draft, Some(key))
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
        let ctx = ctx_client(state)?;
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

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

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
        cards.mark_ctx_key(key);
        assert!(cards.is_ctx_key(&key));
        assert!(!cards.is_ctx_key(&ctx_invoice_key("order-2")));
    }

    #[test]
    fn ctx_invoice_key_is_deterministic() {
        let k1 = ctx_invoice_key("order-abc");
        let k2 = ctx_invoice_key("order-abc");
        assert_eq!(k1, k2);
        let k3 = ctx_invoice_key("order-xyz");
        assert_ne!(k1, k3);
    }
}
