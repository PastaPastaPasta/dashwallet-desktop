//! Coins a wallet's store holds past the addresses its load derives.
//!
//! At load, platform-wallet-storage restores each stored coin into the funds
//! account whose pools derive its address within the default gap limits
//! (key-wallet `restore_utxos`, dashpay/platform#5724). It stores pool rows
//! only for a pool snapshot, never for the addresses SPV derives past them
//! (dashpay/platform#5723). So it leaves a coin in its stored owner, or in the
//! first funds account (BIP44), where no account can sign for it, when:
//! - only a lookahead raised after the load reaches it (a stored one, the
//!   CoinJoin recovery scan's), possibly through a spent coin's address that
//!   only that gap reaches;
//! - it lies past the default gap with no stored used address near it (a
//!   sparse coin).
//!
//! Such a coin counts in the balance but can't be spent, and a replay of its
//! block (a rescan, an abandon's rescan, a crash catch-up) credits it again
//! in the account that derives it.
//!
//! [`restore_beyond_gap`] runs after every load and lookahead raise: at
//! session open before SPV starts; at `load_wallet` after the wallet joins
//! the running SPV, whose blocks until then see the default gaps only. It
//! marks the address of every coin the store
//! holds, spent or unspent, used wherever a funds pool derives it, keeping
//! the gap, until nothing more matches. Then it looks for the rest a window
//! past each pool, from the account's own keys. Then it places each coin in
//! the account that derives its address.
//! [`reconcile_duplicates`] stays as the safety net after block events: one
//! copy per outpoint, in the account that owns the address. Nothing here
//! persists anything (`core_utxos` has no account column).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use dashcore::{Address, OutPoint, ScriptBuf};
use key_wallet::account::AccountType;
use key_wallet::managed_account::address_pool::{AddressPoolType, KeySource};
use key_wallet::managed_account::managed_account_ref::ManagedAccountRef;
use key_wallet::managed_account::managed_account_trait::ManagedAccountTrait;
use key_wallet::wallet::ManagedWalletInfo;
use key_wallet::wallet::managed_wallet_info::wallet_info_interface::WalletInfoInterface;
use key_wallet::{ChildNumber, Utxo, Wallet};

use crate::WalletId;
use crate::error::EngineError;
use crate::session::{Manager, NetworkSession, WALLET_DB_FILE};

/// How far past a pool's reach (the furthest index it holds, or would
/// generate keeping its gap) the search derives looking for a stored address
/// no pool holds; each address found opens another window. It is key-wallet's
/// largest gap limit (`address_pool::MAX_GAP_LIMIT`, 1000, also the engine's
/// `MAX_LOOKAHEAD`): a scan never derives more than a gap limit past the last
/// used address, so every coin it found lies within one window of a used
/// address, or of the start.
pub(crate) const SEARCH_WINDOW: u32 = key_wallet::managed_account::address_pool::MAX_GAP_LIMIT;

/// The search's budget per pool and restore: it derives at most this many
/// indexes past the pool's end. Coins past it stay where they were loaded,
/// counted once, and are logged.
pub(crate) const SEARCH_BUDGET: u32 = 10_000;

/// What [`restore_beyond_gap`] did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct Restored {
    /// Coins held by an account that doesn't derive them, matched to the
    /// account that does (spent ones among them are dropped, not credited).
    pub matched: usize,
    /// Coins no funds account derives within the search: they stay.
    pub unmatched: usize,
    pub unmatched_duffs: u64,
    /// Stored addresses the window search found past the pools.
    pub found: usize,
    /// [`SEARCH_BUDGET`] ended a pool's search with addresses still unfound.
    pub capped: bool,
}

/// The scripts of every coin, spent or unspent, wallet `wallet_id`'s store
/// holds, read from `wallet.sqlite` over a read-only connection
/// (SqlitePersister has no API for them).
pub(crate) fn stored_scripts(
    db_path: &Path,
    wallet_id: &[u8; 32],
) -> Result<HashSet<ScriptBuf>, rusqlite::Error> {
    let conn = rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    // A script longer than consensus allows is no address of ours: a corrupt
    // row is skipped rather than read.
    let mut stmt = conn.prepare(
        "SELECT DISTINCT script FROM core_utxos \
         WHERE wallet_id = ?1 AND is_sweep_placeholder = 0 AND length(script) <= 10000",
    )?;
    let rows = stmt.query_map([wallet_id.as_slice()], |r| r.get::<_, Vec<u8>>(0))?;
    rows.map(|r| r.map(ScriptBuf::from)).collect()
}

