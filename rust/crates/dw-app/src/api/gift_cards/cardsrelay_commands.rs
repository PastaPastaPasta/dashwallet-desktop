//! CardsRelay gift card commands: email-code sign-in, catalogue, purchase,
//! payment and order tracking, kept apart from the other providers' flows.
//! Its tokens and orders are sealed rows of the wallet, as CTX's are.

use std::sync::Arc;
use std::time::Duration;

use dashcore::hashes::sha256;
use dw_engine::{DashNetwork, NetworkSession, WalletId};
use dw_vault::LockState;
use zeroize::Zeroizing;

use super::cardsrelay::{self, ACCESS_REFUSED, CardsRelay, CrError, OrderResponse, TokenPair};
use super::store::{AccessToken, WalletStore};
use super::{
    CardsRelayAccount, CardsRelayCard, CardsRelayMerchant, CardsRelayOrder, CardsRelayOrderDetails,
    CardsRelayOrderReason, CardsRelayOrderStatus, CardsRelayRefund, GiftInvoice, checked_id, claim_url,
    fail, logo_cache_dir, now, refuse_if_paid,
};
use crate::error::AppError;
use crate::settings;
use crate::state::{AppState, parse_wallet_id};

const SESSION: &str = "giftcards.session.cardsrelay";
const ORDER: &str = "giftcards.cardsrelay.order.";
const ORDER_PURPOSE: &str = "giftcards.cardsrelay.order";
/// An access token lives 900 s; it is renewed a minute early.
const ACCESS_SECS: u64 = 900;
/// CardsRelay's payment window is 30 minutes; the wallet stops a first
/// payment a minute before it closes.
const QUOTE_SECS: u64 = 30 * 60;
const QUOTE_MARGIN_SECS: u64 = 60;
/// How long after it was placed an expired or cancelled order may go,
/// although a payment was recorded for it. CardsRelay honours a late
/// payment only within 24 hours and refunds a later one to the order's
/// refund address, this wallet's, so the cards it can still issue are
/// issued by then; a refund it still owes reaches the wallet either way.
const SETTLED_SECS: u64 = 7 * 24 * 3600;
/// CardsRelay honours a payment that arrives this long after an order's
/// quote expires.
const LATE_PAYMENT_SECS: u64 = 24 * 3600;
const MAX_TEXT: usize = 256;
const BARCODE_FORMATS: &[&str] = &["code128", "code128a", "itf", "code39", "pdf417", "ean13", "upca", "qr"];

fn base_url(network: &DashNetwork) -> Option<&'static str> {
    match network {
        DashNetwork::Testnet => Some(cardsrelay::STAGING),
        DashNetwork::Mainnet => Some(cardsrelay::PRODUCTION),
        _ => None,
    }
}

fn available(state: &AppState, network: &DashNetwork) -> bool {
    #[cfg(test)]
    if state.gift_cards.cardsrelay_test.get().is_some() {
        return true;
    }
    let _ = state;
    base_url(network).is_some()
}

pub(super) fn check_cardsrelay_enabled(state: &AppState, session: &Arc<NetworkSession>) -> Result<(), AppError> {
    super::check_session(state, session)?;
    if !available(state, session.network()) {
        return Err(fail("CardsRelay gift cards work on mainnet and testnet only."));
    }
    if !settings::read(&state.data_root)
        .cardsrelay_gift_cards_networks
        .contains(&session.network().dir_name())
    {
        return Err(fail("Turn on CardsRelay gift cards in Settings first."));
    }
    if !matches!(session.vault().status().state, LockState::Unlocked | LockState::Unencrypted) {
        return Err(fail("Unlock the wallet to use CardsRelay gift cards."));
    }
    Ok(())
}

async fn cardsrelay_session(state: &AppState) -> Result<(Arc<NetworkSession>, u64), AppError> {
    let (session, epoch) = state.session_and_epoch().await?;
    check_cardsrelay_enabled(state, &session)?;
    Ok((session, epoch))
}

fn cardsrelay_client<'a>(state: &'a AppState, session: &NetworkSession) -> Result<&'a CardsRelay, AppError> {
    #[cfg(test)]
    if let Some(injected) = state.gift_cards.cardsrelay_test.get() {
        return injected.as_ref().map_err(Clone::clone);
    }
    let base = base_url(session.network())
        .ok_or_else(|| fail("CardsRelay gift cards work on mainnet and testnet only."))?;
    let cell = if matches!(session.network(), DashNetwork::Mainnet) {
        &state.gift_cards.cardsrelay_production
    } else {
        &state.gift_cards.cardsrelay_staging
    };
    cell.get_or_init(|| {
        let url = reqwest::Url::parse(base).map_err(|_| fail("Could not start the CardsRelay connection."))?;
        CardsRelay::at(url)
    })
    .as_ref()
    .map_err(Clone::clone)
}

pub(super) fn cardsrelay_invoice_key(order_id: &str) -> [u8; 32] {
    sha256::Hash::hash(format!("cardsrelay.v1:{order_id}").as_bytes()).to_byte_array()
}

