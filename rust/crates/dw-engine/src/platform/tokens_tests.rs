//! `tokens.rs` against a scripted [`TokenNet`]: the watch list, proved
//! balances, a token's configuration and decimals, and the history.

use std::collections::BTreeMap;
use std::sync::Mutex;

use dpp::data_contract::associated_token::token_configuration::TokenConfiguration;
use dpp::data_contract::associated_token::token_configuration::v0::TokenConfigurationV0;
use dpp::data_contract::associated_token::token_configuration_convention::TokenConfigurationConvention;
use dpp::data_contract::associated_token::token_configuration_convention::v0::TokenConfigurationConventionV0;
use dpp::data_contract::associated_token::token_configuration_localization::TokenConfigurationLocalization;
use dpp::data_contract::associated_token::token_configuration_localization::v0::TokenConfigurationLocalizationV0;
use dpp::data_contract::associated_token::token_keeps_history_rules::TokenKeepsHistoryRules;
use dpp::data_contract::associated_token::token_keeps_history_rules::v0::TokenKeepsHistoryRulesV0;
use dpp::prelude::Identifier;
use dpp::tokens::calculate_token_id;

use super::errors::PlatformError;
use super::registration_flow::b58;
use super::tokens::{
    ADDED_PREFIX, MAX_TOKEN_TRANSFERS, TokenDirection, TokenSource, TokenUnreadable, balances,
    cap_refused, history, resolve, watch_list,
};
use super::tokens_net::{RawTransfer, TokenConfig, TokenNet, config_of};

fn id(n: u8) -> Identifier {
    Identifier::new([n; 32])
}

fn token_of(contract: Identifier, position: u16) -> Identifier {
    Identifier::new(calculate_token_id(contract.as_bytes(), position))
}

fn config(decimals: u8, kept: bool) -> TokenConfig {
    TokenConfig {
        singular: "Gem".into(),
        plural: "Gems".into(),
        decimals,
        keeps_transfer_history: kept,
    }
}

#[derive(Default)]
struct FakeNet {
    infos: BTreeMap<Identifier, (Identifier, u16)>,
    configs: BTreeMap<(Identifier, u16), TokenConfig>,
    balances: BTreeMap<Identifier, Option<u64>>,
    transfers: Vec<RawTransfer>,
    unavailable: bool,
    /// Tokens whose contract-info answer fails proof verification.
    bad_proofs: Vec<Identifier>,
    asked_balances: Mutex<Vec<Vec<Identifier>>>,
    asked_transfers: Mutex<Vec<bool>>,
}

impl FakeNet {
    fn with_token(mut self, contract: Identifier, position: u16, cfg: TokenConfig) -> Self {
        self.infos
            .insert(token_of(contract, position), (contract, position));
        self.configs.insert((contract, position), cfg);
        self
    }
}

impl TokenNet for FakeNet {
    async fn contract_info(
        &self,
        token: Identifier,
    ) -> Result<Option<(Identifier, u16)>, PlatformError> {
        if self.unavailable {
            return Err(PlatformError::Unavailable);
        }
        if self.bad_proofs.contains(&token) {
            return Err(PlatformError::ProofInvalid);
        }
        Ok(self.infos.get(&token).copied())
    }

    async fn token_config(
        &self,
        contract: Identifier,
        position: u16,
    ) -> Result<Option<TokenConfig>, PlatformError> {
        Ok(self.configs.get(&(contract, position)).cloned())
    }

    async fn balances(
        &self,
        _identity: Identifier,
        tokens: Vec<Identifier>,
    ) -> Result<BTreeMap<Identifier, Option<u64>>, PlatformError> {
        self.asked_balances.lock().unwrap().push(tokens.clone());
        Ok(tokens
            .iter()
            .filter_map(|t| self.balances.get(t).map(|b| (*t, *b)))
            .collect())
    }

    async fn transfers(
        &self,
        token: Identifier,
        identity: Identifier,
        incoming: bool,
        limit: u32,
    ) -> Result<Vec<RawTransfer>, PlatformError> {
        let _ = token;
        self.asked_transfers.lock().unwrap().push(incoming);
        let mut out: Vec<RawTransfer> = (self.transfers.iter())
            .filter(|t| {
                if incoming {
                    t.recipient == identity
                } else {
                    t.sender == identity
                }
            })
            .cloned()
            .collect();
        out.sort_by_key(|t| std::cmp::Reverse(t.created_at_ms));
        out.truncate(limit as usize);
        Ok(out)
    }
}

fn transfer(
    doc: u8,
    sender: Identifier,
    recipient: Identifier,
    amount: u64,
    at: u64,
) -> RawTransfer {
    RawTransfer {
        document: id(doc),
        sender,
        recipient,
        amount,
        created_at_ms: Some(at),
        public_note: None,
    }
}

