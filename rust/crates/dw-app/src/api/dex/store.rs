//! Per-wallet sealed storage of Dash DEX orders in `app.sqlite` via
//! `NetworkSession::dex_rows` / `write_dex_rows`, sealed to the wallet seed.

use std::sync::Arc;

use dw_engine::{NetworkSession, WalletId};

use super::{DexOrder, fail};
use crate::error::AppError;

const ORDER_PREFIX: &str = "dex.order.";
const ORDER_PURPOSE: &str = "dex.order";

fn storage_error() -> AppError {
    fail("Could not read or save Dash DEX orders.")
}

#[derive(Clone)]
pub(super) struct DexStore {
    session: Arc<NetworkSession>,
    wallet: WalletId,
}

impl DexStore {
    pub fn new(session: Arc<NetworkSession>, wallet: WalletId) -> Self {
        Self { session, wallet }
    }

    pub async fn list(&self) -> Result<Vec<DexOrder>, AppError> {
        let rows = self
            .session
            .dex_rows(self.wallet)
            .await
            .map_err(|_| storage_error())?;
        let this = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut orders = Vec::new();
            for (key, value) in rows {
                if !key.starts_with(ORDER_PREFIX) {
                    continue;
                }
                let bytes = this
                    .session
                    .vault()
                    .open_wallet_data(&this.wallet.0, ORDER_PURPOSE, value.as_bytes())
                    .map_err(|_| storage_error())?;
                let order: DexOrder =
                    serde_json::from_slice(&bytes).map_err(|_| storage_error())?;
                orders.push(order);
            }
            orders.sort_by_key(|o| std::cmp::Reverse(o.created_at));
            Ok(orders)
        })
        .await
        .map_err(|_| storage_error())?
    }

    pub async fn save(&self, order: &DexOrder) -> Result<(), AppError> {
        let key = format!("{ORDER_PREFIX}{}", order.id);
        let plain = serde_json::to_vec(order).map_err(|_| storage_error())?;
        let this = self.clone();
        let sealed = tauri::async_runtime::spawn_blocking(move || {
            let bytes = this
                .session
                .vault()
                .seal_wallet_data(&this.wallet.0, ORDER_PURPOSE, &plain)
                .map_err(|_| storage_error())?;
            String::from_utf8(bytes).map_err(|_| storage_error())
        })
        .await
        .map_err(|_| storage_error())??;
        self.session
            .write_dex_rows(vec![(self.wallet, key, Some(sealed))])
            .await
            .map_err(|_| storage_error())
    }
}