#[derive(serde::Serialize, serde::Deserialize)]
struct StoredSession {
    email: String,
    refresh: Zeroizing<String>,
    access: Option<AccessToken>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct StoredOrder {
    pub view: CardsRelayOrder,
    pub email: String,
}

impl StoredOrder {
    pub fn invoice_key(&self) -> [u8; 32] {
        cardsrelay_invoice_key(&self.view.id)
    }
}

pub(super) struct CardsRelayContext<'a> {
    pub session: Arc<NetworkSession>,
    pub epoch: u64,
    pub store: WalletStore,
    state: &'a AppState,
    client: &'a CardsRelay,
    _guard: tokio::sync::MutexGuard<'a, ()>,
}

impl<'a> CardsRelayContext<'a> {
    pub async fn open(state: &'a AppState, wallet_id: &str) -> Result<Self, AppError> {
        Self::open_wallet(state, parse_wallet_id(wallet_id)?).await
    }

    pub async fn open_wallet(state: &'a AppState, wallet: WalletId) -> Result<Self, AppError> {
        let guard = state.gift_cards.cardsrelay_serial.lock().await;
        let (session, epoch) = cardsrelay_session(state).await?;
        if session.wallet_info(&wallet).is_err() || !session.vault().has_wallet_secret(&wallet.0) {
            return Err(fail("Choose a wallet that can send DASH to buy a gift card."));
        }
        let client = cardsrelay_client(state, &session)?;
        Ok(Self {
            store: WalletStore::new(Arc::clone(&session), wallet),
            session,
            epoch,
            state,
            client,
            _guard: guard,
        })
    }

    fn check(&self) -> Result<(), AppError> {
        check_cardsrelay_enabled(self.state, &self.session)
    }

    async fn rows(&self) -> Result<Vec<(String, String)>, AppError> {
        self.session
            .gift_card_rows(self.store.wallet())
            .await
            .map_err(|_| super::store::storage_error())
    }

    async fn read_session(&self) -> Result<Option<StoredSession>, AppError> {
        let rows = self.rows().await?;
        let Some((_, sealed)) = rows.iter().find(|(key, _)| key == SESSION) else {
            return Ok(None);
        };
        let saved = self.store.open_session(SESSION, sealed)?;
        if saved.is_none() {
            self.write_session(None).await?;
        }
        Ok(saved)
    }

    async fn write_session(&self, saved: Option<&StoredSession>) -> Result<(), AppError> {
        let sealed = saved.map(|saved| self.store.seal_session(SESSION, saved)).transpose()?;
        self.session
            .write_gift_card_rows(vec![(self.store.wallet(), SESSION.to_owned(), sealed)])
            .await
            .map_err(|_| super::store::storage_error())
    }

    async fn save_tokens(&self, email: &str, pair: &TokenPair) -> Result<(), AppError> {
        if pair.access_token.trim().is_empty() || pair.refresh_token.trim().is_empty() {
            return Err(CrError::Malformed.into_app());
        }
        self.write_session(Some(&StoredSession {
            email: email.to_owned(),
            refresh: pair.refresh_token.clone(),
            access: Some(AccessToken::new(pair.access_token.clone(), ACCESS_SECS, 60)),
        }))
        .await
    }

    async fn signed_in_session(&self) -> Result<StoredSession, AppError> {
        self.read_session()
            .await?
            .ok_or_else(|| fail("Sign in to CardsRelay first."))
    }

    /// A live access token: the stored one, or one from the refresh token.
    /// CardsRelay rotates the refresh token on each use and revokes every
    /// session of the account when a spent one comes back, so the new pair
    /// is stored before anything else, and a refresh whose answer was lost
    /// is retried once, at once, with the same token, which CardsRelay
    /// honours within 60 seconds. Only a refusal signs the wallet out.
    async fn resume(&self, saved: &StoredSession) -> Result<Zeroizing<String>, AppError> {
        if let Some(access) = saved.access.as_ref().and_then(AccessToken::live) {
            return Ok(access);
        }
        let refresh = || async {
            let pair = self.client.refresh_token(&saved.refresh).await?;
            if pair.access_token.trim().is_empty() || pair.refresh_token.trim().is_empty() {
                return Err(CrError::Malformed);
            }
            Ok(pair)
        };
        let mut result = refresh().await;
        if matches!(result, Err(CrError::Unreachable | CrError::Unavailable | CrError::Malformed)) {
            result = refresh().await;
        }
        match result {
            Ok(pair) => {
                self.save_tokens(&saved.email, &pair).await?;
                Ok(pair.access_token)
            }
            Err(CrError::Refused) => {
                self.write_session(None).await?;
                Err(fail(ACCESS_REFUSED))
            }
            Err(error) => Err(error.into_app()),
        }
    }

