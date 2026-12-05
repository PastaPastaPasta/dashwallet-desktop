//! Platform tokens of the wallet's identities (#1608), read-only.
//!
//! - **The watch list.** No Platform query lists the tokens an identity
//!   holds: balances and history are asked for by token id (the
//!   token-history contract's indexes all start with `tokenId`). The wallet
//!   asks for each token on its list: this build's shortlist for the
//!   network ([`default_tokens`]), then the ones the user added, kept in the
//!   wallet's app.sqlite scope under [`ADDED_PREFIX`] (the backup carries
//!   them, removing the wallet deletes them).
//! - **Proved reads only.** A token's contract and position, its
//!   configuration, an identity's balances and its transfers come from
//!   proved answers (`tokens_net.rs`). A balance Platform did not answer
//!   is `None`, never a guess; a proved absence is 0.
//! - **History.** A token keeps transfer documents only when its
//!   configuration says so; without them the history is `kept: false`.

use std::collections::BTreeMap;

use dpp::dashcore::Network;
use dpp::platform_value::string_encoding::Encoding;
use dpp::prelude::Identifier;
use dpp::tokens::calculate_token_id;
use futures_util::stream::{self, StreamExt};

use super::dashpay::DashPay;
use super::errors::{IdentityError, PlatformError};
use super::registration_flow::{b58, parse_identity};
use super::tokens_net::{RawTransfer, SdkTokens, TokenConfig, TokenNet};
use crate::events::unix_now;
use crate::{NetworkSession, WalletId};

/// Every user-added token's app.sqlite key starts with this; the rest is
/// the token id in base58, the value the unix seconds it was added.
pub(crate) const ADDED_PREFIX: &str = "tokens.added.";

/// The most tokens a user may add to one wallet.
pub(crate) const MAX_ADDED_TOKENS: usize = 50;

/// The most transfers a history returns.
pub(crate) const MAX_TOKEN_TRANSFERS: usize = 50;

/// Where a token on the watch list comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenSource {
    /// This build's shortlist for the network; it cannot be removed.
    Default,
    /// Added by the user.
    Added,
}

/// A token on the watch list, as its contract configures it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenInfo {
    pub token_id: String,
    pub contract_id: String,
    pub position: u16,
    /// The English singular name (the contract's default form without one).
    pub name: String,
    pub plural_name: String,
    pub decimals: u8,
    pub keeps_transfer_history: bool,
    pub source: TokenSource,
}

/// Why a token on the watch list could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenUnreadable {
    /// Platform proved it has no such token, or no configuration at the
    /// token's contract position (`invalid_argument`).
    NotFound,
    /// The answer did not verify: a proof failed, or the proved contract
    /// and position do not derive the token's id (`proof_invalid`).
    Unverified,
}

/// A token on the watch list with an identity's balance of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenBalance {
    pub token_id: String,
    pub source: TokenSource,
    /// The token as its contract configures it; `None` when it is
    /// unreadable (`unreadable` says why). The row stays, so the user can
    /// still remove a token they added.
    pub token: Option<TokenInfo>,
    /// Why `token` is `None`; `None` when the token was read.
    pub unreadable: Option<TokenUnreadable>,
    /// In the token's smallest unit: `None` when the token is unreadable
    /// or Platform gave no proved answer for it.
    pub balance: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenDirection {
    Received,
    Sent,
}

/// One transfer of a token to or from the identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenTransfer {
    /// The token-history document's id.
    pub id: String,
    pub direction: TokenDirection,
    /// The other identity: the recipient of a send, the sender of a receipt.
    pub counterparty: String,
    /// In the token's smallest unit.
    pub amount: u64,
    pub created_at_ms: Option<u64>,
    pub public_note: Option<String>,
}

/// An identity's transfers of one token, newest first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenHistory {
    pub token: TokenInfo,
    /// Whether Platform keeps this token's transfer history; without it
    /// `transfers` is empty.
    pub kept: bool,
    pub transfers: Vec<TokenTransfer>,
}

/// The most token configurations read at once.
const RESOLVE_AT_ONCE: usize = 8;