/// Places each coin a funds account holds without deriving its address in
/// the funds account that derives it, first extending the pools to the
/// stored coins' addresses (`stored`, spent and unspent): marking each used
/// where a pool derives it, keeping the gap, until nothing more matches;
/// then searching [`SEARCH_WINDOW`] past each pool from the account's keys,
/// within [`SEARCH_BUDGET`]. Recomputes the balance.
///
/// An error (a key derivation key-wallet refuses) leaves every coin where it
/// was; pools may have grown.
pub(crate) fn restore_beyond_gap(
    wallet: &Wallet,
    info: &mut ManagedWalletInfo,
    stored: &HashSet<ScriptBuf>,
) -> Result<Restored, key_wallet::Error> {
    let underived: Vec<Utxo> = (info.accounts.all_funding_accounts().into_iter())
        .flat_map(|a| {
            let pools = a.managed_account_type();
            (a.utxos.values()).filter(move |u| !pools.contains_address(&u.address))
        })
        .cloned()
        .collect();
    let mut wanted: HashSet<ScriptBuf> = (stored.iter().cloned())
        .chain(underived.iter().map(|u| u.txout.script_pubkey.clone()))
        .collect();
    let mut done = Restored::default();
    let mut checked: Vec<Option<u32>> = Vec::new();
    let mut searched: HashMap<(AccountType, AddressPoolType), u32> = HashMap::new();
    loop {
        let mut moved = false;
        loop {
            let marked = mark_derived(info, &mut wanted, &mut checked);
            info.restore_utxos(wallet, std::iter::empty())?;
            if !marked {
                break;
            }
            moved = true;
        }
        wanted.retain(|s| !derived_outside_funds(info, s));
        // A search already scanned a window past every pool it extended:
        // another finds something only past a pool a stored address moved.
        if wanted.is_empty() || (done.found > 0 && !moved) {
            break;
        }
        let found = search(wallet, info, &mut wanted, &mut searched, &mut done.capped);
        if found == 0 {
            break;
        }
        done.found += found;
    }
    if !underived.is_empty() {
        let count = underived.len();
        let unmatched = info.restore_utxos(wallet, underived)?;
        done.matched = count - unmatched.len();
        done.unmatched = unmatched.len();
        done.unmatched_duffs = unmatched.iter().map(|u| u.value()).sum();
    }
    info.update_balance();
    Ok(done)
}

/// Marks every `wanted` script a funds pool holds used there, and drops it
/// from `wanted`. `checked` keeps, per pool in key-wallet's funds order, the
/// highest index already looked at, so each address is looked at once.
/// True when an address was newly marked (its pool's gap moves).
fn mark_derived(
    info: &mut ManagedWalletInfo,
    wanted: &mut HashSet<ScriptBuf>,
    checked: &mut Vec<Option<u32>>,
) -> bool {
    let mut marked = false;
    let mut k = 0;
    for funds in info.accounts.all_funding_accounts_mut() {
        for pool in funds.managed_account_type_mut().address_pools_mut() {
            if checked.len() <= k {
                checked.push(None);
            }
            let from = checked[k].map_or(0, |c| c + 1);
            let hits: Vec<u32> = (pool.addresses().range(from..))
                .filter(|(_, a)| wanted.remove(&a.address.script_pubkey()))
                .map(|(i, _)| *i)
                .collect();
            for index in hits {
                marked |= (pool.address_at_index(index)).is_some_and(|a| pool.mark_used(&a));
            }
            checked[k] = pool.highest_generated().or(checked[k]);
            k += 1;
        }
    }
    marked
}