#[test]
fn watch_list_puts_defaults_first_then_added_by_time_without_repeats() {
    let (a, b, c) = (id(1), id(2), id(3));
    let rows = vec![
        (format!("{ADDED_PREFIX}{}", b58(&c)), "200".to_owned()),
        (format!("{ADDED_PREFIX}{}", b58(&b)), "100".to_owned()),
        (format!("{ADDED_PREFIX}{}", b58(&a)), "50".to_owned()),
        (format!("{ADDED_PREFIX}not-base58!"), "10".to_owned()),
    ];
    let list = watch_list(&[&b58(&a)], &rows);
    assert_eq!(
        list,
        vec![
            (a, TokenSource::Default),
            (b, TokenSource::Added),
            (c, TokenSource::Added),
        ]
    );
    assert!(watch_list(&[], &[]).is_empty());
}

#[tokio::test]
async fn resolve_reads_the_contract_and_carries_its_decimals() {
    let contract = id(7);
    let net = FakeNet::default().with_token(contract, 2, config(8, true));
    let token = token_of(contract, 2);
    let info = resolve(&net, token, TokenSource::Added).await.unwrap();
    assert_eq!(info.token_id, b58(&token));
    assert_eq!(info.contract_id, b58(&contract));
    assert_eq!(info.position, 2);
    assert_eq!(
        (info.name.as_str(), info.plural_name.as_str()),
        ("Gem", "Gems")
    );
    assert_eq!(info.decimals, 8);
    assert!(info.keeps_transfer_history);
    assert_eq!(info.source, TokenSource::Added);
}

#[tokio::test]
async fn resolve_refuses_an_unknown_token_and_a_position_that_does_not_derive_it() {
    let net = FakeNet::default();
    let err = resolve(&net, id(9), TokenSource::Added).await.unwrap_err();
    assert_eq!(err.code(), "invalid_argument");

    let mut net = FakeNet::default().with_token(id(7), 0, config(0, false));
    let wrong = id(9);
    net.infos.insert(wrong, (id(7), 0));
    let err = resolve(&net, wrong, TokenSource::Added).await.unwrap_err();
    assert_eq!(err.code(), PlatformError::ProofInvalid.code());

    let mut net = FakeNet::default().with_token(id(7), 0, config(0, false));
    net.configs.clear();
    let err = (resolve(&net, token_of(id(7), 0), TokenSource::Added).await).unwrap_err();
    assert_eq!(err.code(), "invalid_argument");
}

#[tokio::test]
async fn balances_are_proved_answers_absence_zero_and_unanswered_none() {
    let (c1, c2, c3) = (id(1), id(2), id(3));
    let (t1, t2, t3) = (token_of(c1, 0), token_of(c2, 0), token_of(c3, 1));
    let mut net = FakeNet::default()
        .with_token(c1, 0, config(2, true))
        .with_token(c2, 0, config(0, false))
        .with_token(c3, 1, config(18, true));
    net.balances.insert(t1, Some(12_345));
    net.balances.insert(t2, None);
    let list = vec![
        (t1, TokenSource::Default),
        (t2, TokenSource::Added),
        (t3, TokenSource::Added),
    ];
    let rows = balances(&net, id(50), &list).await.unwrap();
    let got: Vec<_> = rows
        .iter()
        .map(|r| {
            (
                r.token_id.clone(),
                r.balance,
                r.token.as_ref().map(|t| t.decimals),
            )
        })
        .collect();
    assert_eq!(
        got,
        vec![
            (b58(&t1), Some(12_345), Some(2)),
            (b58(&t2), Some(0), Some(0)),
            (b58(&t3), None, Some(18)),
        ]
    );
    assert_eq!(*net.asked_balances.lock().unwrap(), vec![vec![t1, t2, t3]]);
}