    /// Runs `request` with an access token. A token CardsRelay refuses is
    /// dropped and the request runs once more with a fresh one.
    async fn with_access<T, F, Fut>(&self, mut request: F) -> Result<T, AppError>
    where
        F: FnMut(Zeroizing<String>) -> Fut,
        Fut: std::future::Future<Output = Result<T, CrError>>,
    {
        let saved = self.signed_in_session().await?;
        let refused = self.resume(&saved).await?;
        match request(refused.clone()).await {
            Err(CrError::Refused) => {}
            result => return result.map_err(CrError::into_app),
        }
        let mut current = self
            .read_session()
            .await?
            .filter(|current| current.email == saved.email)
            .ok_or_else(|| fail(ACCESS_REFUSED))?;
        if current.access.as_ref().is_some_and(|a| a.value.as_str() == refused.as_str()) {
            current.access = None;
            self.write_session(Some(&current)).await?;
        }
        let access = self.resume(&current).await?;
        request(access).await.map_err(CrError::into_app)
    }

    /// Refuses an order placed by another CardsRelay account than the one
    /// signed in, naming it.
    async fn check_owner(&self, stored: &StoredOrder) -> Result<(), AppError> {
        let email = self.signed_in_session().await?.email;
        if email != stored.email {
            return Err(AppError::invalid_argument(format!(
                "This order belongs to the CardsRelay account {}. Sign in with it to see the order.",
                stored.email
            )));
        }
        Ok(())
    }

    /// CardsRelay's current read of a stored order, asked as the account
    /// that placed it.
    async fn provider_order(&self, stored: &StoredOrder) -> Result<OrderResponse, AppError> {
        self.check_owner(stored).await?;
        let order_id = stored.view.id.as_str();
        let client = self.client;
        self.with_access(|access| async move { client.order(&access, order_id).await })
            .await
    }

    pub async fn read_orders(&self) -> Result<Vec<StoredOrder>, AppError> {
        let rows = self
            .rows()
            .await
            .map_err(|_| fail("Could not read CardsRelay orders."))?;
        let mut orders: Vec<StoredOrder> = rows
            .iter()
            .filter(|(key, _)| key.starts_with(ORDER))
            .filter_map(|(_, value)| self.store.open_ctx::<StoredOrder>(ORDER_PURPOSE, value).ok())
            .collect();
        orders.sort_by_key(|o| std::cmp::Reverse(o.view.created_at));
        Ok(orders)
    }

    async fn stored_order(&self, order_id: &str) -> Result<StoredOrder, AppError> {
        self.read_orders()
            .await?
            .into_iter()
            .find(|o| o.view.id == order_id)
            .ok_or_else(|| fail("This CardsRelay order is unavailable."))
    }

    pub async fn save_order(&self, order: &StoredOrder) -> Result<(), AppError> {
        let sealed = self.store.seal_ctx(ORDER_PURPOSE, order)?;
        self.session
            .write_gift_card_rows(vec![(self.store.wallet(), format!("{ORDER}{}", order.view.id), Some(sealed))])
            .await
            .map_err(|_| fail("Could not save the CardsRelay order."))
    }
}

pub(super) fn order_status(raw: &str) -> CardsRelayOrderStatus {
    match raw.trim().to_ascii_lowercase().as_str() {
        "unpaid" => CardsRelayOrderStatus::Unpaid,
        "paid" => CardsRelayOrderStatus::Paid,
        "fulfilled" => CardsRelayOrderStatus::Fulfilled,
        "rejected" => CardsRelayOrderStatus::Rejected,
        _ => CardsRelayOrderStatus::Unknown,
    }
}

pub(super) fn order_reason(raw: Option<&str>) -> Option<CardsRelayOrderReason> {
    Some(match raw?.trim().to_ascii_uppercase().as_str() {
        "QUOTE_EXPIRED" => CardsRelayOrderReason::QuoteExpired,
        "UNDERPAID" => CardsRelayOrderReason::Underpaid,
        "CANCELLED" | "CANCELED" => CardsRelayOrderReason::Cancelled,
        "REFUND_PENDING" => CardsRelayOrderReason::RefundPending,
        "REFUNDED" => CardsRelayOrderReason::Refunded,
        "" => return None,
        _ => CardsRelayOrderReason::Other,
    })
}

impl OrderResponse {
    /// Whether the order may go from the wallet: every card issued with any
    /// refund for the rest sent, the whole payment refunded, or an expired
    /// or cancelled order a week old. An underpaid order, a refund due, or a
    /// reason this wallet doesn't know keeps it.
    pub(super) fn finished(&self, created_at: u64) -> bool {
        match order_status(&self.status) {
            CardsRelayOrderStatus::Fulfilled => self
                .partial_refund
                .as_ref()
                .is_none_or(|p| p.status.eq_ignore_ascii_case("REFUNDED")),
            CardsRelayOrderStatus::Rejected => match order_reason(self.reason.as_deref()) {
                Some(CardsRelayOrderReason::Refunded) => true,
                Some(CardsRelayOrderReason::QuoteExpired | CardsRelayOrderReason::Cancelled) => {
                    now().saturating_sub(created_at) > SETTLED_SECS
                }
                _ => false,
            },
            _ => false,
        }
    }