/// This build's shortlist of tokens for `network`, as base58 token ids.
/// Token ids differ per network: each has its own list, and devnets and
/// regtest have none.
pub(crate) fn default_tokens(network: Network) -> &'static [&'static str] {
    match network {
        Network::Mainnet => &[],
        Network::Testnet => &[],
        _ => &[],
    }
}

fn parse_token(token: &str) -> Result<Identifier, PlatformError> {
    Identifier::from_string(token.trim(), Encoding::Base58).map_err(|_| {
        PlatformError::InvalidArgument {
            detail: "token is not a base58 identifier".into(),
        }
    })
}

/// The refusal of a token past [`MAX_ADDED_TOKENS`]; the add sheet knows
/// it by "at most" in its text (`tokens_tests.rs` pins it).
pub(crate) fn cap_refused() -> PlatformError {
    PlatformError::InvalidArgument {
        detail: format!("at most {MAX_ADDED_TOKENS} tokens may be added"),
    }
}

fn no_token() -> PlatformError {
    PlatformError::InvalidArgument {
        detail: "Platform has no token with this id".into(),
    }
}

/// The watch list: `defaults` in their order, then `added` (stored rows,
/// `(key, value)`) by the time they were added; a row that does not parse,
/// or that repeats a token, is skipped.
pub(crate) fn watch_list(
    defaults: &[&str],
    added: &[(String, String)],
) -> Vec<(Identifier, TokenSource)> {
    let mut out: Vec<(Identifier, TokenSource)> = Vec::new();
    let mut push = |id: Identifier, source| {
        if !out.iter().any(|(seen, _)| *seen == id) {
            out.push((id, source));
        }
    };
    for token in defaults {
        if let Ok(id) = parse_token(token) {
            push(id, TokenSource::Default);
        }
    }
    let mut rows: Vec<(u64, Identifier)> = added
        .iter()
        .filter_map(|(key, value)| {
            let id = parse_token(key.strip_prefix(ADDED_PREFIX)?).ok()?;
            Some((value.parse().unwrap_or(u64::MAX), id))
        })
        .collect();
    rows.sort();
    for (_, id) in rows {
        push(id, TokenSource::Added);
    }
    out
}

/// `token` as Platform proves it: its contract and position, which must
/// derive the token's id, and its configuration there.
pub(crate) async fn resolve(
    net: &impl TokenNet,
    token: Identifier,
    source: TokenSource,
) -> Result<TokenInfo, PlatformError> {
    let (contract, position) = net.contract_info(token).await?.ok_or_else(no_token)?;
    if Identifier::new(calculate_token_id(contract.as_bytes(), position)) != token {
        return Err(PlatformError::ProofInvalid);
    }
    let TokenConfig {
        singular,
        plural,
        decimals,
        keeps_transfer_history,
    } = net
        .token_config(contract, position)
        .await?
        .ok_or_else(no_token)?;
    Ok(TokenInfo {
        token_id: b58(&token),
        contract_id: b58(&contract),
        position,
        name: singular,
        plural_name: plural,
        decimals,
        keeps_transfer_history,
        source,
    })
}

/// [`resolve`]'s answer for one row of a list: a token Platform refuses
/// is an unreadable row (`invalid_argument`: none with this id, or no
/// configuration at its position; `proof_invalid`: an answer that did not
/// verify, or a contract and position that do not derive it), any other
/// failure fails the read.
fn readable(
    resolved: Result<TokenInfo, PlatformError>,
) -> Result<Result<TokenInfo, TokenUnreadable>, PlatformError> {
    match resolved {
        Ok(info) => Ok(Ok(info)),
        Err(PlatformError::InvalidArgument { .. }) => Ok(Err(TokenUnreadable::NotFound)),
        Err(PlatformError::ProofInvalid) => Ok(Err(TokenUnreadable::Unverified)),
        Err(e) => Err(e),
    }
}

