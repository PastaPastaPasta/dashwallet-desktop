//! OS notifications while a phone app is in the background (docs/mobile.md,
//! "Notifications"): a payment received, and a contact request received or
//! accepted, as the official apps post them. The renderer's own announcement
//! (the toast, the bell) cannot run then: the web view is paused. The same
//! engine events drive both: `newTransactions`, read with `tx_notices` and
//! kept as the renderer counts a payment (`isReceivedPayment`), and
//! `dashPayNews`.
//!
//! The words are the renderer's ([`ShellTexts`], sent with `device_set_texts`
//! in the user's language): the shell holds no copy of its own, and posts
//! nothing until the renderer has sent them. What a payment says follows the
//! renderer's rules: no amount in discreet mode, nor while the vault is
//! locked (the amounts are sealed then). A tap opens what the notification
//! is about ([`super::OpenTarget`], kept by notification id in
//! `shell::mobile`).

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use dw_engine::{TxNotice, TxType};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use ts_rs::TS;

use super::OpenTarget;
use super::device::NativeDevice;
use crate::api::social::{DashPayEventInfo, EventKindName};
use crate::bridge::AppEvent;
use crate::state::AppState;

/// The words the shell shows outside the web view, in the renderer's
/// language (its i18n catalog): notifications and launcher shortcuts.
/// `{amount}` and `{who}` are filled in here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShellTexts {
    /// A payment received: "Received {amount}".
    pub received: String,
    /// A payment received, in discreet mode or while locked.
    pub received_discreet: String,
    /// "{who} sent you a contact request".
    pub request_received: String,
    /// "{who} accepted your contact request".
    pub request_accepted: String,
    /// `{who}` for a contact the wallet has no name for.
    pub someone: String,
    pub shortcut_receive: String,
    pub shortcut_send: String,
    pub shortcut_scan: String,
}

static TEXTS: Mutex<Option<ShellTexts>> = Mutex::new(None);

/// Keeps the renderer's words for the notifications.
pub(crate) fn set_texts(texts: ShellTexts) {
    *TEXTS.lock().unwrap_or_else(|e| e.into_inner()) = Some(texts);
}

fn texts() -> Option<ShellTexts> {
    TEXTS.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Discreet mode, as the renderer last reported it (`shell_sync`); on
/// until it has, so a payment before the first report shows no amount.
static DISCREET: AtomicBool = AtomicBool::new(true);

/// Follows `shell_sync`'s discreet flag.
pub(crate) fn follow_discreet(shell: &super::Shell) {
    shell.on_sync(Box::new(|sync| {
        DISCREET.store(sync.discreet, Ordering::Relaxed)
    }));
}

/// What counts as a payment to the wallet (the renderer's `isReceivedPayment`).
fn is_payment(n: &TxNotice) -> bool {
    n.amount > 0
        && !n.coinjoin_internal
        && matches!(n.tx_type, TxType::RecvWithAddress | TxType::RecvFromOther)
}

/// `duffs` as the wallet writes an amount: at least two decimals after a ".",
/// in every language (format/amount.ts), the unit after.
fn amount(duffs: i64, network: &str) -> String {
    let unit = if network == "mainnet" {
        "DASH"
    } else {
        "tDASH"
    };
    let frac = format!("{:08}", duffs % 100_000_000);
    let frac = frac.trim_end_matches('0');
    format!("{}.{frac:0<2} {unit}", duffs / 100_000_000)
}

/// A batch's notification: its text and the first payment it names;
/// `None` when nothing in it is a payment.
pub(crate) fn payment_text<'a>(
    notices: &'a [TxNotice],
    network: &str,
    discreet: bool,
    texts: &ShellTexts,
) -> Option<(String, &'a str)> {
    let payments: Vec<_> = notices.iter().filter(|n| is_payment(n)).collect();
    let first = payments.first()?;
    let duffs: i64 = payments.iter().map(|n| n.amount).sum();
    let text = if discreet {
        texts.received_discreet.clone()
    } else {
        texts.received.replace("{amount}", &amount(duffs, network))
    };
    Some((text, &first.txid))
}

