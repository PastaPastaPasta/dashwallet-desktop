//! Shielded spends the library saved but the engine never let leave the
//! wallet (#1716).
//!
//! The library saves a spend's record (its signed transition and the
//! nullifiers of the notes it holds) before it asks the dispatch hook, and
//! keeps its Activity row in memory only. The hook writes the spend's
//! artifact to the dispatch journal before it lets the spend be sent, and
//! `admit` lets a pass re-send only a spend whose artifact it wrote. So a
//! record whose activity has no artifact, archived or not, is a spend this
//! install never sent and will never send: the app stopped, or the hook
//! refused and the library could not retire the record, between the two
//! writes.
//!
//! After a restart such a spend still holds its notes. Here it is shown and,
//! once proven unspent, released:
//! - [`keep_rows`] gives it a pending Activity row, from the details the hook
//!   staged ([`super::shielded_pool::DispatchActivity`]) or else from its
//!   signed transition;
//! - [`holds`] lists it with the spends whose notes are held, so the status's
//!   held amount includes it;
//! - [`release`] frees its notes after a completed pass reads every one of
//!   them unspent. Only a transfer or a withdrawal to Core is released; any
//!   other kind stays held until the library's anchor prune proves it can
//!   never execute.
//!
//! The release rule: the journal holds no artifact of the spend's activity,
//! its record claims no re-send (`attempts` 0), each of its notes reads
//! unspent in the scan of the pass completed last, and the record is retired
//! under the store's write guard before the notes are cleared. It runs in
//! a pass, which no spend runs beside (`hold_passes`), so no dispatch can
//! write the artifact meanwhile. A note that reads spent or unknown, or a
//! journal or store that does not read, releases nothing.

use std::collections::BTreeSet;

use dpp::serialization::PlatformDeserializableTrusted;
use dpp::state_transition::StateTransition;
use dpp::state_transition::shielded_withdrawal_transition::accessors::ShieldedWithdrawalTransitionAccessorsV0;
use dpp::state_transition::unshield_transition::accessors::UnshieldTransitionAccessorsV0;
use dw_vault::SHIELDED_ACCOUNT;
use platform_wallet::manager::shielded_sync::{HeldNullifierState, ShieldedPassEvidence};
use platform_wallet::wallet::shielded::store::PendingRedrive;
use platform_wallet::wallet::shielded::{
    NetworkShieldedCoordinator, ShieldedActivityEntry, ShieldedActivityKind as Kind,
    ShieldedActivityStatus as Status, ShieldedDirection as Direction, ShieldedStore, SubwalletId,
};

use super::shielded_pool::{
    DispatchActivity, Hold, clear_dispatch_activity, dispatch_activity, transition_hash,
};
use crate::{NetworkSession, PlatformChange, WalletId};

/// The activities `wallet`'s journal holds an artifact of, archived ones
/// included; `None` while the journal is not open or does not read.
pub(super) async fn journaled(
    session: &NetworkSession,
    wallet: WalletId,
) -> Option<BTreeSet<[u8; 32]>> {
    if !session.leases.journal_ready() {
        return None;
    }
    match session.leases.shielded_artifacts(wallet).await {
        Ok(artifacts) => Some(artifacts.into_iter().map(|a| a.activity).collect()),
        Err(e) => {
            tracing::warn!(wallet_id = %wallet, error = %e, "the shielded artifacts could not be read");
            None
        }
    }
}

/// The note-spending records of `subwallet` whose activity `journaled` does
/// not name: spends never sent.
pub(super) fn unsent<S: ShieldedStore>(
    store: &S,
    subwallet: SubwalletId,
    journaled: &BTreeSet<[u8; 32]>,
) -> Result<Vec<PendingRedrive>, S::Error> {
    Ok((store.pending_redrives(subwallet)?.into_iter())
        .filter(|r| !r.nullifiers.is_empty() && !journaled.contains(&r.activity_id))
        .collect())
}