/// Whether an account other than a funds account holds `script`: a DashPay
/// contact's (watched, never ours) or a keys account's. Such a coin is not
/// looked for.
fn derived_outside_funds(info: &ManagedWalletInfo, script: &ScriptBuf) -> bool {
    (info.accounts.all_accounts().into_iter())
        .map(|a| match a {
            ManagedAccountRef::Funds(f) => (f.managed_account_type(), false),
            ManagedAccountRef::Keys(k) => (k.managed_account_type(), true),
        })
        .filter(|(t, keys)| *keys || t.is_contact_owned())
        .any(|(t, _)| {
            (t.address_pools().iter()).any(|p| {
                Address::from_script(script, p.network()).is_ok_and(|a| p.contains_address(&a))
            })
        })
}

/// Looks for the `wanted` scripts in each address pool of each funds
/// account, deriving from the account's xpub (without storing) a window of
/// [`SEARCH_WINDOW`], or the pool's gap limit if larger, past the furthest
/// index the pool holds or would generate keeping its gap, and past the gap
/// of each address found, never more than [`SEARCH_BUDGET`] indexes per pool
/// (counted in `searched`). Extends each pool up to the furthest address
/// found and marks the found ones used. Returns how many it found.
fn search(
    wallet: &Wallet,
    info: &mut ManagedWalletInfo,
    wanted: &mut HashSet<ScriptBuf>,
    searched: &mut HashMap<(AccountType, AddressPoolType), u32>,
    capped: &mut bool,
) -> usize {
    let mut found = 0;
    for account in funds_accounts(info) {
        if wanted.is_empty() {
            break;
        }
        let key_source = wallet.key_source_for_account(account);
        let KeySource::Public(xpub) = key_source else {
            continue;
        };
        let Some(a) = info.accounts.funds_account_mut(&account) else {
            continue;
        };
        for pool in a.managed_account_type_mut().address_pools_mut() {
            if wanted.is_empty() {
                break;
            }
            let branch = match pool.pool_type() {
                AddressPoolType::External => xpub.derive_pub(&[ChildNumber::Normal { index: 0 }]),
                AddressPoolType::Internal => xpub.derive_pub(&[ChildNumber::Normal { index: 1 }]),
                AddressPoolType::Absent => Ok(xpub),
                AddressPoolType::AbsentHardened => continue,
            };
            let Ok(branch) = branch else {
                continue;
            };
            let gap = pool.gap_limit();
            let window = SEARCH_WINDOW.max(gap);
            let start = pool.highest_generated().map_or(0, |h| h + 1);
            let spent = searched.entry((account, pool.pool_type())).or_insert(0);
            let ceiling = start.saturating_add(SEARCH_BUDGET.saturating_sub(*spent));
            // Where a later load's search would start: past what keeping
            // the gap generates (highest used + gap).
            let mut reach = (pool.highest_generated())
                .max(pool.highest_used().map(|u| u.saturating_add(gap)))
                .unwrap_or(gap.saturating_sub(1));
            let horizon = |reach: u32| reach.saturating_add(1).saturating_add(window).min(ceiling);
            let mut end = horizon(reach);
            let mut hits = Vec::new();
            let mut index = start;
            // As a gap-limit scan: each address found opens another window.
            while index < end && !wanted.is_empty() {
                let Ok(child) = branch.derive_pub(&[ChildNumber::Normal { index }]) else {
                    break;
                };
                let address =
                    Address::p2pkh(&dashcore::PublicKey::new(child.public_key), pool.network());
                if wanted.remove(&address.script_pubkey()) {
                    hits.push(index);
                    reach = reach.max(index.saturating_add(gap));
                    end = horizon(reach);
                }
                index += 1;
            }
            *spent += index - start;
            *capped |= index >= ceiling && !wanted.is_empty();
            let Some(&furthest) = hits.last() else {
                continue;
            };
            let next = pool.highest_generated().map_or(0, |h| h + 1);
            let count = furthest.saturating_add(1).saturating_sub(next);
            if let Err(e) = pool.generate_addresses(count, &key_source) {
                tracing::warn!(?account, error = %e, "could not extend a pool to a stored coin");
                continue;
            }
            for index in &hits {
                if let Some(a) = pool.address_at_index(*index) {
                    pool.mark_used(&a);
                }
            }
            found += hits.len();
        }
    }
    found
}