/// The engine's event, seen before the renderer's queue: a live payment or
/// a contact request that arrives while `background()` says so becomes a
/// notification.
pub(crate) fn observe<R: Runtime>(app: &AppHandle<R>, event: &AppEvent, background: fn() -> bool) {
    match event {
        AppEvent::NewTransactions {
            network,
            wallet_id,
            txids,
            live,
            catch_up,
            ..
        } if background() => {
            let txids: Vec<_> = txids
                .iter()
                .zip(live)
                // The renderer's `toAnnounce`: all of a live batch; of a
                // catch-up batch, only what the engine learned of live.
                .filter(|(_, live)| !*catch_up || **live)
                .filter_map(|(t, _)| crate::dto::parse_txid(t).ok())
                .collect();
            let Ok(wallet) = crate::state::parse_wallet_id(wallet_id) else {
                return;
            };
            if txids.is_empty() {
                return;
            }
            let (app, network, wallet_id) = (app.clone(), network.clone(), wallet_id.clone());
            tauri::async_runtime::spawn(async move {
                let Some(texts) = texts() else { return };
                let Some(state) = app.try_state::<AppState>() else {
                    return;
                };
                let Some(session) = state.session_for_event().await else {
                    return;
                };
                let Ok(notices) = session.tx_notices(wallet, txids).await else {
                    return;
                };
                // After the read: a lock that came meanwhile hides the amount too.
                let locked = !matches!(
                    session.vault().status().state,
                    dw_vault::LockState::Unlocked
                        | dw_vault::LockState::UnlockedMixingOnly
                        | dw_vault::LockState::Unencrypted
                        | dw_vault::LockState::NoKeys
                );
                let discreet = locked || DISCREET.load(Ordering::Relaxed);
                let Some((title, txid)) = payment_text(&notices, &network, discreet, &texts) else {
                    return;
                };
                let target = OpenTarget::Transaction {
                    wallet_id,
                    txid: txid.to_owned(),
                };
                post(state.shell.device(), title, target).await;
            });
        }
        AppEvent::DashPayNews {
            wallet_id,
            identity,
            events,
            ..
        } if background() => {
            let (app, wallet_id, identity, events) = (
                app.clone(),
                wallet_id.clone(),
                identity.clone(),
                events.clone(),
            );
            tauri::async_runtime::spawn(async move {
                let Some(texts) = texts() else { return };
                let Some(state) = app.try_state::<AppState>() else {
                    return;
                };
                let names = state.dashpay(&wallet_id).await.ok();
                for e in events.iter().filter(|e| announced(e)) {
                    let Some(contact) = e.contact.clone() else {
                        continue;
                    };
                    let who = names
                        .as_ref()
                        .and_then(|d| crate::api::social::contact_name(d, &identity, &contact))
                        .unwrap_or_else(|| texts.someone.clone());
                    let text = request_text(e.kind, &who, &texts);
                    let target = OpenTarget::Contact {
                        wallet_id: wallet_id.clone(),
                        contact,
                    };
                    post(state.shell.device(), text, target).await;
                }
            });
        }
        _ => {}
    }
}

/// The DashPay news the official apps announce: a contact request received
/// or accepted (IOS-116; Android's DashPay channel).
fn announced(e: &DashPayEventInfo) -> bool {
    matches!(
        e.kind,
        EventKindName::RequestReceived | EventKindName::RequestAccepted
    )
}

fn request_text(kind: EventKindName, who: &str, texts: &ShellTexts) -> String {
    let template = match kind {
        EventKindName::RequestAccepted => &texts.request_accepted,
        _ => &texts.request_received,
    };
    template.replace("{who}", &isolated(who))
}

/// A name other people chose, as the renderer shows one (i18n/core.ts
/// `show`): its own direction controls dropped, and set apart from the
/// sentence when it holds right-to-left letters or had controls, so it cannot
/// reorder the words around it.
fn isolated(name: &str) -> String {
    let control = |c: char| matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}');
    let rtl = |c: char| matches!(c, '\u{200F}' | '\u{0590}'..='\u{08FF}' | '\u{FB1D}'..='\u{FDFF}' | '\u{FE70}'..='\u{FEFF}' | '\u{10800}'..='\u{10FFF}' | '\u{1E800}'..='\u{1EFFF}');
    if !name.chars().any(|c| control(c) || rtl(c)) {
        return name.to_owned();
    }
    let bare: String = name.chars().filter(|&c| !control(c)).collect();
    format!("\u{2068}{bare}\u{2069}")
}