/// [`unsent`] spends of `wallet` as held spends, for the status.
pub(super) async fn holds(
    session: &NetworkSession,
    coordinator: &NetworkShieldedCoordinator,
    wallet: WalletId,
) -> Vec<Hold> {
    let Some(journaled) = journaled(session, wallet).await else {
        return Vec::new();
    };
    let subwallet = SubwalletId::new(wallet.0, SHIELDED_ACCOUNT);
    let records = unsent(&*coordinator.store().read().await, subwallet, &journaled);
    match records {
        Ok(records) => (records.into_iter())
            .map(|r| Hold {
                transition: transition_hash(&r.st_bytes),
                activity: r.activity_id,
                nullifiers: r.nullifiers,
            })
            .collect(),
        Err(e) => {
            tracing::warn!(wallet_id = %wallet, error = %e, "the shielded spend records could not be read");
            Vec::new()
        }
    }
}

/// Saves a pending Activity row for each [`unsent`] spend of `wallet` the
/// store has no row of. The library keeps rows in memory only, so this runs
/// at the store's open and before each pass, as the journal's rows are kept.
pub(super) async fn keep_rows(
    session: &NetworkSession,
    coordinator: &NetworkShieldedCoordinator,
    wallet: WalletId,
) {
    let subwallet = SubwalletId::new(wallet.0, SHIELDED_ACCOUNT);
    let rowless = {
        let store = coordinator.store().read().await;
        match store.pending_redrives(subwallet) {
            Ok(records) => (records.into_iter())
                .filter(|r| !r.nullifiers.is_empty())
                .filter(|r| {
                    !matches!(
                        store.get_activity_by_entry_id(subwallet, &r.activity_id),
                        Ok(Some(_))
                    )
                })
                .collect::<Vec<_>>(),
            Err(e) => {
                tracing::warn!(wallet_id = %wallet, error = %e, "the shielded spend records could not be read");
                return;
            }
        }
    };
    if rowless.is_empty() {
        return;
    }
    let Some(journaled) = journaled(session, wallet).await else {
        return;
    };
    let rowless: Vec<_> = (rowless.into_iter())
        .filter(|r| !journaled.contains(&r.activity_id))
        .collect();
    if rowless.is_empty() {
        return;
    }
    let hashes = rowless.iter().map(|r| transition_hash(&r.st_bytes)).collect();
    let mut details = dispatch_activity(session, wallet, hashes).await;
    let now = crate::events::unix_now();
    let mut store = coordinator.store().write().await;
    for record in rowless {
        if !matches!(
            store.get_activity_by_entry_id(subwallet, &record.activity_id),
            Ok(None)
        ) {
            continue;
        }
        let staged = details.remove(&transition_hash(&record.st_bytes));
        let row = row(&record, staged, now);
        if let Err(e) = store.save_activity(subwallet, &row) {
            tracing::warn!(
                wallet_id = %wallet,
                activity = %hex::encode(record.activity_id),
                error = %e,
                "an unsent shielded spend's row was not kept"
            );
        }
    }
}

/// The pending row of unsent `record`: the staged details when the hook
/// wrote them, else what its signed transition shows (a move out of the
/// pool's amount, fee included; none for a send to a shielded address).
fn row(record: &PendingRedrive, staged: Option<DispatchActivity>, now: u64) -> ShieldedActivityEntry {
    let (kind, shown, counterparty) = summary(&record.st_bytes);
    let (amount, fee, at) = match staged {
        Some(d) => (d.amount, d.fee, d.at.unwrap_or(now)),
        None => (shown, None, now),
    };
    ShieldedActivityEntry {
        id: record.activity_id,
        kind,
        direction: Direction::Out,
        amount,
        fee,
        counterparty,
        memo: None,
        block_height: None,
        status: Status::Pending,
        created_at_ms: at.saturating_mul(1000),
        min_note_position: None,
        note_cmxs: super::shielded_release::spend_output_commitments(&record.st_bytes),
        spent_nullifiers: record.nullifiers.clone(),
    }
}

/// The row kind, the public amount and the counterparty of the signed
/// spend `st_bytes`.
fn summary(st_bytes: &[u8]) -> (Kind, u64, Option<Vec<u8>>) {
    match StateTransition::deserialize_from_bytes_trusted(st_bytes) {
        Ok(StateTransition::ShieldedTransfer(_)) => (Kind::Sent, 0, None),
        Ok(StateTransition::Unshield(t)) => (Kind::Unshield, t.unshielding_amount(), None),
        Ok(StateTransition::ShieldedWithdrawal(t)) => (
            Kind::Withdrawal,
            t.unshielding_amount(),
            Some(t.output_script().as_bytes().to_vec()),
        ),
        _ => (Kind::ShieldedSpend, 0, None),
    }
}