/// `identity`'s balance of each token on `list`, in the list's order;
/// balances are asked for the readable tokens only.
pub(crate) async fn balances(
    net: &impl TokenNet,
    identity: Identifier,
    list: &[(Identifier, TokenSource)],
) -> Result<Vec<TokenBalance>, PlatformError> {
    if list.is_empty() {
        return Ok(Vec::new());
    }
    let infos: Vec<Result<TokenInfo, TokenUnreadable>> = stream::iter(list.iter().copied())
        .map(|(token, source)| async move { readable(resolve(net, token, source).await) })
        .buffered(RESOLVE_AT_ONCE)
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .collect::<Result<_, _>>()?;
    let ids: Vec<Identifier> = (list.iter().zip(&infos))
        .filter(|(_, info)| info.is_ok())
        .map(|((token, _), _)| *token)
        .collect();
    let found = if ids.is_empty() {
        BTreeMap::new()
    } else {
        net.balances(identity, ids).await?
    };
    Ok(list
        .iter()
        .zip(infos)
        .map(|((token, source), info)| TokenBalance {
            token_id: b58(token),
            source: *source,
            balance: info
                .as_ref()
                .ok()
                .and_then(|_| found.get(token))
                .map(|b| b.unwrap_or(0)),
            unreadable: info.as_ref().err().copied(),
            token: info.ok(),
        })
        .collect())
}

/// `identity`'s transfers of `token`, both ways, newest first, at most
/// [`MAX_TOKEN_TRANSFERS`]; a transfer to itself is one row, sent.
pub(crate) async fn history(
    net: &impl TokenNet,
    identity: Identifier,
    token: Identifier,
    source: TokenSource,
) -> Result<TokenHistory, PlatformError> {
    let info = resolve(net, token, source).await?;
    if !info.keeps_transfer_history {
        return Ok(TokenHistory {
            token: info,
            kept: false,
            transfers: Vec::new(),
        });
    }
    let limit = MAX_TOKEN_TRANSFERS as u32;
    let mut raw = net.transfers(token, identity, false, limit).await?;
    raw.extend(net.transfers(token, identity, true, limit).await?);
    let mut seen = std::collections::BTreeSet::new();
    let mut rows: Vec<RawTransfer> = raw
        .into_iter()
        .filter(|t| (t.sender == identity || t.recipient == identity) && seen.insert(t.document))
        .collect();
    rows.sort_by_key(|t| std::cmp::Reverse((t.created_at_ms, t.document)));
    rows.truncate(MAX_TOKEN_TRANSFERS);
    let transfers = rows
        .into_iter()
        .map(|t| {
            let sent = t.sender == identity;
            TokenTransfer {
                id: b58(&t.document),
                direction: if sent {
                    TokenDirection::Sent
                } else {
                    TokenDirection::Received
                },
                counterparty: b58(if sent { &t.recipient } else { &t.sender }),
                amount: t.amount,
                created_at_ms: t.created_at_ms,
                public_note: t.public_note,
            }
        })
        .collect();
    Ok(TokenHistory {
        token: info,
        kept: true,
        transfers,
    })
}

impl DashPay {
    /// Each token on the watch list with `identity`'s proved balance, in
    /// the list's order. `identity` must be one of the wallet's
    /// (`identity.not_found`).
    pub async fn token_balances(
        &self,
        identity: String,
    ) -> Result<Vec<TokenBalance>, PlatformError> {
        let id = parse_identity(&identity)?;
        let wallet_id = self.wallet_id;
        self.on_wallet(move |session, manager, wallet| async move {
            wallet_identity(&wallet, id).await?;
            let list = token_list(&session, wallet_id).await?;
            balances(&SdkTokens(manager.sdk_arc()), id, &list).await
        })
        .await
    }

    /// `identity`'s transfers of `token`, newest first. The token must be
    /// on the watch list (`invalid_argument`).
    pub async fn token_history(
        &self,
        identity: String,
        token: String,
    ) -> Result<TokenHistory, PlatformError> {
        let id = parse_identity(&identity)?;
        let token = parse_token(&token)?;
        let wallet_id = self.wallet_id;
        self.on_wallet(move |session, manager, wallet| async move {
            wallet_identity(&wallet, id).await?;
            let list = token_list(&session, wallet_id).await?;
            let (_, source) = *list.iter().find(|(t, _)| *t == token).ok_or_else(|| {
                PlatformError::InvalidArgument {
                    detail: "the token is not on this wallet's list".into(),
                }
            })?;
            history(&SdkTokens(manager.sdk_arc()), id, token, source).await
        })
        .await
    }