    /// CardsRelay holds no payment for the order and will take none: it
    /// still awaits one, was cancelled, or expired longer ago than a late
    /// payment is honoured.
    fn nothing_received(&self, created_at: u64) -> bool {
        match order_status(&self.status) {
            CardsRelayOrderStatus::Unpaid => true,
            CardsRelayOrderStatus::Rejected => match order_reason(self.reason.as_deref()) {
                Some(CardsRelayOrderReason::Cancelled) => true,
                Some(CardsRelayOrderReason::QuoteExpired) => {
                    now().saturating_sub(created_at) > QUOTE_SECS + LATE_PAYMENT_SECS
                }
                _ => false,
            },
            _ => false,
        }
    }

    /// Before paying: CardsRelay still awaits this exact payment, with any
    /// refund going where the order asked.
    pub(super) fn verify_quote(
        &self,
        invoice: &GiftInvoice,
        refund_address: Option<&str>,
        network: dashcore::Network,
    ) -> Result<(), AppError> {
        if !matches!(order_status(&self.status), CardsRelayOrderStatus::Unpaid) {
            return Err(fail("This CardsRelay order is no longer awaiting payment. Refresh its status."));
        }
        if self.refund_address.is_some() && self.refund_address.as_deref() != refund_address {
            return Err(fail("CardsRelay changed this order's refund address. Get a new quote before paying."));
        }
        let uri = self
            .dash_payment_uri()
            .ok_or_else(|| fail("CardsRelay has not returned a payable invoice. Refresh the order before paying."))?;
        let current = GiftInvoice::parse(uri, network)?;
        if current.address() != invoice.address() || current.duffs() != invoice.duffs() {
            return Err(fail("The CardsRelay invoice changed. Get a new quote before paying."));
        }
        Ok(())
    }
}

fn clean_text(raw: Option<&str>) -> Option<String> {
    let text: String = raw?.trim().chars().filter(|c| !c.is_control()).collect();
    (!text.is_empty() && text.chars().count() <= MAX_TEXT).then_some(text)
}

fn card_view(card: &cardsrelay::Card) -> CardsRelayCard {
    let barcode_value = clean_text(card.barcode_value.as_deref());
    let exact = barcode_value.as_deref() == card.barcode_value.as_deref();
    CardsRelayCard {
        number: clean_text(card.number.as_deref()),
        pin: clean_text(card.pin.as_deref()),
        redeem_host: card
            .redeem_url
            .as_deref()
            .and_then(claim_url)
            .and_then(|url| url.domain().map(str::to_owned)),
        redeem_challenge: clean_text(card.redeem_url_challenge.as_deref()),
        barcode_format: barcode_value
            .as_ref()
            .filter(|_| exact)
            .and(card.barcode_format.as_deref())
            .map(|f| f.trim().to_ascii_lowercase())
            .filter(|f| BARCODE_FORMATS.contains(&f.as_str())),
        barcode_value,
    }
}

fn refund_view(
    sent: bool,
    tx_id: Option<&str>,
    amount: Option<&str>,
    address: Option<&str>,
    cards: Option<u32>,
) -> CardsRelayRefund {
    CardsRelayRefund {
        sent,
        txid: tx_id
            .map(str::trim)
            .filter(|t| t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit()))
            .map(str::to_ascii_lowercase),
        duffs: amount.and_then(cardsrelay::dash_duffs),
        address: clean_text(address),
        cards,
    }
}

fn cards_of(data: &OrderResponse) -> Vec<CardsRelayCard> {
    if !matches!(
        order_status(&data.status),
        CardsRelayOrderStatus::Paid | CardsRelayOrderStatus::Fulfilled
    ) {
        return Vec::new();
    }
    data.cards.iter().flatten().take(3).map(card_view).collect()
}

fn checked_name(name: &str) -> Result<String, AppError> {
    let name: String = name.trim().chars().filter(|c| !c.is_control()).take(80).collect();
    if name.is_empty() {
        return Err(fail("Choose a gift card merchant."));
    }
    Ok(name)
}

fn idempotency_key() -> Result<String, AppError> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(|_| fail("Could not start the CardsRelay order."))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub(super) async fn cardsrelay_check_before_prepare(
    state: &AppState,
    key: [u8; 32],
    wallet: WalletId,
) -> Result<(String, u64, tokio::time::Instant), AppError> {
    let context = CardsRelayContext::open_wallet(state, wallet).await?;
    let stored = context
        .read_orders()
        .await?
        .into_iter()
        .find(|o| o.invoice_key() == key)
        .ok_or_else(|| fail("Refresh the CardsRelay order before paying."))?;
    let invoice = stored
        .view
        .invoice
        .as_ref()
        .ok_or_else(|| fail("The CardsRelay invoice is unavailable."))?;
    if context.session.invoice_payment(key).await?.is_some() {
        return Err(fail("A payment was already started for this CardsRelay order."));
    }
    let data = context.provider_order(&stored).await?;
    data.verify_quote(
        invoice,
        stored.view.refund_address.as_deref(),
        context.session.network().core_network(),
    )?;
    let deadline = state.gift_cards.open_quote(&key)?;
    context.check()?;
    Ok((invoice.address().to_owned(), invoice.duffs(), deadline))
}