/// Keeps one copy of every outpoint that two or more funds accounts hold: the
/// one in the account whose pools contain its address. If none does, the
/// copy in the first of them in key-wallet's funds order (BIP44, BIP32,
/// CoinJoin, DashPay receiving), logged. Never removes an outpoint from its
/// owning account, nor one only one account holds. Returns the copies
/// dropped and their value, and recomputes the balance when it dropped any.
///
/// In-flight sends: a dropped copy sits in an account whose pools lack its
/// address, so no build can sign it (platform-wallet refuses it before
/// signing, `transaction.rs:817-829`) and no transaction in flight spends
/// it. The owner's copy, the only signable one, is never dropped, so a
/// reservation on it (reservations are per account, per outpoint) stays
/// valid through a reconcile between a send's selection and its broadcast.
pub(crate) fn reconcile_duplicates(info: &mut ManagedWalletInfo) -> (usize, u64) {
    let accounts = funds_accounts(info);
    let mut held: BTreeMap<OutPoint, Vec<AccountType>> = BTreeMap::new();
    for account in &accounts {
        for outpoint in info
            .accounts
            .funds_account(account)
            .expect("listed")
            .utxos
            .keys()
        {
            held.entry(*outpoint).or_default().push(*account);
        }
    }
    let (mut dropped, mut duffs) = (0, 0);
    for (outpoint, holders) in held.into_iter().filter(|(_, h)| h.len() > 1) {
        let address = info
            .accounts
            .funds_account(&holders[0])
            .expect("listed")
            .utxos[&outpoint]
            .address
            .clone();
        let keep = match holders.iter().find(|a| derives(info, a, &address)) {
            Some(owner) => *owner,
            None => {
                tracing::warn!(
                    %outpoint,
                    holders = holders.len(),
                    kept = ?holders[0],
                    "no account holding a duplicated coin derives it: kept the first copy"
                );
                holders[0]
            }
        };
        for account in holders.into_iter().filter(|a| *a != keep) {
            let removed = info
                .accounts
                .funds_account_mut(&account)
                .expect("listed")
                .utxos
                .remove(&outpoint);
            if let Some(u) = removed {
                dropped += 1;
                duffs += u.value();
            }
        }
    }
    if dropped > 0 {
        info.update_balance();
    }
    (dropped, duffs)
}

/// Whether two or more funds accounts hold one outpoint. Funds accounts
/// derive from disjoint keys, so at least one copy of a duplicate sits in an
/// account that does not derive its address: only those coins are looked
/// up. Allocates nothing past the account list.
fn has_duplicates(info: &ManagedWalletInfo) -> bool {
    let accounts = funds_accounts(info);
    accounts.iter().any(|holder| {
        let a = info.accounts.funds_account(holder).expect("listed");
        let owned = a.managed_account_type();
        (a.utxos.values())
            .filter(|u| !owned.contains_address(&u.address))
            .any(|u| {
                (accounts.iter().filter(|other| *other != holder)).any(|other| {
                    (info.accounts.funds_account(other))
                        .is_some_and(|o| o.utxos.contains_key(&u.outpoint))
                })
            })
    })
}

#[cfg(test)]
tokio::task_local! {
    /// Tests: [`NetworkSession::restore_coins`] fails in the task in scope,
    /// after reading the store, before changing any coin.
    pub(crate) static FAIL_RESTORE: ();
}

/// The wallet's funds accounts, in key-wallet's order (BIP44, BIP32,
/// CoinJoin, DashPay receiving).
fn funds_accounts(info: &ManagedWalletInfo) -> Vec<AccountType> {
    (info.accounts.all_funding_accounts().into_iter())
        .map(|a| a.managed_account_type().to_account_type())
        .collect()
}

fn derives(info: &ManagedWalletInfo, account: &AccountType, address: &Address) -> bool {
    (info.accounts.funds_account(account))
        .is_some_and(|a| a.managed_account_type().contains_address(address))
}