/// Whether an unsent spend of `st_bytes` may be released here: a transfer
/// or a withdrawal to Core, which no other record of the engine's names.
fn releasable(st_bytes: &[u8]) -> bool {
    matches!(
        StateTransition::deserialize_from_bytes_trusted(st_bytes),
        Ok(StateTransition::ShieldedTransfer(_) | StateTransition::ShieldedWithdrawal(_))
    )
}

/// Releases the notes of each [`unsent`] spend of `wallets` that `evidence`'s
/// pass, completed last, reads unspent (module doc): the record retired,
/// the notes cleared and the row failed under one store write guard, then
/// the staged details removed. Run after the pass, with the passes drained.
pub(super) async fn release(
    session: &NetworkSession,
    coordinator: &NetworkShieldedCoordinator,
    evidence: &ShieldedPassEvidence,
    wallets: &[[u8; 32]],
) -> Result<(), String> {
    let pass = evidence.heights().0;
    if coordinator.last_completed_pass() != Some(pass) {
        return Ok(());
    }
    let mut failure = None;
    for &id in wallets {
        let wallet = WalletId(id);
        let subwallet = SubwalletId::new(id, SHIELDED_ACCOUNT);
        let Some(journaled) = journaled(session, wallet).await else {
            continue;
        };
        let records = unsent(&*coordinator.store().read().await, subwallet, &journaled);
        let candidates: Vec<_> = match records {
            Ok(records) => (records.into_iter())
                .filter(|r| r.attempts == 0 && releasable(&r.st_bytes))
                .collect(),
            Err(e) => {
                failure = Some(e.to_string());
                continue;
            }
        };
        if candidates.is_empty() {
            continue;
        }
        let nullifiers: Vec<_> = (candidates.iter())
            .flat_map(|r| r.nullifiers.iter().copied())
            .collect();
        let reading = coordinator.read_held_nullifiers(&nullifiers).await;
        if reading.pass_id() != Some(pass) {
            continue;
        }
        let mut released = false;
        for record in candidates {
            if !(record.nullifiers.iter())
                .all(|n| reading.state(n) == HeldNullifierState::Unspent)
            {
                continue;
            }
            match retire(coordinator, subwallet, &record).await {
                Ok(true) => {}
                Ok(false) => continue,
                Err(e) => {
                    failure = Some(e);
                    continue;
                }
            }
            released = true;
            let st_hash = transition_hash(&record.st_bytes);
            tracing::info!(
                wallet_id = %wallet,
                activity = %hex::encode(record.activity_id),
                transition = %hex::encode(st_hash),
                "an unsent shielded spend's notes were released: it was never sent and its \
                 notes read unspent"
            );
            clear_dispatch_activity(session, wallet, st_hash).await;
        }
        if released {
            session
                .hub
                .pump
                .mark_platform(wallet, [PlatformChange::Shielded]);
        }
    }
    failure.map_or(Ok(()), Err)
}

/// Retires unsent `record` and clears its notes' holds under one store write
/// guard, while the store still holds it as read and no re-send was claimed
/// (`retire_undelivered_spend` checks that durably), and fails its pending
/// row. `false` when it changed or was not retired.
async fn retire(
    coordinator: &NetworkShieldedCoordinator,
    subwallet: SubwalletId,
    record: &PendingRedrive,
) -> Result<bool, String> {
    let mut store = coordinator.store().write().await;
    let same = (store.pending_redrives(subwallet))
        .map_err(|e| e.to_string())?
        .iter()
        .any(|r| r.activity_id == record.activity_id && r.st_bytes == record.st_bytes);
    if !same
        || !(store.retire_undelivered_spend(subwallet, &record.activity_id, &[]))
            .map_err(|e| e.to_string())?
    {
        return Ok(false);
    }
    for nullifier in &record.nullifiers {
        if let Err(e) = store.clear_pending(subwallet, nullifier) {
            tracing::warn!(error = %e, "an unsent shielded spend's note hold was not cleared");
        }
    }
    if let Ok(Some(row)) = store.get_activity_by_entry_id(subwallet, &record.activity_id)
        && row.status == Status::Pending
        && let Err(e) = store.save_activity(
            subwallet,
            &ShieldedActivityEntry {
                status: Status::Failed,
                ..row
            },
        )
    {
        tracing::warn!(error = %e, "an unsent shielded spend's row was not failed");
    }
    Ok(true)
}