pub(super) async fn cardsrelay_login(state: &AppState, email: String) -> Result<(), AppError> {
    let (session, _) = cardsrelay_session(state).await?;
    let client = cardsrelay_client(state, &session)?;
    client.login(email.trim()).await.map_err(CrError::into_app)
}

pub(super) async fn cardsrelay_verify(
    state: &AppState,
    wallet_id: &str,
    email: String,
    code: String,
) -> Result<CardsRelayAccount, AppError> {
    let context = CardsRelayContext::open(state, wallet_id).await?;
    let email = email.trim().to_owned();
    let pair = context
        .client
        .verify_email(&email, code.trim())
        .await
        .map_err(CrError::into_app)?;
    context.save_tokens(&email, &pair).await?;
    Ok(CardsRelayAccount::SignedIn { email })
}

pub(super) async fn cardsrelay_account(state: &AppState, wallet_id: &str) -> Result<CardsRelayAccount, AppError> {
    let context = CardsRelayContext::open(state, wallet_id).await?;
    let Some(saved) = context.read_session().await? else {
        return Ok(CardsRelayAccount::SignedOut);
    };
    match context.resume(&saved).await {
        Ok(_) => Ok(CardsRelayAccount::SignedIn { email: saved.email }),
        Err(error) if error.message == ACCESS_REFUSED => Ok(CardsRelayAccount::SignedOut),
        Err(_) => Ok(CardsRelayAccount::CanSignIn { email: saved.email }),
    }
}

pub(super) async fn cardsrelay_sign_in(state: &AppState, wallet_id: &str) -> Result<CardsRelayAccount, AppError> {
    let context = CardsRelayContext::open(state, wallet_id).await?;
    let saved = context.signed_in_session().await?;
    context.resume(&saved).await?;
    Ok(CardsRelayAccount::SignedIn { email: saved.email })
}

pub(super) async fn cardsrelay_sign_out(state: &AppState, wallet_id: &str) -> Result<CardsRelayAccount, AppError> {
    let context = CardsRelayContext::open(state, wallet_id).await?;
    context.write_session(None).await?;
    Ok(CardsRelayAccount::SignedOut)
}

/// The orderable merchants: each fixed and range listing of a card is its
/// own entry, as CardsRelay lists them.
pub(super) async fn cardsrelay_merchants(state: &AppState) -> Result<Vec<CardsRelayMerchant>, AppError> {
    let (session, _) = cardsrelay_session(state).await?;
    let client = cardsrelay_client(state, &session)?;
    let entries = client.catalog().await.map_err(CrError::into_app)?;
    check_cardsrelay_enabled(state, &session)?;
    let mut sources = std::collections::HashMap::new();
    let mut merchants = Vec::new();
    for entry in entries
        .iter()
        .filter(|e| e.orderable() && checked_id(&e.id).is_ok() && e.name.trim().chars().count() <= MAX_TEXT)
    {
        let logo = entry.logo_url();
        if let Some(url) = logo.clone() {
            sources.insert(entry.id.clone(), url);
        }
        merchants.push(CardsRelayMerchant {
            id: entry.id.clone(),
            name: entry.name.trim().to_owned(),
            values: Vec::new(),
            min: None,
            max: None,
            whole_dollars_only: false,
            discount_bps: entry.savings_percentage.map_or(0, clamp_bps),
            has_logo: logo.is_some(),
            delayed: entry.delayed(),
            range: entry.mode.as_deref().is_some_and(|m| m.eq_ignore_ascii_case("range")),
        });
    }
    state.gift_cards.cardsrelay_logos.set_sources(sources).await;
    Ok(merchants)
}

fn clamp_bps(bps: i64) -> i32 {
    bps.clamp(-9_999, 9_999) as i32
}

pub(super) async fn cardsrelay_logo(state: &AppState, merchant_id: String) -> Result<Option<String>, AppError> {
    checked_id(&merchant_id)?;
    let (session, _) = cardsrelay_session(state).await?;
    let client = cardsrelay_client(state, &session)?;
    let cache_dir = logo_cache_dir(&state.data_root);
    let still_allowed = || check_cardsrelay_enabled(state, &session).is_ok();
    Ok(state
        .gift_cards
        .cardsrelay_logos
        .logo_cached(client.client(), &merchant_id, Some(&cache_dir), still_allowed)
        .await)
}

/// A merchant's live amounts: in-stock fixed values, or a range, with the
/// lowest saving CardsRelay quotes for them so it is never overstated.
pub(super) async fn cardsrelay_merchant(
    state: &AppState,
    merchant_id: String,
    name: String,
) -> Result<CardsRelayMerchant, AppError> {
    checked_id(&merchant_id)?;
    let (session, _) = cardsrelay_session(state).await?;
    let client = cardsrelay_client(state, &session)?;
    let details = client.merchant(&merchant_id).await.map_err(CrError::into_app)?;
    check_cardsrelay_enabled(state, &session)?;
    if !details.enabled {
        return Err(fail("This CardsRelay merchant is currently unavailable."));
    }
    Ok(merchant_of(&details, checked_name(&name)?))
}