#[tokio::test]
async fn a_token_platform_refuses_is_an_unreadable_row_and_asked_no_balance() {
    let (c1, c2) = (id(1), id(2));
    let (t1, missing) = (token_of(c1, 0), id(9));
    let mut net = FakeNet::default()
        .with_token(c1, 0, config(2, true))
        .with_token(c2, 3, config(0, false));
    let (mismatched, unverified) = (id(8), id(7));
    net.infos.insert(mismatched, (c2, 3));
    net.bad_proofs.push(unverified);
    net.balances.insert(t1, Some(7));
    let list = vec![
        (missing, TokenSource::Added),
        (t1, TokenSource::Default),
        (mismatched, TokenSource::Added),
        (unverified, TokenSource::Added),
    ];
    let rows = balances(&net, id(50), &list).await.unwrap();
    let got: Vec<_> = rows
        .iter()
        .map(|r| {
            let read = r.token.is_some();
            (r.token_id.clone(), r.source, read, r.unreadable, r.balance)
        })
        .collect();
    let (not_found, bad) = (
        Some(TokenUnreadable::NotFound),
        Some(TokenUnreadable::Unverified),
    );
    assert_eq!(
        got,
        vec![
            (b58(&missing), TokenSource::Added, false, not_found, None),
            (b58(&t1), TokenSource::Default, true, None, Some(7)),
            (b58(&mismatched), TokenSource::Added, false, bad, None),
            (b58(&unverified), TokenSource::Added, false, bad, None),
        ]
    );
    assert_eq!(*net.asked_balances.lock().unwrap(), vec![vec![t1]]);

    let only_missing = balances(&net, id(50), &[(missing, TokenSource::Added)]).await;
    assert_eq!(only_missing.unwrap()[0].token, None);
    assert_eq!(net.asked_balances.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn balances_of_an_empty_list_ask_nothing_and_a_failed_read_fails() {
    let net = FakeNet::default();
    assert!(balances(&net, id(50), &[]).await.unwrap().is_empty());
    assert!(net.asked_balances.lock().unwrap().is_empty());

    let net = FakeNet {
        unavailable: true,
        ..FakeNet::default()
    };
    let err = (balances(&net, id(50), &[(id(1), TokenSource::Added)]).await).unwrap_err();
    assert_eq!(err.code(), PlatformError::Unavailable.code());
}

#[tokio::test]
async fn history_of_a_token_without_kept_transfers_asks_for_none() {
    let net = FakeNet::default().with_token(id(4), 0, config(0, false));
    let h = history(&net, id(50), token_of(id(4), 0), TokenSource::Added)
        .await
        .unwrap();
    assert!(!h.kept);
    assert!(h.transfers.is_empty());
    assert!(net.asked_transfers.lock().unwrap().is_empty());
}

#[tokio::test]
async fn history_merges_both_ways_newest_first_with_a_self_transfer_once() {
    let (me, them, other) = (id(50), id(60), id(70));
    let mut net = FakeNet::default().with_token(id(4), 0, config(2, true));
    net.transfers = vec![
        transfer(1, them, me, 500, 1_000),
        transfer(2, me, them, 125, 3_000),
        transfer(3, me, me, 1, 2_000),
        transfer(4, them, other, 9, 4_000),
    ];
    let h = history(&net, me, token_of(id(4), 0), TokenSource::Default)
        .await
        .unwrap();
    assert!(h.kept);
    let got: Vec<_> = h
        .transfers
        .iter()
        .map(|t| (t.id.clone(), t.direction, t.counterparty.clone(), t.amount))
        .collect();
    assert_eq!(
        got,
        vec![
            (b58(&id(2)), TokenDirection::Sent, b58(&them), 125),
            (b58(&id(3)), TokenDirection::Sent, b58(&me), 1),
            (b58(&id(1)), TokenDirection::Received, b58(&them), 500),
        ]
    );
    assert_eq!(*net.asked_transfers.lock().unwrap(), vec![false, true]);
}

#[tokio::test]
async fn history_keeps_at_most_the_newest_transfers() {
    let (me, them) = (id(50), id(60));
    let mut net = FakeNet::default().with_token(id(4), 0, config(0, true));
    net.transfers = (0..(MAX_TOKEN_TRANSFERS as u64 * 2))
        .map(|i| {
            let mut t = transfer(0, them, me, i, i);
            t.document = Identifier::new({
                let mut b = [0u8; 32];
                b[..8].copy_from_slice(&i.to_be_bytes());
                b
            });
            t
        })
        .collect();
    let h = history(&net, me, token_of(id(4), 0), TokenSource::Added)
        .await
        .unwrap();
    assert_eq!(h.transfers.len(), MAX_TOKEN_TRANSFERS);
    assert_eq!(
        h.transfers.first().unwrap().amount,
        MAX_TOKEN_TRANSFERS as u64 * 2 - 1
    );
}

fn localized(pairs: &[(&str, &str, &str)], decimals: u8, kept: bool) -> TokenConfiguration {
    let mut v0 = TokenConfigurationV0::default_most_restrictive();
    v0.conventions = TokenConfigurationConvention::V0(TokenConfigurationConventionV0 {
        localizations: pairs
            .iter()
            .map(|(code, singular, plural)| {
                (
                    (*code).to_owned(),
                    TokenConfigurationLocalization::V0(TokenConfigurationLocalizationV0 {
                        should_capitalize: true,
                        singular_form: (*singular).to_owned(),
                        plural_form: (*plural).to_owned(),
                    }),
                )
            })
            .collect(),
        decimals,
    });
    v0.keeps_history = TokenKeepsHistoryRules::V0(
        TokenKeepsHistoryRulesV0::default_for_keeping_all_history(kept),
    );
    TokenConfiguration::V0(v0)
}

#[test]
fn config_of_prefers_english_then_any_name_then_none() {
    let both = localized(
        &[("de", "Edelstein", "Edelsteine"), ("en", "Gem", "Gems")],
        8,
        true,
    );
    assert_eq!(config_of(&both), config(8, true));

    let german = config_of(&localized(&[("de", "Edelstein", "Edelsteine")], 0, false));
    assert_eq!(
        (german.singular.as_str(), german.plural.as_str()),
        ("Edelstein", "Edelsteine")
    );
    assert!(!german.keeps_transfer_history);

    let bare = config_of(&localized(&[], 16, false));
    assert_eq!((bare.singular.as_str(), bare.decimals), ("", 16));
}

#[test]
fn the_cap_refusal_keeps_the_words_the_add_sheet_looks_for() {
    let refused = cap_refused();
    assert_eq!(refused.code(), "invalid_argument");
    assert!(refused.to_string().contains("at most 50"), "{refused}");
}
