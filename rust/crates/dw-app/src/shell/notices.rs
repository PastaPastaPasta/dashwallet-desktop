//! OS notifications for payments received while a phone app is in the
//! background (docs/mobile.md, "Notifications"). The renderer's own
//! announcement (`payments/received.ts`) cannot run then: the web view is
//! paused. The same engine event drives both: `newTransactions`, live
//! (not a sync catch-up), read with `tx_notices`, keeping what the
//! renderer counts as a payment (`isReceivedPayment`).
//!
//! What it says follows the renderer's rules: no amount in discreet mode,
//! and none while the vault is locked (the amounts are sealed then).

use std::sync::atomic::{AtomicBool, Ordering};

use dw_engine::{TxNotice, TxType};
use tauri::{AppHandle, Manager, Runtime};

use crate::bridge::AppEvent;
use crate::state::AppState;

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

/// The notification's text for a batch: `None` when nothing in it is a
/// payment.
pub(crate) fn text(notices: &[TxNotice], network: &str, discreet: bool) -> Option<String> {
    let duffs: i64 = notices
        .iter()
        .filter(|n| is_payment(n))
        .map(|n| n.amount)
        .sum();
    if duffs <= 0 {
        return None;
    }
    if discreet {
        return Some("Received a payment".to_owned());
    }
    let unit = if network == "mainnet" {
        "DASH"
    } else {
        "tDASH"
    };
    let whole = duffs / 100_000_000;
    let frac = format!("{:08}", duffs % 100_000_000);
    let frac = frac.trim_end_matches('0');
    let frac = if frac.len() < 2 {
        format!("{frac:0<2}")
    } else {
        frac.to_owned()
    };
    Some(format!("Received {whole}.{frac} {unit}"))
}

/// The engine's event, seen before the renderer's queue: a live batch that
/// arrives while `background()` says so becomes a notification.
pub(crate) fn observe<R: Runtime>(app: &AppHandle<R>, event: &AppEvent, background: fn() -> bool) {
    let AppEvent::NewTransactions {
        network,
        wallet_id,
        txids,
        live,
        catch_up,
        ..
    } = event
    else {
        return;
    };
    if !background() {
        return;
    }
    let txids: Vec<_> = txids
        .iter()
        .zip(live)
        // The renderer's `toAnnounce`: all of a live batch; of a catch-up
        // batch, only what the engine learned of live.
        .filter(|(_, live)| !*catch_up || **live)
        .filter_map(|(t, _)| crate::dto::parse_txid(t).ok())
        .collect();
    let Ok(wallet) = crate::state::parse_wallet_id(wallet_id) else {
        return;
    };
    if txids.is_empty() {
        return;
    }
    let (app, network) = (app.clone(), network.clone());
    tauri::async_runtime::spawn(async move {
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
        let Some(title) = text(&notices, &network, discreet) else {
            return;
        };
        let device = state.shell.device();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            // Back in front without a `Resumed` (iOS after Control Center): the toast says it.
            if device.foreground() {
                return;
            }
            // The amount is the title: a collapsed notification shows only that, under the app's name.
            if let Err(e) = device.notify(&title, "") {
                eprintln!("dw-notices: not shown: {e:?}");
            }
        })
        .await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notice(amount: i64, tx_type: TxType, coinjoin_internal: bool) -> TxNotice {
        TxNotice {
            txid: String::new(),
            record_index: 0,
            amount,
            timestamp: None,
            tx_type,
            address: None,
            label: None,
            coinjoin_internal,
        }
    }

    #[test]
    fn only_payments_to_the_wallet_are_announced() {
        let paid = notice(150_000_000, TxType::RecvWithAddress, false);
        let from_other = notice(1_000, TxType::RecvFromOther, false);
        assert_eq!(
            text(std::slice::from_ref(&paid), "testnet", false).as_deref(),
            Some("Received 1.50 tDASH")
        );
        assert_eq!(
            text(&[paid.clone(), from_other], "mainnet", false).as_deref(),
            Some("Received 1.50001 DASH")
        );
        assert_eq!(
            text(&[paid], "testnet", true).as_deref(),
            Some("Received a payment")
        );
        for other in [
            notice(-5_000, TxType::SendToAddress, false),
            notice(5_000, TxType::RecvWithCoinJoin, false),
            notice(5_000, TxType::RecvWithAddress, true),
            notice(5_000, TxType::SendToSelf, false),
        ] {
            assert_eq!(text(&[other], "testnet", false), None);
        }
    }
}