    /// Adds `token` to the wallet's list once Platform proves it exists;
    /// the token as its contract configures it. A token already on the list
    /// is returned as it is; past [`MAX_ADDED_TOKENS`] `invalid_argument`.
    pub async fn add_token(&self, token: String) -> Result<TokenInfo, PlatformError> {
        let token = parse_token(&token)?;
        let wallet_id = self.wallet_id;
        let (info, listed) = self
            .on_wallet(move |session, manager, _| async move {
                let list = token_list(&session, wallet_id).await?;
                let listed = list.iter().find(|(t, _)| *t == token).map(|(_, s)| *s);
                let added = (list.iter())
                    .filter(|(_, s)| *s == TokenSource::Added)
                    .count();
                if listed.is_none() && added >= MAX_ADDED_TOKENS {
                    return Err(cap_refused());
                }
                let source = listed.unwrap_or(TokenSource::Added);
                let info = resolve(&SdkTokens(manager.sdk_arc()), token, source).await?;
                Ok((info, listed))
            })
            .await?;
        if listed.is_none()
            && !self
                .write_added(token, Some(unix_now().to_string()))
                .await?
        {
            return Err(cap_refused());
        }
        Ok(info)
    }

    /// Removes a token the user added; a shortlisted token cannot be
    /// removed (`invalid_argument`), one not on the list is a no-op.
    pub async fn remove_token(&self, token: String) -> Result<(), PlatformError> {
        let token = parse_token(&token)?;
        let network = self.session.vault.network();
        if watch_list(default_tokens(network), &[])
            .iter()
            .any(|(t, _)| *t == token)
        {
            return Err(PlatformError::InvalidArgument {
                detail: "a default token cannot be removed".into(),
            });
        }
        self.write_added(token, None).await.map(drop)
    }

    /// Writes (`Some`) or deletes one user-added row of this wallet on
    /// the engine runtime, under the session and the wallet lifecycle, so
    /// a dropped call cannot land a write after the wallet is removed. A
    /// new row past [`MAX_ADDED_TOKENS`] is not written: `false`.
    async fn write_added(
        &self,
        token: Identifier,
        value: Option<String>,
    ) -> Result<bool, PlatformError> {
        let session = std::sync::Arc::clone(&self.session);
        let wallet = self.wallet_id;
        let key = format!("{ADDED_PREFIX}{}", b58(&token));
        let written = self
            .session
            .on_runtime(async move {
                let _op = session.enter().await?;
                let _lifecycle = session.wallet_lifecycle.hold().await;
                session.require_wallet(&wallet)?;
                let scope = wallet.to_string();
                session
                    .appdb_op(move |db| {
                        if value.is_some() {
                            let rows = db.settings_with_prefix(&scope, ADDED_PREFIX)?;
                            if !rows.iter().any(|(k, _)| *k == key)
                                && rows.len() >= MAX_ADDED_TOKENS
                            {
                                return Ok(false);
                            }
                        }
                        db.set_setting_durable(&scope, &key, value.as_deref())?;
                        Ok(true)
                    })
                    .await
            })
            .await?;
        Ok(written)
    }
}

/// The wallet's watch list as stored: the network's shortlist, then the
/// user's tokens.
async fn token_list(
    session: &NetworkSession,
    wallet_id: WalletId,
) -> Result<Vec<(Identifier, TokenSource)>, PlatformError> {
    let scope = wallet_id.to_string();
    let added = session
        .appdb_op(move |db| db.settings_with_prefix(&scope, ADDED_PREFIX))
        .await?;
    Ok(watch_list(default_tokens(session.vault.network()), &added))
}

/// `id` as one of `wallet`'s identities, watched ones included.
async fn wallet_identity(
    wallet: &platform_wallet::PlatformWallet,
    id: Identifier,
) -> Result<(), PlatformError> {
    let state = crate::wallet_read::info_of(wallet).await?;
    (state.identity_manager.managed_identity(&id))
        .filter(|m| m.wallet_id == Some(wallet.wallet_id()))
        .map(drop)
        .ok_or(PlatformError::Identity(IdentityError::NotFound))
}