pub(super) fn merchant_of(details: &cardsrelay::MerchantDetails, name: String) -> CardsRelayMerchant {
    let range = details.denominations_type.eq_ignore_ascii_case("range");
    let amounts: Vec<(String, u32)> = details
        .denominations
        .iter()
        .filter_map(|d| cardsrelay::fiat_cents(d).filter(|c| *c > 0).map(|c| (d.clone(), c)))
        .collect();
    let (values, min, max, bps) = if range {
        let bounds = (amounts.first().map(|a| a.1), amounts.get(1).map(|a| a.1));
        match bounds {
            (Some(lo), Some(hi)) if lo <= hi && lo <= cardsrelay::MAX_CENTS => {
                let hi = hi.min(cardsrelay::MAX_CENTS);
                let bps = details
                    .savings_by_range
                    .iter()
                    .map(|band| band.bps)
                    .min()
                    .or(details.savings_percentage)
                    .unwrap_or(0);
                (Vec::new(), Some(lo), Some(hi), bps)
            }
            _ => (Vec::new(), None, None, 0),
        }
    } else {
        let mut savings: std::collections::HashMap<u32, i64> = std::collections::HashMap::new();
        for (raw, saving) in &details.savings_by_denomination {
            if let Some(cents) = cardsrelay::fiat_cents(raw) {
                let lowest = savings.entry(cents).or_insert(*saving);
                *lowest = (*lowest).min(*saving);
            }
        }
        let mut values = Vec::new();
        let mut bps: Option<i64> = None;
        for (raw, cents) in &amounts {
            if *cents > cardsrelay::MAX_CENTS || details.stock.get(raw).copied().unwrap_or(0) == 0 {
                continue;
            }
            let Some(&saving) = savings.get(cents) else {
                continue;
            };
            values.push(*cents);
            bps = Some(bps.map_or(saving, |b| b.min(saving)));
        }
        values.sort_unstable();
        values.dedup();
        (values, None, None, bps.unwrap_or(0))
    };
    CardsRelayMerchant {
        id: details.id.clone(),
        name,
        values,
        min,
        max,
        whole_dollars_only: false,
        discount_bps: clamp_bps(bps),
        has_logo: false,
        delayed: false,
        range,
    }
}

/// Places an order for one card and keeps it in the wallet. Every refund
/// of the order goes to this wallet's current receiving address. A lost
/// answer or a busy server is retried with the same idempotency key, so
/// CardsRelay never creates a second order for it.
pub(super) async fn cardsrelay_purchase(
    state: &AppState,
    wallet_id: &str,
    merchant_id: String,
    merchant_name: String,
    cents: u32,
) -> Result<CardsRelayOrder, AppError> {
    checked_id(&merchant_id)?;
    let merchant_name = checked_name(&merchant_name)?;
    if cents == 0 || cents > cardsrelay::MAX_CENTS {
        return Err(fail("Choose a valid gift card amount."));
    }
    let context = CardsRelayContext::open(state, wallet_id).await?;
    let email = context.signed_in_session().await?.email;
    let refund_address = context
        .session
        .current_receive_address(context.store.wallet())
        .await?
        .address;
    let key = idempotency_key()?;
    let asked = tokio::time::Instant::now();
    let client = context.client;
    let (merchant, refund, key) = (merchant_id.as_str(), refund_address.as_str(), key.as_str());
    let created = context
        .with_access(|access| async move {
            let mut tries = 0;
            loop {
                let result = client.create_order(&access, key, merchant, cents, refund).await;
                let wait = match &result {
                    Err(CrError::Unreachable | CrError::Unavailable) => 1,
                    Err(CrError::Declined { code, retry_after, .. }) if code == "REQUEST_IN_PROGRESS" => {
                        retry_after.unwrap_or(1).clamp(1, 5)
                    }
                    _ => return result,
                };
                tries += 1;
                if tries >= 4 {
                    return result;
                }
                tokio::time::sleep(Duration::from_secs(wait)).await;
            }
        })
        .await?;
    checked_id(&created.id)?;
    if !matches!(order_status(&created.status), CardsRelayOrderStatus::Unpaid)
        || created
            .payment_fiat_currency
            .as_deref()
            .is_none_or(|c| !c.eq_ignore_ascii_case("USD"))
        || created.refund_address.as_deref() != Some(refund_address.as_str())
    {
        return Err(fail("CardsRelay returned an order that differs from the one asked for."));
    }
    let network = context.session.network().core_network();
    let invoice = created
        .dash_payment_uri()
        .map(|uri| GiftInvoice::parse(uri, network))
        .transpose()?;
    let created_at = now();
    let window = created
        .expires_at_secs()
        .map_or(QUOTE_SECS, |at| at.saturating_sub(created_at))
        .min(QUOTE_SECS.saturating_sub(asked.elapsed().as_secs()))
        .saturating_sub(QUOTE_MARGIN_SECS);
    let view = CardsRelayOrder {
        id: created.id.clone(),
        merchant_id: merchant_id.clone(),
        merchant_name,
        cents,
        payment_cents: created.payment_fiat_amount.as_deref().and_then(cardsrelay::fiat_cents),
        discount_bps: created.savings.map(clamp_bps),
        status: CardsRelayOrderStatus::Unpaid,
        reason: None,
        invoice,
        txid: None,
        payment_unknown: false,
        refund_address: Some(refund_address),
        created_at,
        expires_at: created_at.saturating_add(window),
    };
    let stored = StoredOrder { view: view.clone(), email };
    context.check()?;
    context.save_order(&stored).await?;
    state.gift_cards.start_quote_for(stored.invoice_key(), window);
    Ok(view)
}

