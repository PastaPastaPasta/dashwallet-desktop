//! Username marketplace: browse, name details and trade history (read-only).
//!
//! The SDK (`platform_wallet::dpns_marketplace`) does the DPNS queries and
//! document-history assembly. This module wraps those into the `DashPay`
//! facade, converting SDK types to the engine's public records.

use dpp::fee::Credits;
use dpp::prelude::Identifier;
use platform_wallet::PlatformWalletError;
use platform_wallet::wallet::identity::network::{
    DpnsDomainState, DpnsNameHistoryEvent, DpnsNameHistoryEventKind,
};

use super::dashpay::DashPay;
use super::errors::PlatformError;

type NameError = super::errors::NameError;

fn pw(e: PlatformWalletError) -> NameError {
    NameError::from(PlatformError::from(e))
}

/// A DPNS name with its marketplace state, returned by browse and detail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarketplaceName {
    pub document_id: String,
    pub label: String,
    pub normalized_label: String,
    pub owner_id: String,
    pub price: Option<Credits>,
    pub created_at_ms: Option<u64>,
    pub updated_at_ms: Option<u64>,
    pub transferred_at_ms: Option<u64>,
}

impl From<DpnsDomainState> for MarketplaceName {
    fn from(d: DpnsDomainState) -> Self {
        Self {
            document_id: d
                .document_id
                .to_string(dpp::platform_value::string_encoding::Encoding::Base58),
            label: d.label,
            normalized_label: d.normalized_label,
            owner_id: d
                .owner_id
                .to_string(dpp::platform_value::string_encoding::Encoding::Base58),
            price: d.price,
            created_at_ms: d.created_at_ms,
            updated_at_ms: d.updated_at_ms,
            transferred_at_ms: d.transferred_at_ms,
        }
    }
}

/// One event in a name's trade history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarketplaceHistoryEvent {
    pub kind: MarketplaceHistoryKind,
    pub at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarketplaceHistoryKind {
    Registered,
    PriceSet {
        price: Credits,
    },
    Purchased {
        price: Credits,
        seller: String,
        buyer: String,
    },
    Transferred {
        from: String,
        to: String,
    },
}

fn id_str(id: &Identifier) -> String {
    id.to_string(dpp::platform_value::string_encoding::Encoding::Base58)
}

impl From<DpnsNameHistoryEvent> for MarketplaceHistoryEvent {
    fn from(e: DpnsNameHistoryEvent) -> Self {
        Self {
            at_ms: e.at_ms,
            kind: match e.kind {
                DpnsNameHistoryEventKind::Registered => MarketplaceHistoryKind::Registered,
                DpnsNameHistoryEventKind::PriceSet { price } => {
                    MarketplaceHistoryKind::PriceSet { price }
                }
                DpnsNameHistoryEventKind::Purchased {
                    price,
                    seller,
                    buyer,
                } => MarketplaceHistoryKind::Purchased {
                    price,
                    seller: id_str(&seller),
                    buyer: id_str(&buyer),
                },
                DpnsNameHistoryEventKind::Transferred { from, to } => {
                    MarketplaceHistoryKind::Transferred {
                        from: id_str(&from),
                        to: id_str(&to),
                    }
                }
            },
        }
    }
}

impl DashPay {
    /// Browse DPNS names by prefix, returning marketplace state.
    /// An empty prefix browses alphabetically. `start_after` is the last
    /// returned document id for cursor pagination.
    pub async fn search_marketplace_names(
        &self,
        prefix: String,
        limit: u32,
        start_after: Option<String>,
    ) -> Result<Vec<MarketplaceName>, NameError> {
        let limit = limit.min(100);
        let start_after_id = start_after
            .map(|s| {
                Identifier::from_string(&s, dpp::platform_value::string_encoding::Encoding::Base58)
                    .map_err(|_| {
                        NameError::from(PlatformError::InvalidArgument {
                            detail: "invalid start_after document id".into(),
                        })
                    })
            })
            .transpose()?;
        self.on_wallet(move |_, _, wallet| async move {
            let states = wallet
                .identity()
                .search_dpns_names_with_state(&prefix, Some(limit), start_after_id)
                .await
                .map_err(pw)?;
            Ok(states.into_iter().map(MarketplaceName::from).collect())
        })
        .await
    }

    /// Fetch the marketplace state of a single DPNS name.
    pub async fn marketplace_name_state(
        &self,
        name: String,
    ) -> Result<Option<MarketplaceName>, NameError> {
        self.on_wallet(move |_, _, wallet| async move {
            let state = wallet.identity().dpns_name_state(&name).await.map_err(pw)?;
            Ok(state.map(MarketplaceName::from))
        })
        .await
    }

    /// The trade history of a DPNS name: registrations, price changes,
    /// purchases and transfers, ordered by block time.
    pub async fn marketplace_name_history(
        &self,
        name: String,
    ) -> Result<Vec<MarketplaceHistoryEvent>, NameError> {
        self.on_wallet(move |_, _, wallet| async move {
            let events = wallet
                .identity()
                .dpns_name_history(&name)
                .await
                .map_err(pw)?;
            Ok(events
                .into_iter()
                .map(MarketplaceHistoryEvent::from)
                .collect())
        })
        .await
    }
}