/// Posts `title`, unless the app is back in front without a `Resumed` (iOS
/// after Control Center): the toast and the bell say it then.
async fn post(device: std::sync::Arc<dyn NativeDevice>, title: String, target: OpenTarget) {
    let _ = tauri::async_runtime::spawn_blocking(move || {
        if device.foreground() {
            return;
        }
        // The text is the title: a collapsed notification shows only that, under the app's name.
        if let Err(e) = device.notify(&title, "", Some(&target)) {
            eprintln!("dw-notices: not shown: {e:?}");
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notice(txid: &str, amount: i64, tx_type: TxType, coinjoin_internal: bool) -> TxNotice {
        TxNotice {
            txid: txid.to_owned(),
            record_index: 0,
            amount,
            timestamp: None,
            tx_type,
            address: None,
            label: None,
            coinjoin_internal,
        }
    }

    fn texts() -> ShellTexts {
        ShellTexts {
            received: "Reçu {amount}".into(),
            received_discreet: "Paiement reçu".into(),
            request_received: "{who} vous a envoyé une demande".into(),
            request_accepted: "{who} a accepté".into(),
            someone: "Quelqu'un".into(),
            shortcut_receive: "Recevoir".into(),
            shortcut_send: "Envoyer".into(),
            shortcut_scan: "Scanner".into(),
        }
    }

    #[test]
    fn payments_are_announced_in_the_renderers_words() {
        let t = texts();
        let paid = notice("a", 150_000_000, TxType::RecvWithAddress, false);
        let from_other = notice("b", 1_000, TxType::RecvFromOther, false);
        assert_eq!(
            payment_text(std::slice::from_ref(&paid), "testnet", false, &t),
            Some(("Reçu 1.50 tDASH".to_owned(), "a"))
        );
        let both = [
            notice("x", -5, TxType::SendToAddress, false),
            paid.clone(),
            from_other,
        ];
        assert_eq!(
            payment_text(&both, "mainnet", false, &t),
            Some(("Reçu 1.50001 DASH".to_owned(), "a"))
        );
        assert_eq!(
            payment_text(&[paid], "testnet", true, &t),
            Some(("Paiement reçu".to_owned(), "a"))
        );
        for other in [
            notice("c", -5_000, TxType::SendToAddress, false),
            notice("c", 5_000, TxType::RecvWithCoinJoin, false),
            notice("c", 5_000, TxType::RecvWithAddress, true),
            notice("c", 5_000, TxType::SendToSelf, false),
        ] {
            assert_eq!(payment_text(&[other], "testnet", false, &t), None);
        }
    }

    #[test]
    fn contact_requests_are_announced_by_name() {
        let t = texts();
        assert_eq!(
            request_text(EventKindName::RequestReceived, "alice", &t),
            "alice vous a envoyé une demande"
        );
        assert_eq!(
            request_text(EventKindName::RequestAccepted, "bob", &t),
            "bob a accepté"
        );
        assert_eq!(
            request_text(EventKindName::RequestAccepted, "\u{202E}evil", &t),
            "\u{2068}evil\u{2069} a accepté"
        );
        assert_eq!(
            request_text(EventKindName::RequestReceived, "דנה", &t),
            "\u{2068}דנה\u{2069} vous a envoyé une demande"
        );
        let event = |kind| DashPayEventInfo {
            id: 1,
            kind,
            contact: Some("c".into()),
            reference: None,
            at: 0,
            read_at: None,
        };
        assert!(announced(&event(EventKindName::RequestReceived)));
        assert!(announced(&event(EventKindName::RequestAccepted)));
        assert!(!announced(&event(EventKindName::ContactEstablished)));
        assert!(!announced(&event(EventKindName::PaymentReceived)));
    }
}