pub(super) async fn cardsrelay_orders(state: &AppState, wallet_id: &str) -> Result<Vec<CardsRelayOrder>, AppError> {
    let context = CardsRelayContext::open(state, wallet_id).await?;
    context.signed_in_session().await?;
    let orders = context.read_orders().await?;
    let keys: Vec<[u8; 32]> = orders
        .iter()
        .filter(|o| o.view.txid.is_none())
        .map(StoredOrder::invoice_key)
        .collect();
    let payments = context.session.invoice_payments(&keys).await;
    Ok(orders
        .into_iter()
        .map(|o| {
            let key = o.invoice_key();
            let mut view = o.view;
            if view.txid.is_none() {
                match &payments {
                    Ok(map) => view.txid = map.get(&key).cloned(),
                    Err(_) => view.payment_unknown = true,
                }
            }
            if state.gift_cards.quote_deadline(&key).is_none() {
                view.invoice = None;
                view.expires_at = 0;
            }
            view
        })
        .collect())
}

pub(super) async fn cardsrelay_order_details(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
) -> Result<CardsRelayOrderDetails, AppError> {
    checked_id(&order_id)?;
    let context = CardsRelayContext::open(state, wallet_id).await?;
    let stored = context.stored_order(&order_id).await?;
    let data = context.provider_order(&stored).await?;
    let key = stored.invoice_key();
    let payment = context.session.invoice_payment(key).await?;
    let status = order_status(&data.status);
    let reason = order_reason(data.reason.as_deref());
    let network = context.session.network().core_network();
    let first_invoice = if stored.view.invoice.is_none()
        && matches!(status, CardsRelayOrderStatus::Unpaid)
        && state.gift_cards.quote_deadline(&key).is_some()
    {
        data.dash_payment_uri()
            .and_then(|uri| GiftInvoice::parse(uri, network).ok())
    } else {
        None
    };
    let known = !matches!(status, CardsRelayOrderStatus::Unknown);
    if first_invoice.is_some() || (known && (stored.view.status != status || stored.view.reason != reason)) {
        let mut updated = stored.clone();
        if known {
            updated.view.status = status.clone();
            updated.view.reason = reason.clone();
        }
        if first_invoice.is_some() {
            updated.view.invoice = first_invoice.clone();
        }
        if context.save_order(&updated).await.is_err() && first_invoice.is_some() {
            return Err(fail("Could not save the CardsRelay invoice. Try again."));
        }
    }
    context.check()?;
    let mut view = stored.view;
    view.status = status;
    view.reason = reason;
    view.txid = payment;
    if first_invoice.is_some() {
        view.invoice = first_invoice;
    }
    if state.gift_cards.quote_deadline(&key).is_none() {
        view.expires_at = 0;
    }
    let invoice_verifiable = view
        .invoice
        .as_ref()
        .is_some_and(|invoice| data.verify_quote(invoice, view.refund_address.as_deref(), network).is_ok());
    Ok(CardsRelayOrderDetails {
        invoice_verifiable,
        finished: data.finished(view.created_at),
        cards: cards_of(&data),
        refund: data.refund.as_ref().map(|r| {
            refund_view(
                matches!(view.reason, Some(CardsRelayOrderReason::Refunded)),
                r.tx_id.as_deref(),
                r.crypto_amount.as_deref(),
                r.address.as_deref(),
                None,
            )
        }),
        partial_refund: data.partial_refund.as_ref().map(|p| {
            refund_view(
                p.status.eq_ignore_ascii_case("REFUNDED"),
                p.tx_id.as_deref(),
                p.crypto_amount.as_deref(),
                p.address.as_deref(),
                Some(p.cards_refunded),
            )
        }),
        order: view,
    })
}

pub(super) async fn cardsrelay_open_claim(
    state: &AppState,
    wallet_id: &str,
    order_id: String,
    card: u32,
    host: String,
) -> Result<(), AppError> {
    checked_id(&order_id)?;
    let context = CardsRelayContext::open(state, wallet_id).await?;
    let stored = context.stored_order(&order_id).await?;
    let data = context.provider_order(&stored).await?;
    let url = cards_of(&data)
        .get(card as usize)
        .and(data.cards.as_ref().and_then(|cards| cards.get(card as usize)))
        .and_then(|c| c.redeem_url.as_deref())
        .and_then(claim_url)
        .filter(|url| url.domain() == Some(host.as_str()))
        .ok_or_else(|| fail("The redemption link changed or is unavailable. Refresh the order."))?;
    context.check()?;
    let open_failed = || fail("Could not open the gift card redemption link.");
    tauri::async_runtime::spawn_blocking(move || open::that_detached(url.as_str()))
        .await
        .map_err(|_| open_failed())?
        .map_err(|_| open_failed())
}

