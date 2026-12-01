//! Rows the Dash DEX feature keeps in a wallet's app.sqlite scope: the
//! wallet's backup carries them, a restore puts them back, and removing the
//! wallet (Delete All included) deletes them. The app seals each value to
//! the wallet's seed before it is written here.

use std::sync::Arc;

use crate::{EngineError, NetworkSession, WalletId};

/// Every DEX row's key starts with this.
pub const DEX_PREFIX: &str = "dex.";

impl NetworkSession {
    /// `wallet`'s DEX rows, by key.
    pub async fn dex_rows(
        self: &Arc<Self>,
        wallet: WalletId,
    ) -> Result<Vec<(String, String)>, EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            let _lifecycle = this.wallet_lifecycle.hold().await;
            this.require_wallet(&wallet)?;
            let scope = wallet.to_string();
            this.appdb_op(move |db| db.settings_with_prefix(&scope, DEX_PREFIX))
                .await
        })
        .await
    }

    /// Writes (`Some`) or deletes (`None`) DEX rows of loaded wallets,
    /// durably and all in one transaction. A removal waits for the write,
    /// so none lands on a wallet it took away.
    pub async fn write_dex_rows(
        self: &Arc<Self>,
        writes: Vec<(WalletId, String, Option<String>)>,
    ) -> Result<(), EngineError> {
        if writes
            .iter()
            .any(|(_, key, _)| !key.starts_with(DEX_PREFIX) || key.len() > 256)
        {
            return Err(EngineError::InvalidArgument("not a dex row".into()));
        }
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            let _lifecycle = this.wallet_lifecycle.hold().await;
            for (wallet, _, _) in &writes {
                this.require_wallet(wallet)?;
            }
            this.appdb_op(move |db| {
                let scopes: Vec<String> = writes.iter().map(|(w, _, _)| w.to_string()).collect();
                let rows: Vec<(&str, &str, Option<&str>)> = writes
                    .iter()
                    .zip(&scopes)
                    .map(|((_, key, value), scope)| {
                        (scope.as_str(), key.as_str(), value.as_deref())
                    })
                    .collect();
                db.set_scoped_settings_durable(&rows)
            })
            .await
        })
        .await
    }
}