impl NetworkSession {
    /// Runs [`restore_beyond_gap`] on open wallet `id` with its store's coin
    /// scripts. Callers refresh the hub. An error leaves the coins where they
    /// were, so a caller about to rescan stops.
    pub(crate) async fn restore_coins(
        &self,
        manager: &Manager,
        id: WalletId,
    ) -> Result<Restored, EngineError> {
        let db_path = self.data_dir().join(WALLET_DB_FILE);
        let stored = tokio::task::spawn_blocking(move || stored_scripts(&db_path, &id.0))
            .await?
            .unwrap_or_else(|e| {
                // Only the coins the load left outside their account are
                // looked for then.
                tracing::warn!(wallet_id = %id, error = %e, "could not read the stored coin scripts");
                HashSet::new()
            });
        let wm = manager.wallet_manager_arc();
        let mut wm = wm.write().await;
        let Some((wallet, info)) = wm.get_wallet_and_info_mut(&id.0) else {
            return Ok(Restored::default());
        };
        #[cfg(test)]
        if FAIL_RESTORE.try_with(|_| ()).is_ok() {
            return Err(EngineError::Internal(
                "restoring coins past the gap: a test's failure".into(),
            ));
        }
        let done = restore_beyond_gap(wallet, &mut info.core_wallet, &stored)
            .map_err(|e| EngineError::Internal(format!("restoring coins past the gap: {e}")))?;
        if done.matched + done.found > 0 {
            tracing::info!(
                wallet_id = %id,
                matched = done.matched,
                found = done.found,
                "placed coins past the loaded pools in the accounts that derive them"
            );
        }
        if done.unmatched > 0 {
            tracing::warn!(
                wallet_id = %id,
                coins = done.unmatched,
                duffs = done.unmatched_duffs,
                window = SEARCH_WINDOW,
                budget = SEARCH_BUDGET,
                capped = done.capped,
                "coins whose address no funds account derives within the search stay where they were loaded"
            );
        }
        Ok(done)
    }

    /// Drops wallet `id`'s duplicate coins ([`reconcile_duplicates`]) after
    /// its block events, then publishes key-wallet's balance: it also undoes
    /// a doubled balance an event computed before an earlier reconcile.
    /// Looks for duplicates under the read lock first, and takes the write
    /// lock only when there are some (rare: a replay of a coin no restore
    /// placed). Under the read lock it also applies a fork truncation no
    /// event announced (`SessionHub::detect_truncation`); a drop of the
    /// header tip starts it as well. Then it drops what can never confirm
    /// and key-wallet's conflict handling left (`NetworkSession::drop_dead`).
    pub(crate) async fn reconcile_duplicate_coins(&self, id: WalletId) {
        self.drop_duplicate_coins(id).await;
        if let (Ok(_op), Ok(manager)) = (self.try_enter(), self.manager()) {
            self.drop_dead(&manager, id, None).await;
        }
    }

    async fn drop_duplicate_coins(&self, id: WalletId) {
        let Ok(manager) = self.manager() else {
            self.hub.reconcile_running(id);
            return;
        };
        let wm = manager.wallet_manager_arc();
        {
            let wm = wm.read().await;
            // Only now: key-wallet changes a wallet under the write lock, so
            // a change made while this waited is covered by this run. The
            // hub hears of a change from dash-spv's event task, which runs
            // apart from the lock and may be later: that event starts the
            // next run.
            self.hub.reconcile_running(id);
            let Some(info) = wm.get_wallet_info(&id.0) else {
                return;
            };
            let core = &info.core_wallet;
            self.hub.detect_truncation(id, core);
            if !has_duplicates(core) {
                self.hub.publish_core_balance(id, core);
                return;
            }
        }
        let mut wm = wm.write().await;
        let Some(info) = wm.get_wallet_info_mut(&id.0) else {
            return;
        };
        let core = &mut info.core_wallet;
        let (dropped, duffs) = reconcile_duplicates(core);
        if dropped > 0 {
            tracing::warn!(wallet_id = %id, dropped, duffs, "dropped coins two funds accounts held");
        }
        // An event computed before this took the lock but applied after it
        // starts another reconcile (the pending mark is cleared above).
        self.hub.publish_core_balance(id, core);
    }

    /// Hooks [`Self::reconcile_duplicate_coins`] to the hub's block events.
    pub(crate) fn attach_reconcile(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let rt = self.rt.clone();
        self.hub.attach_reconcile(Box::new(move |id| {
            let session = weak.clone();
            let _started = rt.spawn(async move {
                if let Some(session) = session.upgrade() {
                    session.reconcile_duplicate_coins(id).await;
                }
            });
            #[cfg(test)]
            if let Some(session) = weak.upgrade() {
                (session.hub.reconciles.lock().unwrap()).push(_started);
            }
        }));
    }
}