pub(super) async fn cardsrelay_delete_order(state: &AppState, wallet_id: &str, order_id: String) -> Result<(), AppError> {
    checked_id(&order_id)?;
    let context = CardsRelayContext::open(state, wallet_id).await?;
    let stored = context.stored_order(&order_id).await?;
    let key = stored.invoice_key();
    let Some(deletion) = state.sends.reserve_invoice_deletion(key) else {
        return Err(fail("Finish or cancel the active payment before deleting this order."));
    };
    if context.session.invoice_payment(key).await?.is_some() {
        context.check_owner(&stored).await?;
    } else {
        let data = context.provider_order(&stored).await?;
        let status = order_status(&data.status);
        let reason = order_reason(data.reason.as_deref());
        if matches!(status, CardsRelayOrderStatus::Unknown) {
            return Err(fail("CardsRelay reports a status this wallet doesn't know for this order, so it stays."));
        }
        if stored.view.status != status || stored.view.reason != reason {
            let mut updated = stored.clone();
            updated.view.status = status;
            updated.view.reason = reason;
            let _ = context.save_order(&updated).await;
            return Err(fail("CardsRelay updated this order. Check it before deleting."));
        }
        let created_at = stored.view.created_at;
        if matches!(reason, Some(CardsRelayOrderReason::QuoteExpired)) && !data.nothing_received(created_at) {
            return Err(fail(
                "CardsRelay still accepts a late payment for this order. Delete it a day after ordering.",
            ));
        }
        if !data.nothing_received(created_at) && !data.finished(created_at) {
            return Err(fail(
                "CardsRelay received a payment for this order. Delete it once it is complete or refunded.",
            ));
        }
    }
    refuse_if_paid(&context.session, key, || async {
        context
            .provider_order(&stored)
            .await
            .is_ok_and(|data| data.finished(stored.view.created_at))
    })
    .await?;
    context.check()?;
    context
        .session
        .write_gift_card_rows(vec![(context.store.wallet(), format!("{ORDER}{order_id}"), None)])
        .await
        .map_err(|_| fail("Could not delete the CardsRelay order."))?;
    deletion.commit();
    state.gift_cards.forget_quote(&key);
    state.gift_cards.forget_cardsrelay_key(&key);
    Ok(())
}

pub(super) async fn cardsrelay_draft(state: &AppState, wallet_id: &str, order_id: String) -> Result<u64, AppError> {
    let context = CardsRelayContext::open(state, wallet_id).await?;
    let stored = context.stored_order(&order_id).await?;
    let key = stored.invoice_key();
    if state.gift_cards.quote_deadline(&key).is_none() || stored.view.invoice.is_none() {
        return Err(fail("The CardsRelay invoice is unavailable or has expired."));
    }
    if context.session.invoice_payment(key).await?.is_some() {
        return Err(fail("A payment was already started for this CardsRelay order."));
    }
    context.check()?;
    let draft = context.session.new_tx_draft(context.store.wallet())?;
    draft.keep_out_of_address_book();
    let id = state.sends.insert_send_draft(context.epoch, draft, Some(key))?;
    state
        .gift_cards
        .mark_cardsrelay_key(key, |k| state.sends.has_invoice_draft(k));
    Ok(id)
}

pub(super) async fn cardsrelay_broadcast(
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
    let context = CardsRelayContext::open_wallet(state, wallet).await?;
    let stored = context.stored_order(&order_id).await?;
    if stored.invoice_key() != key {
        return Err(fail("This draft belongs to a different payment flow."));
    }
    let invoice = stored
        .view
        .invoice
        .as_ref()
        .ok_or_else(|| fail("The CardsRelay invoice is unavailable."))?;
    let tx = super::send::prepared_of(state, draft, prepared)?;
    let previous = context.session.invoice_payment(key).await?;
    if previous.as_deref().is_some_and(|id| id != tx.summary().txid) {
        return Err(fail("A payment was already started for this CardsRelay order."));
    }
    if previous.is_none() {
        context
            .provider_order(&stored)
            .await?
            .verify_quote(
                invoice,
                stored.view.refund_address.as_deref(),
                context.session.network().core_network(),
            )?;
    }
    let deadline = state.gift_cards.first_dispatch_deadline(&key, previous.as_deref())?;
    context.check()?;
    let d = state.sends.for_payment(draft, Some(key))?;
    let tx = super::send::prepared_of(state, draft, prepared)?;
    invoice.verify(&tx.summary().outputs)?;
    let outcome = match deadline {
        Some(deadline) => super::send::broadcast_before(state, d, tx, prepared, key, deadline).await?,
        None => super::send::broadcast(state, d, tx, prepared, Some(key)).await?,
    };
    Ok(outcome.into())
}

#[cfg(test)]
mod tests;
