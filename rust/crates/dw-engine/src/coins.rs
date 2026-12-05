//! Coin control: the UTXO list with labels, locks and confirmations, user
//! locks persisted in dw-appdb, and dash-qt's dust attack protection
//! (QT-068…075; docs/contracts/m1-engine.md §2.8).
//!
//! Locks are app metadata: the engine keeps "Lock unspent" and dust locks
//! in `app.sqlite` and applies them when it lists coins and builds
//! candidate sets for a payment. Into key-wallet's own lock set
//! (`ManagedWalletInfo::locked_outpoints`, where the library keeps and
//! stores masternode collaterals) the engine puts only a funding fence's
//! denomination holds ([`NetworkSession::exclude_denominations_under_fence`]),
//! and never hands those to the persister.
//!
//! The inputs of the wallet's tracked `Built` and `Broadcast` asset locks
//! read as reserved (E0-04 §2a.3's F7 mitigation, H6 part 1 in Mode B):
//! such a lock may already be on the wire, and the catch-up resends it, so
//! no engine build may spend its inputs, neither by automatic selection nor
//! by coin control. They are read with the coins, from one wallet state,
//! so the exclusion holds from the first build of a session, before any
//! resume ran, and lifts once the row reaches a proof, is consumed or is
//! untracked. Repair's "Resolve stuck funding" self-spend (§6.5, §2a.5) is
//! the one build that must spend them: its draft names exactly those
//! inputs as exempt ([`WalletCoin::self_spend_selectable`]); every other
//! build still refuses them. The inputs of a lock a funding call signed
//! whose step is unresolved read the same way once its row is gone
//! ([`WalletCoin::unresolved_lock`], review Opus O-2): the library no
//! longer reserves them, and Repair's self-spend must take one of each.
//!
//! **The coin fence** (E0-04 §2a.6, DP1-02 Sol r2 R2-04). One async mutex
//! per wallet ([`CoinFence`], [`NetworkSession::coin_fence`]) orders every
//! change of what a build may spend against every build that reads it:
//! - "Lock unspent"/"Unlock unspent" hold it across their check and
//!   persist;
//! - a coin read ([`NetworkSession::coin_snapshot`]) needs it, so dust
//!   locks are only applied under it;
//! - an engine build (a `TxDraft`'s prepare, Repair's self-spend, CoinJoin's
//!   denomination and collateral funding, "Move mixed coins") holds one
//!   fence from its coin read through its selection, its signing and the
//!   reservation of its inputs ([`crate::send::PendingSpends`], under the
//!   build's own [`crate::send::SpendOwner`], DEC-179);
//! - a library funding call holds the fence its policy check read the coins
//!   under ([`NetworkSession::fenced_coins`]) inside its call permit, until
//!   the library has tracked the lock it signed (`Built`, whose inputs then
//!   read reserved) or the call ends
//!   ([`NetworkSession::funding_call_permit`]).
//!
//! So a coin locked after a build read the coins is never signed by that
//! build: the lock waits for the build's reservation, and a build that
//! starts after the lock reads it.
//!
//! Lock order: the fence before `wallet.state()` and the wallet manager
//! (no holder of either awaits the fence), and never inside J. A holder
//! passes its fence down and never asks for it again (the mutex is not
//! reentrant). Nothing the library or SPV can run while a fence is held
//! asks for one: the changeset tap, Mode B's refresh, the fee bound, the
//! event handlers and the catch-up's resume pass read no coins through it.
//! CoinJoin sessions (denominations of the CoinJoin account, unattended)
//! read their coins under a fence they release at once and reserve their
//! inputs outside it; their final-input signing takes the fence again to
//! read the funding holds, through the signing (review P2b r7).
//!
//! `broadcast_psbt` alone takes more than one fence: those of the wallets
//! owning an input, in ascending wallet id, held through its send. Every
//! other holder takes one and waits for no other, so no cycle forms.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::str::FromStr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use dashcore::{Address, OutPoint, Txid};
use dw_appdb::{AppDb, AppDbError, GLOBAL_SCOPE, LabelKind, LockReason};
use key_wallet::Utxo;
use key_wallet::bip32::ChildNumber;
use key_wallet::managed_account::ManagedCoreFundsAccount;
use key_wallet::managed_account::address_pool::AddressInfo;
use key_wallet::managed_account::managed_account_collection::ManagedAccountCollection;
use key_wallet::managed_account::managed_account_ref::ManagedAccountRef;
use key_wallet::managed_account::managed_account_trait::ManagedAccountTrait;
use key_wallet::managed_account::transaction_record::TransactionDirection;
use key_wallet::wallet::managed_wallet_info::ManagedWalletInfo;
use key_wallet::wallet::managed_wallet_info::wallet_info_interface::WalletInfoInterface;
use platform_wallet::wallet::platform_wallet::PlatformWallet;

use crate::{EngineError, NetworkSession, WalletId};

/// Settings key of the dust protection threshold (duffs; absent = off).
pub const DUST_PROTECTION_KEY: &str = "dust_protection_threshold";
/// dash-qt's range for the threshold (QT-075).
pub const DUST_PROTECTION_MAX: u64 = 1_000_000;

/// Settings key for Dash Core's `-spendzeroconfchange` (QT-065).
/// Absent or `"1"` = on (default, matching Core); `"0"` = off.
pub const SPEND_UNCONFIRMED_CHANGE_KEY: &str = "spend_unconfirmed_change";

/// Wall clock in UNIX seconds.
pub(crate) fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The wallet's own record of `address` (its derivation path and key), if
/// it is one of the wallet's derived addresses. A DashPay contact's
/// external account holds the contact's addresses, derived from the
/// contact's xpub (the library's `is_contact_owned`): they are not the
/// wallet's, so a payment to one leaves it, every cap counts it, and the
/// wallet neither signs for one nor claims it in a PSBT (MG-05 D19).
pub(crate) fn own_address_info(info: &ManagedWalletInfo, address: &Address) -> Option<AddressInfo> {
    own_accounts(info).find_map(|account| account.get_address_info(address))
}

/// [`own_address_info`] in an account that holds funds. key-wallet tracks
/// no coin in a keys-only account (identity, asset-lock, DIP-3 provider
/// keys), so a payment to one of its addresses leaves the wallet: every
/// cap counts it and it shows going out (MG-04 D55).
pub(crate) fn own_funds_address_info(
    info: &ManagedWalletInfo,
    address: &Address,
) -> Option<AddressInfo> {
    own_accounts(info)
        .filter(|account| account.as_funds().is_some())
        .find_map(|account| account.get_address_info(address))
}

fn own_accounts(info: &ManagedWalletInfo) -> impl Iterator<Item = ManagedAccountRef<'_>> {
    info.all_managed_accounts()
        .into_iter()
        .filter(|account| !account.managed_account_type().is_contact_owned())
}

/// Whether `address` is one of the wallet's derived addresses
/// ([`own_address_info`]).
pub(crate) fn wallet_owns(info: &ManagedWalletInfo, address: &Address) -> bool {
    own_address_info(info, address).is_some()
}

/// Whether a payment to `address` stays in the wallet's funds
/// ([`own_funds_address_info`]).
pub(crate) fn wallet_funds_address(info: &ManagedWalletInfo, address: &Address) -> bool {
    own_funds_address_info(info, address).is_some()
}

/// One unspent output of the wallet with what coin control shows about it.
#[derive(Debug, Clone)]
pub(crate) struct WalletCoin {
    pub utxo: Utxo,
    /// Held by an account a plain send funds from (BIP44, BIP32, DashPay
    /// receiving), as opposed to CoinJoin.
    pub send_account: bool,
    pub coinjoin_account: bool,
    /// A denomination on the CoinJoin account or a BIP44 receive or change
    /// address: Dash Core would count it as mixed or still mixing.
    pub counted_denomination: bool,
    /// On an internal (change) chain.
    pub is_change: bool,
    pub block_time: Option<u64>,
    pub chain_locked: bool,
    /// The funding transaction spent none of the wallet's coins (or, when
    /// key-wallet no longer has the record, the coin is not change).
    pub foreign_incoming: bool,
    /// Locked by the user or by dust protection (`dust_locked` says which).
    pub user_locked: bool,
    /// The lock is dust protection's (QT-075), not the user's.
    pub dust_locked: bool,
    pub reserved: bool,
    /// Reserved only by an active CoinJoin mixing session (`SpendOwner::Mixing`).
    pub mixing_held: bool,
    /// Handed to a coordinator. With other reservations absent, the
    /// user may replace the possible spend with a self-payment.
    pub coinjoin_handoff: Option<crate::coinjoin::CoinJoinHandoff>,
    /// Reserved only as the input of a tracked `Built` or `Broadcast`
    /// asset lock, or of an unresolved signed one (module doc), not by a
    /// payment of the engine.
    pub lock_input: bool,
    /// An input of an asset lock a funding call signed, whose funding step
    /// reads neither `Sent` nor `NotSent`, and of no tracked pending lock:
    /// nothing reserves it in the library (review Opus O-2).
    pub unresolved_lock: bool,
    /// Reserved while its transaction's event hasn't reached the history
    /// ([`NetworkSession::coin_snapshot`]).
    pub awaiting_history: bool,
    /// Kept out of spending and every balance, and why
    /// ([`crate::withhold`]): reserved as well, so every rule that skips a
    /// reserved coin skips it.
    pub excluded: Option<crate::ExclusionReason>,
}

impl WalletCoin {
    /// Dash Core `IsTrusted`: confirmed, InstantSend-locked, or our own
    /// unconfirmed change.
    fn trusted(&self) -> bool {
        self.utxo.is_confirmed || self.utxo.is_instantlocked || self.utxo.is_trusted
    }

    /// Spendable now without coin control: trusted, neither locked nor
    /// reserved, a denomination included.
    pub(crate) fn trusted_spendable(&self, height: u32) -> bool {
        self.utxo.is_spendable(height) && self.trusted() && !self.user_locked && !self.reserved
    }

    /// Eligible for automatic selection in an ordinary payment.
    pub(crate) fn auto_selectable(&self, height: u32) -> bool {
        self.trusted_spendable(height) && !self.counted_denomination
    }

    pub(crate) fn asset_lock_selectable(&self, height: u32) -> bool {
        self.send_account
            && !self.counted_denomination
            && (self.utxo.is_confirmed || self.utxo.is_instantlocked)
            && self.chosen_selectable(height)
    }

    /// Eligible when picked by hand (coin control may spend untrusted
    /// unconfirmed coins, never locked, reserved or immature ones).
    pub(crate) fn chosen_selectable(&self, height: u32) -> bool {
        self.utxo.is_spendable(height) && !self.user_locked && !self.reserved
    }

    /// Eligible for Repair's self-spend when the draft exempts it (E0-04
    /// §6.5): as when picked by hand, except that a tracked asset lock's
    /// reservation does not hold it back.
    pub(crate) fn self_spend_selectable(&self, height: u32) -> bool {
        self.utxo.is_spendable(height) && !self.user_locked && (!self.reserved || self.lock_input)
    }
}

/// Every unspent output of a wallet at its processed height.
#[derive(Debug, Clone)]
pub(crate) struct CoinSnapshot {
    pub height: u32,
    pub coins: Vec<WalletCoin>,
    /// Full exclusion map before unlisted reasons (`ForkKeptLock`,
    /// `RescanHold`, `Defeated`) are pruned from `coins`.
    pub excluded: crate::withhold::Exclusions,
    /// Excluded coins this wallet signed into a CoinJoin round whose
    /// transaction the network locked before the wallet saw it
    /// (`SessionHub::signed_round_inputs`): not in `coins`, counted only in
    /// the CoinJoin balances, reserved and with no handoff to return.
    pub in_round: Vec<WalletCoin>,
}

/// Why a funding-account coin holds a library funding build back (E0-04
/// §2a.6): the pinned asset-lock builder takes no exclusion set, so it
/// would select the coin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum CoinHold {
    /// An input of a pending payment of the engine: it clears when the
    /// payment settles or is released.
    Reserved,
    /// "Lock unspent" by the user.
    UserLock,
    /// Dust protection's lock. Spending the coin would link its address to
    /// the wallet's others (the lock's purpose), so it is not exempted; the
    /// UI can offer "release this dust coin".
    DustLock,
    /// An input of an asset lock a funding call signed whose step is not
    /// resolved, its row gone (review Opus O-2): spent by another lock, it
    /// would leave Repair no input of it to take. It clears once Repair's
    /// self-spend resolves the step, or its lock is proved.
    UnresolvedLock,
    /// A coin of a masternode collateral amount whose transaction's event
    /// hasn't reached the history: it may be a ProRegTx's collateral.
    AwaitingHistory,
}

/// One coin that holds a funding build back, for the refusal to name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HeldCoin {
    pub outpoint: OutPoint,
    pub value: u64,
    pub hold: CoinHold,
}

impl CoinSnapshot {
    /// The coins no lock, reservation or hold keeps back: all a library
    /// funding under this read's fence may spend.
    pub(crate) fn free_outpoints(&self) -> HashSet<OutPoint> {
        (self.coins.iter())
            .filter(|c| {
                !(c.reserved || c.user_locked || c.dust_locked || c.unresolved_lock)
                    && !(c.send_account && c.counted_denomination)
            })
            .map(|c| c.utxo.outpoint)
            .collect()
    }

    /// The coins of the funding accounts (BIP44, BIP32, DashPay receiving)
    /// the user or dust protection locked, or a pending payment of the
    /// engine reserves: what the library's asset-lock builder does not see.
    /// DP1-02's funding refuses while any stands, naming each with its
    /// hold, checked under the fence its call permit then holds (module
    /// doc). A coin both reserved and locked reads `Reserved`: releasing
    /// its lock would not free it. A tracked lock's input (`lock_input`) is
    /// not among them: the library reserves those itself. An unresolved
    /// signed lock's input is ([`CoinHold::UnresolvedLock`]). An excluded
    /// coin is not either: the funding's fence locks it in key-wallet for
    /// the build ([`NetworkSession::exclude_denominations_under_fence`]).
    pub(crate) fn held_funding_coins(&self) -> impl Iterator<Item = HeldCoin> + '_ {
        self.coins
            .iter()
            .filter(|c| c.send_account && c.excluded.is_none())
            .filter_map(|c| {
                let hold = if c.awaiting_history {
                    CoinHold::AwaitingHistory
                } else if c.reserved && !c.lock_input {
                    CoinHold::Reserved
                } else if c.unresolved_lock {
                    CoinHold::UnresolvedLock
                } else if c.dust_locked {
                    CoinHold::DustLock
                } else if c.user_locked {
                    CoinHold::UserLock
                } else {
                    return None;
                };
                Some(HeldCoin {
                    outpoint: c.utxo.outpoint,
                    value: c.utxo.value(),
                    hold,
                })
            })
    }
}

type ManagerArc = Arc<
    tokio::sync::RwLock<
        platform_wallet::key_wallet_manager::WalletManager<platform_wallet::PlatformWalletInfo>,
    >,
>;

struct TempUtxoLocks {
    wm: ManagerArc,
    hub: Arc<crate::events::SessionHub>,
    wallet_id: [u8; 32],
    outpoints: Vec<OutPoint>,
    rt: tokio::runtime::Handle,
}

/// Takes `outpoints` out of wallet `wallet_id`'s lock set, held or spent
/// since; returns the wallet, its balances recomputed, when one was in it.
fn unlock_temp_utxos<'a>(
    wm: &'a mut platform_wallet::key_wallet_manager::WalletManager<
        platform_wallet::PlatformWalletInfo,
    >,
    wallet_id: &[u8; 32],
    outpoints: &[OutPoint],
) -> Option<&'a ManagedWalletInfo> {
    let info = wm.get_wallet_info_mut(wallet_id)?;
    let mut changed = false;
    for op in outpoints {
        changed |= info.core_wallet.unlock_outpoint(op);
    }
    changed.then(|| {
        info.core_wallet.update_balance();
        &info.core_wallet
    })
}

impl TempUtxoLocks {
    /// Unlocks the coins and, under the same manager guard, hands the
    /// recomputed balances to the hub, which would otherwise keep the last
    /// event's until the next one.
    fn release(
        &self,
        wm: &mut platform_wallet::key_wallet_manager::WalletManager<
            platform_wallet::PlatformWalletInfo,
        >,
    ) {
        if let Some(core) = unlock_temp_utxos(wm, &self.wallet_id, &self.outpoints) {
            (self.hub).apply_balance_read(WalletId(self.wallet_id), core);
        }
    }
}

/// Proof that the caller holds a wallet's coin fence (module doc): no
/// coin lock, dust lock, reservation or other build of the wallet changes
/// what may be spent until it is dropped. Taken with
/// [`NetworkSession::coin_fence`].
pub struct CoinFence {
    wallet: WalletId,
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    /// The coins the last read under this fence found free
    /// ([`CoinSnapshot::free_outpoints`]): a library funding that keeps the
    /// fence signs no other ([`crate::platform::signers::CountingFundingSigner`]).
    checked: std::sync::Mutex<Option<Arc<HashSet<OutPoint>>>>,
    temp_locks: std::sync::Mutex<Option<TempUtxoLocks>>,
}

impl CoinFence {
    pub fn wallet_id(&self) -> WalletId {
        self.wallet
    }

    /// The coins the last read under this fence found free, if it read any.
    pub(crate) fn checked_coins(&self) -> Option<Arc<HashSet<OutPoint>>> {
        self.checked
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn record_checked(&self, free: HashSet<OutPoint>) {
        *self.checked.lock().unwrap_or_else(|p| p.into_inner()) = Some(Arc::new(free));
    }

    fn add_temp_locks(&self, locks: TempUtxoLocks) {
        let mut slot = self.temp_locks.lock().unwrap_or_else(|p| p.into_inner());
        match slot.as_mut() {
            Some(held) => held.outpoints.extend(locks.outpoints),
            None => *slot = Some(locks),
        }
    }
}

impl Drop for CoinFence {
    fn drop(&mut self) {
        let locks = self
            .temp_locks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        let Some(locks) = locks else { return };
        if let Ok(mut wm) = locks.wm.try_write() {
            locks.release(&mut wm);
        } else {
            let guard = self.guard.take();
            let rt = locks.rt.clone();
            rt.spawn(async move {
                let mut wm = locks.wm.write().await;
                locks.release(&mut wm);
                drop(wm);
                drop(guard);
            });
        }
    }
}

impl std::fmt::Debug for CoinFence {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CoinFence")
            .field("wallet", &self.wallet)
            .finish_non_exhaustive()
    }
}

/// The session's coin fences, one per wallet, made on first use.
#[derive(Default)]
pub(crate) struct CoinFences {
    fences: std::sync::Mutex<HashMap<WalletId, Arc<tokio::sync::Mutex<()>>>>,
    /// Tests: holds the next `TxDraft` prepare after its coin read, its
    /// fence held.
    #[cfg(test)]
    pub(crate) pause_prepare: std::sync::Mutex<Option<Arc<TestPause>>>,
    /// Tests: holds the next PSBT broadcast after its peer wait, before it
    /// takes the coin fences.
    #[cfg(test)]
    pub(crate) pause_broadcast: std::sync::Mutex<Option<Arc<TestPause>>>,
    /// Tests: holds the next PSBT broadcast between a wallet's lookup and
    /// its ownership read.
    #[cfg(test)]
    pub(crate) pause_ownership: std::sync::Mutex<Option<Arc<TestPause>>>,
    /// Tests: holds the next masternode row write after its reservation,
    /// its fence held: a shared session's (`start_shared`, `join_shared`,
    /// MG-04b D63) or a ProTx operation's (`save_operation`, BL-352).
    #[cfg(test)]
    pub(crate) pause_row_write: std::sync::Mutex<Option<Arc<TestPause>>>,
}

/// A one-shot pause point for tests.
#[cfg(test)]
#[derive(Default)]
pub(crate) struct TestPause {
    pub(crate) reached: std::sync::atomic::AtomicBool,
    pub(crate) release: tokio::sync::Notify,
    /// Set by [`Self::hold_then`] once the held work has run.
    pub(crate) done: std::sync::atomic::AtomicBool,
    gate: std::sync::Mutex<()>,
    signal: std::sync::Condvar,
}

#[cfg(test)]
impl TestPause {
    /// Marks the pause reached and wakes [`Self::wait_reached`].
    pub(crate) fn mark_reached(&self) {
        let _gate = self
            .gate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.reached
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.signal.notify_all();
    }

    /// Marks the pause reached and blocks until it is released. On a
    /// blocking-pool thread of the runtime.
    pub(crate) fn hold(&self) {
        self.mark_reached();
        tokio::runtime::Handle::current().block_on(self.release.notified());
    }

    /// [`Self::hold`], then runs `f` and marks the held work done.
    pub(crate) fn hold_then<R>(&self, f: impl FnOnce() -> R) -> R {
        self.hold();
        let done = f();
        self.done.store(true, std::sync::atomic::Ordering::SeqCst);
        done
    }
}

#[cfg(test)]
tokio::task_local! {
    /// Tests: holds the first [`NetworkSession::appdb_op`] job of the task
    /// in scope before it runs.
    pub(crate) static HOLD_APPDB_JOB: Arc<TestPause>;
    /// Tests: the gate's holds for the operations of the task in scope.
    pub(crate) static GATE_HOLDS: Arc<GateHolds>;
}

/// Tests: where [`crate::gate::OpGate::enter`] holds an operation of the
/// task in the scope of [`GATE_HOLDS`], and what it saw there.
#[cfg(test)]
#[derive(Default)]
pub(crate) struct GateHolds {
    /// Before it is admitted: its read lock taken, the gate not closed.
    pub(crate) entering: std::sync::Mutex<Option<Arc<TestPause>>>,
    /// Admitted, between its last two loads.
    pub(crate) between_loads: std::sync::Mutex<Option<Arc<TestPause>>>,
    /// How often it was admitted, saw the pause and backed off.
    pub(crate) backed_off: std::sync::atomic::AtomicUsize,
}

/// Tests: the pause of the first app.sqlite job of a task in the scope of
/// [`HOLD_APPDB_JOB`], until it is reached.
#[cfg(test)]
pub(crate) fn held_appdb_job() -> Option<Arc<TestPause>> {
    HOLD_APPDB_JOB
        .try_with(Arc::clone)
        .ok()
        .filter(|p| !p.reached.load(std::sync::atomic::Ordering::SeqCst))
}

/// [`NetworkSession::appdb_op`] on `db`, for a future that must own it.
pub(crate) async fn appdb_job<T, F>(db: Arc<AppDb>, f: F) -> Result<T, EngineError>
where
    F: FnOnce(&AppDb) -> Result<T, AppDbError> + Send + 'static,
    T: Send + 'static,
{
    #[cfg(test)]
    let pause = held_appdb_job();
    tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        if let Some(pause) = pause {
            return pause.hold_then(|| f(&db));
        }
        f(&db)
    })
    .await?
    .map_err(EngineError::from)
}

impl CoinFences {
    fn map(&self) -> std::sync::MutexGuard<'_, HashMap<WalletId, Arc<tokio::sync::Mutex<()>>>> {
        self.fences.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Waits for `wallet`'s fence.
    pub(crate) async fn acquire(&self, wallet: WalletId) -> CoinFence {
        let fence = Arc::clone(self.map().entry(wallet).or_default());
        CoinFence {
            wallet,
            guard: Some(fence.lock_owned().await),
            checked: std::sync::Mutex::new(None),
            temp_locks: std::sync::Mutex::new(None),
        }
    }

    /// `wallet`'s fence if no one holds it now.
    pub(crate) fn try_acquire(&self, wallet: WalletId) -> Option<CoinFence> {
        let fence = Arc::clone(self.map().entry(wallet).or_default());
        Some(CoinFence {
            wallet,
            guard: Some(fence.try_lock_owned().ok()?),
            checked: std::sync::Mutex::new(None),
            temp_locks: std::sync::Mutex::new(None),
        })
    }

    /// Drops a removed or unloaded wallet's fence unless it is held or
    /// awaited (a new one for the same id would let two holders in).
    pub(crate) fn forget(&self, wallet: &WalletId) {
        let mut map = self.map();
        if map.get(wallet).is_some_and(|f| Arc::strong_count(f) == 1) {
            map.remove(wallet);
        }
    }

    /// Tests: the pause point of a prepare that holds its fence.
    pub(crate) async fn prepare_pause_point(&self) {
        #[cfg(test)]
        pause_at(&self.pause_prepare).await;
    }

    /// Tests: the pause point of a PSBT broadcast past its peer wait.
    pub(crate) async fn broadcast_pause_point(&self) {
        #[cfg(test)]
        pause_at(&self.pause_broadcast).await;
    }
}

#[cfg(test)]
pub(crate) async fn pause_at(slot: &std::sync::Mutex<Option<Arc<TestPause>>>) {
    let pause = slot.lock().unwrap_or_else(|p| p.into_inner()).take();
    if let Some(pause) = pause {
        pause.mark_reached();
        pause.release.notified().await;
    }
}

/// UTXO list filter (contract `UtxoFilter`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CoinFilter {
    pub include_locked: bool,
    pub fully_mixed_only: bool,
    pub min_confirmations: Option<u32>,
}

/// One row of the coin control list (contract `Utxo`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoinInfo {
    pub outpoint: OutPoint,
    pub address: String,
    pub amount: u64,
    pub confirmations: u32,
    pub block_height: Option<u32>,
    /// Block time; `None` while unconfirmed or once the record was pruned.
    pub timestamp: Option<u64>,
    pub instant_locked: bool,
    pub chain_locked: bool,
    pub user_locked: bool,
    pub reserved: bool,
    pub label: Option<String>,
    pub is_change: bool,
    pub is_coinbase: bool,
    pub coinjoin_denominated: bool,
    /// Rounds of a CoinJoin denomination (input-chain walk); `None` for
    /// other coins and unknown chains ("n/a").
    pub coinjoin_rounds: Option<u32>,
    pub spendable: bool,
    /// Can fund an ordinary asset lock under the library's final-input policy.
    pub asset_lock_spendable: bool,
    /// Kept out of spending and every balance, and why
    /// ([`crate::withhold`]).
    pub excluded: Option<crate::ExclusionReason>,
    /// An output or input of a payment the restore holds while it is
    /// unproven (`restore_gate`, H1): neither offered nor counted as
    /// spendable until it is mined, dropped or abandoned.
    pub pending_unproven: bool,
}

/// `(txid display hex, vout)`, the dw-appdb key of an outpoint.
fn lock_key(o: &OutPoint) -> (String, u32) {
    (o.txid.to_string(), o.vout)
}

fn is_internal_path(path: &key_wallet::DerivationPath) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() >= 2 && p[p.len() - 2] == ChildNumber::Normal { index: 1 }
}

fn collect(
    coins: &mut Vec<WalletCoin>,
    account: &ManagedCoreFundsAccount,
    send_account: bool,
    coinjoin_account: bool,
    network: key_wallet::Network,
) {
    for utxo in account.utxos.values() {
        let txid = utxo.outpoint.txid;
        let record = account.transactions().get(&txid);
        let path = account
            .get_address_info(&utxo.address)
            .map(|info| info.path);
        let is_change = !coinjoin_account && path.as_ref().is_some_and(is_internal_path);
        let counted_denomination = dw_coinjoin::denoms::is_denominated(utxo.value())
            && (coinjoin_account
                || path
                    .as_ref()
                    .is_some_and(|p| dw_vault::is_bip44_address(p, network)));
        coins.push(WalletCoin {
            utxo: utxo.clone(),
            send_account,
            coinjoin_account,
            counted_denomination,
            is_change,
            block_time: record
                .and_then(|r| r.context.block_info())
                .map(|b| u64::from(b.timestamp())),
            chain_locked: record.is_some_and(|r| r.context.is_chain_locked())
                || account.transaction_is_finalized(&txid),
            // key-wallet drops the record of a ChainLocked transaction
            // (only its txid survives), so the direction is often gone by
            // the time coins are read. Without it, a coin on a receiving
            // (non-change) address counts as foreign: dust protection then
            // locks it, and the user can unlock it.
            foreign_incoming: record.map_or(!is_change, |r| {
                r.direction == TransactionDirection::Incoming
            }),
            user_locked: false,
            dust_locked: false,
            reserved: false,
            mixing_held: false,
            coinjoin_handoff: None,
            lock_input: false,
            unresolved_lock: false,
            awaiting_history: false,
            excluded: None,
        });
    }
}

/// The inputs of the tracked asset locks that may be sent (`Built`,
/// `Broadcast`): reserved for them (module doc).
pub(crate) fn pending_lock_inputs<'a>(
    locks: impl IntoIterator<Item = &'a platform_wallet::TrackedAssetLock>,
) -> HashSet<OutPoint> {
    locks
        .into_iter()
        .filter(|l| crate::platform::lease::TrackedStatus::from(&l.status).pending())
        .flat_map(|l| l.transaction.input.iter().map(|i| i.previous_output))
        .collect()
}

/// The funding accounts: BIP44, BIP32 and DashPay receiving, which
/// platform-wallet's `ASSET_LOCK_FUNDING_SOURCES` pools (CoinJoin accounts
/// are no funding source).
fn funding_accounts(
    accounts: &ManagedAccountCollection,
) -> impl Iterator<Item = &ManagedCoreFundsAccount> {
    accounts
        .standard_bip44_accounts
        .values()
        .chain(accounts.standard_bip32_accounts.values())
        .chain(accounts.dashpay_receival_accounts.values())
}

/// Reads every funds account of `info` (key-wallet state only).
pub(crate) fn read_coins(info: &ManagedWalletInfo) -> CoinSnapshot {
    let accounts = &info.accounts;
    let mut coins = Vec::new();
    let network = info.network();
    for a in funding_accounts(accounts) {
        collect(&mut coins, a, true, false, network);
    }
    for a in accounts.coinjoin_accounts.values() {
        collect(&mut coins, a, false, true, network);
    }
    CoinSnapshot {
        height: info.last_processed_height(),
        coins,
        excluded: Default::default(),
        in_round: Vec::new(),
    }
}

fn parse_threshold(value: Option<String>) -> Result<Option<u64>, AppDbError> {
    value
        .map(|v| {
            v.parse::<u64>()
                .map_err(|_| AppDbError::Corrupt(format!("{DUST_PROTECTION_KEY} {v:?}")))
        })
        .transpose()
}

/// Whether the wallet holds `txid` as ChainLocked in any of its funds
/// accounts: its record's context, or the finalized txid key-wallet keeps
/// once it drops a ChainLocked record (as [`collect`] reads a coin's).
pub(crate) fn tx_chain_locked(info: &ManagedWalletInfo, txid: &Txid) -> bool {
    let accounts = &info.accounts;
    let locked = |a: &ManagedCoreFundsAccount| {
        a.transactions()
            .get(txid)
            .is_some_and(|r| r.context.is_chain_locked())
            || a.transaction_is_finalized(txid)
    };
    funding_accounts(accounts).any(locked) || accounts.coinjoin_accounts.values().any(locked)
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum UnsettledSpend {
    Mempool,
    InstantSend,
    Mined,
}

/// The transactions of the funding accounts (BIP44, BIP32, DashPay
/// receiving) that spend one of the wallet's coins and are not ChainLocked
/// yet. Repair's self-spend waits for none (`platform/lease/repair.rs`):
/// a coin such a transaction spends is no coin of the self-spend, so a lost
/// asset lock that conflicts only with it is not beaten by the self-spend.
pub(crate) fn unsettled_spends(info: &ManagedWalletInfo) -> BTreeMap<Txid, UnsettledSpend> {
    use key_wallet::transaction_checking::TransactionContext;
    let mut out = BTreeMap::new();
    for r in (funding_accounts(&info.accounts))
        .flat_map(|a| a.transactions().values())
        .filter(|r| !r.input_details.is_empty())
    {
        let state = match r.context {
            TransactionContext::Mempool => UnsettledSpend::Mempool,
            TransactionContext::InstantSend(_) => UnsettledSpend::InstantSend,
            TransactionContext::InBlock(_) => UnsettledSpend::Mined,
            TransactionContext::InChainLockedBlock(_) => continue,
        };
        let entry = out.entry(r.txid).or_insert(state);
        *entry = (*entry).max(state);
    }
    out
}

/// The coins of exactly a masternode collateral amount whose funding
/// transaction `wallet`'s history neither holds nor held a coin of at its
/// last clean load ([`NetworkSession::coin_snapshot`]).
fn unseen_collateral_sized(
    history: &crate::history::HistoryStore,
    wallet: WalletId,
    coins: &[WalletCoin],
) -> HashSet<OutPoint> {
    use dw_protx::params::collateral_amount;
    history.read_with_loaded(&wallet, |txs, loaded| {
        (coins.iter())
            .filter(|c| {
                [collateral_amount(false), collateral_amount(true)].contains(&c.utxo.value())
            })
            .filter(|c| !txs.contains_key(&c.utxo.outpoint.txid))
            .filter(|c| !loaded.contains(&c.utxo.outpoint.txid))
            .map(|c| c.utxo.outpoint)
            .collect()
    })
}

/// How many unspent outputs the asset-lock builder may fund from: every coin
/// of the accounts platform-wallet's `ASSET_LOCK_FUNDING_SOURCES` pools
/// (BIP44, BIP32, DashPay receiving), whatever its maturity, locks or
/// reservations, which the library does not all see (E0-04 §2a.3's
/// `fee_bound_worst` counts a superset, so its bound stays an upper one).
pub(crate) async fn funding_coin_count(wallet: &PlatformWallet) -> Result<usize, EngineError> {
    let state = crate::wallet_read::info_of(wallet).await?;
    Ok(read_coins(&state.core_wallet)
        .coins
        .iter()
        .filter(|c| c.send_account)
        .count())
}

impl NetworkSession {
    /// Runs a dw-appdb call on the blocking pool.
    pub(crate) async fn appdb_op<T, F>(&self, f: F) -> Result<T, EngineError>
    where
        F: FnOnce(&AppDb) -> Result<T, AppDbError> + Send + 'static,
        T: Send + 'static,
    {
        appdb_job(self.live()?.appdb, f).await
    }

    /// Waits for `wallet_id`'s coin fence (module doc). A holder passes it
    /// down and never asks again: the fence is not reentrant. Not to be
    /// awaited while holding the wallet's state or manager lock.
    /// `WalletNotFound` for a wallet that is not loaded.
    pub async fn coin_fence(&self, wallet_id: WalletId) -> Result<CoinFence, EngineError> {
        self.wallet(&wallet_id).await?;
        Ok(self.coin_fences.acquire(wallet_id).await)
    }

    /// [`Self::coin_fence`] if no one holds the fence now (`Ok(None)`
    /// otherwise): for reads that may be skipped.
    pub(crate) async fn try_coin_fence(
        &self,
        wallet_id: WalletId,
    ) -> Result<Option<CoinFence>, EngineError> {
        self.wallet(&wallet_id).await?;
        Ok(self.coin_fences.try_acquire(wallet_id))
    }

    /// The fenced wallet's coins ([`Self::coin_snapshot`]), read under
    /// `fence`: what DP1-02's funding policy checks
    /// ([`CoinSnapshot::held_funding_coins`]) before it hands the same fence
    /// to [`Self::funding_call_permit`].
    pub(crate) async fn fenced_coins(
        &self,
        fence: &CoinFence,
    ) -> Result<CoinSnapshot, EngineError> {
        let wallet = self.wallet(&fence.wallet).await?;
        self.coin_snapshot(fence, &wallet).await
    }

    /// Reads wallet `id`'s balances from the manager into the hub, under
    /// the manager's lock, once the records a fork's mark took out of their
    /// block that the header chain holds are back in it.
    pub(crate) async fn reread_balances(&self, id: WalletId) {
        self.settle_fork_marks(id).await;
        let Ok(manager) = self.manager() else { return };
        let wm = manager.wallet_manager_arc();
        let wm = wm.read().await;
        let Some(info) = wm.get_wallet_info(&id.0) else {
            return;
        };
        let core = &info.core_wallet;
        (self.hub).apply_balance_read(id, core);
        let released = self.hub.settle_rescan_holds(id, Some(core.synced_height()));
        self.forget_released_holds(id, released).await;
        drop(wm);
    }

    /// Hands the hub what reads a wallet's balances again
    /// ([`Self::reread_balances`]), on the runtime: the event that asks
    /// for it holds the hub's unload guard.
    pub(crate) fn attach_balance_reread(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let rt = self.rt.clone();
        self.hub.attach_balance_reread(Box::new(move |id| {
            let weak = weak.clone();
            #[cfg(test)]
            let running = weak.upgrade().map(|s| s.hub.reread_started());
            rt.spawn(async move {
                if let Some(session) = weak.upgrade() {
                    session.reread_balances(id).await;
                }
                #[cfg(test)]
                drop(running);
            });
        }));
    }

    /// Hands the hub what sweeps a redelivered ChainLock defeat again
    /// ([`NetworkSession::resweep_chainlock_defeat`]), on the runtime, and
    /// counted as a balance reread so a test that delivers the record waits
    /// for the sweep.
    pub(crate) fn attach_defeat_resweep(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let rt = self.rt.clone();
        self.hub.attach_defeat_resweep(Box::new(move |id, txid| {
            let weak = weak.clone();
            #[cfg(test)]
            let running = weak.upgrade().map(|s| s.hub.reread_started());
            rt.spawn(async move {
                if let Some(session) = weak.upgrade() {
                    session.resweep_chainlock_defeat(id, txid).await;
                }
                #[cfg(test)]
                drop(running);
            });
        }));
    }

    /// Keeps the funding coins the library's builder must not select though
    /// no hold refuses the funding (denominations Dash Core counts, excluded
    /// coins ([`crate::withhold`]) and coins waiting for their rescan) out of
    /// its selection and spendable balance until `fence` drops. They go into
    /// key-wallet's lock set, which every balance refresh and funding reads
    /// the coins' lock flags from, through
    /// `ManagedWalletInfo::lock_outpoint`, which stores nothing: the
    /// persister stores only `PlatformWallet::lock_outpoint`/`unlock_outpoint`
    /// and the collateral locks the library itself just added, so a crash
    /// leaves no hold behind. Only the outpoints this call added are
    /// released, so a lock already in the set stays.
    pub(crate) async fn exclude_denominations_under_fence(
        &self,
        fence: &CoinFence,
        snapshot: &CoinSnapshot,
    ) -> Result<(), EngineError> {
        // A coin waiting for its rescan, or of a payment a ChainLock beat,
        // is not in the snapshot at all.
        let defeated = (snapshot.excluded.iter())
            .filter(|(_, r)| **r == crate::withhold::ExclusionReason::Defeated)
            .map(|(o, _)| *o);
        let denoms: Vec<OutPoint> = snapshot
            .coins
            .iter()
            .filter(|c| c.send_account && (c.counted_denomination || c.excluded.is_some()))
            .map(|c| c.utxo.outpoint)
            .chain(self.hub.rescan_held(&fence.wallet))
            .chain(defeated)
            .collect();
        let wm = self.manager()?.wallet_manager_arc();
        let locked: Vec<OutPoint> = {
            let mut guard = wm.write().await;
            let info = guard
                .get_wallet_info_mut(&fence.wallet.0)
                .ok_or_else(|| EngineError::WalletNotFound(fence.wallet.to_string()))?;
            denoms
                .into_iter()
                .filter(|op| info.core_wallet.lock_outpoint(*op))
                .collect()
        };
        if !locked.is_empty() {
            fence.add_temp_locks(TempUtxoLocks {
                wm,
                hub: Arc::clone(&self.hub),
                wallet_id: fence.wallet.0,
                outpoints: locked,
                rt: self.rt.clone(),
            });
        }
        Ok(())
    }

    /// The fenced wallet's coins with user/dust locks and reservations
    /// applied. First locks the collaterals a ProRegTx in the history names
    /// ([`Self::lock_collaterals`]), so no build selects one before the
    /// masternode follower has run. With dust protection on, then
    /// dust-locks small foreign incoming coins (Dash Core: value ≤
    /// threshold, funding transaction not ours; a released dust lock is not
    /// renewed). Both only under the fence (module doc).
    ///
    /// A coin of exactly a masternode collateral amount credited since the
    /// history loaded, whose transaction the history doesn't hold yet, is
    /// reserved (and every asset-lock funding of the wallet refused with
    /// `CoinsLocked`, [`CoinHold::AwaitingHistory`]): the wallet's event
    /// reaches the history one task hop after the coin reaches the wallet,
    /// and until then nothing says whether that transaction is a ProRegTx
    /// whose own output this coin is. A coin the wallet held at a clean
    /// history load whose transaction was stored is not held: a collateral
    /// among those that the history has no ProRegTx for (no record) is
    /// locked once the masternode list syncs. A contact's record comes only
    /// from a store written before platform-wallet stopped persisting
    /// those; a contact's ProRegTx is never left to the history hold alone:
    /// its collateral is locked here from the record the history keeps out
    /// of sight. After a load that failed to read a record, or read one
    /// missing or another's, every such coin missing from the history
    /// stays held for the session, and when the history misses an event (a
    /// lagged event bus), that coin does.
    pub(crate) async fn coin_snapshot(
        &self,
        fence: &CoinFence,
        wallet: &PlatformWallet,
    ) -> Result<CoinSnapshot, EngineError> {
        let wallet_id = fence.wallet;
        debug_assert_eq!(
            wallet.wallet_id(),
            wallet_id.0,
            "the fence of another wallet"
        );
        let (mut snapshot, lock_inputs, unseen, applied, (mut excluded, round_candidates)) = {
            let state = crate::wallet_read::info_of(wallet).await?;
            let snapshot = read_coins(&state.core_wallet);
            let unseen = unseen_collateral_sized(&self.hub.history, wallet_id, &snapshot.coins);
            (
                snapshot,
                pending_lock_inputs(state.tracked_asset_locks.values()),
                unseen,
                state
                    .core_wallet
                    .metadata
                    .last_applied_chain_lock
                    .as_ref()
                    .map(|c| (c.block_height, c.block_hash)),
                (self.hub).spend_exclusions_in_round(wallet_id, &state.core_wallet)?,
            )
        };
        // Coins before the history: a ProRegTx that lands between the two
        // reads is still seen, where the other order could read its coin
        // without it.
        let collaterals = self.hub.history.registration_collaterals(&wallet_id);
        let unlocked = (self.lock_collaterals(fence, collaterals, &snapshot.coins)).await?;
        for coin in &mut snapshot.coins {
            if unlocked.contains(&coin.utxo.outpoint) {
                coin.utxo.is_locked = false;
            }
        }
        let id = wallet_id.to_string();
        let dust_candidates: Vec<(u64, String, u32)> = snapshot
            .coins
            .iter()
            .filter(|c| c.foreign_incoming && !c.is_change && !c.utxo.is_coinbase)
            .map(|c| {
                let (txid, vout) = lock_key(&c.utxo.outpoint);
                (c.utxo.value(), txid, vout)
            })
            .collect();
        let sweep_scope = dw_appdb::local_scope(&id);
        let coinjoin_outpoints: Vec<_> = self.hub.history.read(&wallet_id, |txs| {
            let mut origins = HashMap::new();
            snapshot
                .coins
                .iter()
                .filter(|coin| coin.coinjoin_account)
                .map(|coin| {
                    let outpoint = coin.utxo.outpoint;
                    let origin = *origins.entry(outpoint.txid).or_insert_with(|| {
                        txs.get(&outpoint.txid)
                            .map(|entry| crate::coinjoin::coinjoin_template(&entry.tx))
                    });
                    let may_mix = coin.counted_denomination
                        || dw_coinjoin::rounds::is_collateral_amount(coin.utxo.value());
                    (outpoint, origin, may_mix)
                })
                .collect()
        });
        let unconfirmed: HashSet<Txid> = snapshot
            .coins
            .iter()
            .filter(|coin| !coin.utxo.is_confirmed)
            .map(|coin| coin.utxo.outpoint.txid)
            .collect();
        let (locked, sweep_outs, handoffs, returning, spend_unconfirmed_change) = self
            .appdb_op(move |db| {
                if let Some(threshold) =
                    parse_threshold(db.setting(GLOBAL_SCOPE, DUST_PROTECTION_KEY)?)?
                {
                    let now = now_secs();
                    for (value, txid, vout) in &dust_candidates {
                        if *value <= threshold {
                            db.lock_dust(&id, txid, *vout, now)?;
                        }
                    }
                }
                let locked: HashMap<(String, u32), LockReason> = db
                    .locks(&id)?
                    .into_iter()
                    .filter(|row| row.is_locked())
                    .map(|row| ((row.txid, row.vout), row.reason))
                    .collect();
                let sweep_outs = crate::coinjoin::SweepRows::read(db, &sweep_scope)?;
                let handoffs =
                    crate::coinjoin::read_handoffs(db, &sweep_scope, &coinjoin_outpoints)?;
                let mut returning = HashSet::new();
                for txid in unconfirmed {
                    if db
                        .setting(
                            &sweep_scope,
                            &format!("{}{txid}", crate::coinjoin::RETURN_PREFIX),
                        )?
                        .is_some()
                    {
                        returning.insert(txid);
                    }
                }
                let spend_unconf = db
                    .setting(GLOBAL_SCOPE, SPEND_UNCONFIRMED_CHANGE_KEY)?
                    .as_deref()
                    != Some("0");
                Ok((locked, sweep_outs, handoffs, returning, spend_unconf))
            })
            .await?;
        // A sweep chunk that may be on the network holds its inputs from
        // every spender, across restarts, while it is pending (`coinjoin.rs`
        // `sweep_out_state`); a sweep or a resend drops the final records.
        // Once resolved it holds nothing: the session's own claim of its
        // inputs goes too, so an input its rival did not take is free.
        let (states, _) = self.sweep_view(wallet_id, sweep_outs).await;
        let mut pending = Vec::new();
        for (o, state) in states {
            if state == crate::coinjoin::SweepOutState::Pending {
                pending.push(o);
            } else {
                self.spends
                    .release(&wallet_id, crate::send::SpendOwner::Tx(o.txid()));
            }
        }
        let swept = crate::coinjoin::held_inputs(&pending);
        let unspent: HashSet<OutPoint> = snapshot.coins.iter().map(|c| c.utxo.outpoint).collect();
        self.spends.retain_unspent(&wallet_id, &unspent);
        let (reserved, mixing_only) = self.spends.snapshot_by_kind(&wallet_id);
        let unresolved = self.leases.unresolved_lock_inputs(wallet_id);
        // A replay re-credits a coin whose spender is still unconfirmed at
        // close until a block spends it (0.1.x-bal §1): held as Core holds it.
        let chainlock = applied
            .into_iter()
            .chain(self.hub.best_chainlock())
            .max_by_key(|(height, _)| *height);
        let heights = self
            .hub
            .history
            .read(&wallet_id, crate::history::rival_heights);
        let (proven_lock, active) = match chainlock {
            Some(cl) if !heights.is_empty() => {
                match self.headers_under(cl, heights.clone()).await {
                    Some(headers) => (Some(cl), headers),
                    None => (None, self.hub.header_hashes(heights).await),
                }
            }
            _ => (None, self.hub.header_hashes(heights).await),
        };
        let (spent, (restore_outputs, restore_inputs)) =
            (self.hub.history).read_wallet(&wallet_id, |h| {
                (
                    crate::history::spent_outpoints(&h.txs, |txid, entry, locked| {
                        let Some(block) = entry.context.block_info() else {
                            return false;
                        };
                        let (height, hash) = (block.height(), block.block_hash());
                        let final_by_height = crate::history::chain_locked(
                            &entry.context,
                            chainlock.map(|(height, _)| height),
                        );
                        if locked || final_by_height {
                            return crate::history::proven_final(
                                (height, hash),
                                proven_lock,
                                &active,
                            );
                        }
                        match active.get(&height) {
                            Some(current) => *current == hash,
                            None => h.session_held.contains(txid),
                        }
                    }),
                    h.restore_held_coins(),
                )
            });
        // A sweep publishes its retry hold before removing the old history.
        for outpoint in self.hub.rebroadcast_held(&wallet_id) {
            use crate::withhold::ExclusionReason;
            let reason = excluded
                .entry(outpoint)
                .or_insert(ExclusionReason::RescanHold);
            *reason = (*reason).max(ExclusionReason::RescanHold);
        }
        // QT-065: when "Spend unconfirmed change" is off, unconfirmed change
        // that the library marked as trusted is no longer spendable until it
        // is confirmed or InstantSend-locked.
        if !spend_unconfirmed_change {
            for coin in &mut snapshot.coins {
                if coin.is_change
                    && coin.utxo.is_trusted
                    && !coin.utxo.is_confirmed
                    && !coin.utxo.is_instantlocked
                {
                    coin.utxo.is_trusted = false;
                }
            }
        }
        for coin in &mut snapshot.coins {
            let o = coin.utxo.outpoint;
            let lock = locked.get(&lock_key(&o));
            coin.user_locked = lock.is_some();
            coin.dust_locked = lock == Some(&LockReason::Dust);
            let lock_reserved = lock_inputs.contains(&o);
            coin.unresolved_lock = !lock_reserved && unresolved.contains(&o);
            // A lock's own input stays held as the lock's.
            let lock_held = lock_reserved || coin.unresolved_lock;
            let other_spend_reserved = swept.contains(&o)
                || returning.contains(&o.txid)
                || (spent.contains(&o) && !lock_held)
                || unseen.contains(&o)
                || restore_outputs.contains(&o.txid)
                || restore_inputs.contains(&o);
            let spend_reserved = reserved.contains(&o) || other_spend_reserved;
            // Keep the asset-lock input hold even when an upgraded wallet
            // also classifies the same denomination as a legacy CoinJoin
            // handoff. Repair's self-spend is the only path exempted from
            // this hold, as it was before handoff records existed.
            let handoff = handoffs.get(&o).cloned();
            coin.lock_input = !spend_reserved && lock_held;
            coin.mixing_held = !other_spend_reserved
                && !lock_held
                && handoff.is_none()
                && mixing_only.contains(&o);
            coin.reserved = spend_reserved || lock_held || handoff.is_some();
            if !other_spend_reserved
                && !lock_held
                && (!reserved.contains(&o) || mixing_only.contains(&o))
                && !excluded.contains_key(&o)
            {
                coin.coinjoin_handoff = handoff;
            }
            coin.awaiting_history = unseen.contains(&o);
            coin.excluded = excluded.get(&o).copied();
            if coin.excluded.is_some() {
                coin.reserved = true;
                coin.lock_input = false;
                coin.mixing_held = false;
            }
        }
        snapshot.in_round = (snapshot.coins.iter())
            .filter(|c| {
                let o = c.utxo.outpoint;
                round_candidates.contains(&o)
                    && excluded.get(&o) == Some(&crate::withhold::ExclusionReason::ForkKeptLock)
                    && matches!(
                        handoffs.get(&o),
                        Some(crate::coinjoin::CoinJoinHandoff::FinalInputs)
                    )
            })
            .map(|c| WalletCoin {
                excluded: None,
                reserved: true,
                mixing_held: false,
                coinjoin_handoff: None,
                lock_input: false,
                ..c.clone()
            })
            .collect();
        snapshot.excluded = excluded;
        // Coins of a payment whose record did not read, and every coin when
        // the sent marks did not: nothing offers them until a restart (#1221).
        let (marks_unread, unread_holds) = self
            .hub
            .history
            .read_wallet(&wallet_id, |h| (h.marks_unread, h.unread_holds.clone()));
        if marks_unread || !unread_holds.is_empty() {
            for coin in &mut snapshot.coins {
                if marks_unread || unread_holds.contains(&coin.utxo.outpoint) {
                    coin.reserved = true;
                }
            }
        }
        // An excluded coin is listed with its reason, or not at all.
        (snapshot.coins).retain(|c| c.excluded.is_none_or(|r| r.listed()));
        fence.record_checked(snapshot.free_outpoints());
        Ok(snapshot)
    }

    /// Coin control list of `wallet_id`, largest first (dash-qt's default
    /// sort), with each CoinJoin denomination's mixing rounds (dash-qt's
    /// "Mixing Rounds" column, the input-chain walk; `None` shows "n/a").
    /// `fully_mixed_only` lists the CoinJoin page's coins (QT-071): fully
    /// mixed denominations by the QT-043 rule.
    pub async fn utxos(
        self: &Arc<Self>,
        wallet_id: WalletId,
        filter: CoinFilter,
    ) -> Result<Vec<CoinInfo>, EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            let can_spend =
                this.refuse_while_restored().is_ok() && this.vault.has_wallet_secret(&wallet_id.0);
            let view = this.read_mix_view(wallet_id).await?;
            let id = wallet_id.to_string();
            let labels: HashMap<String, String> = this
                .appdb_op(move |db| Ok(db.labels(&id, LabelKind::Address)?.into_iter().collect()))
                .await?;
            let height = view.height;
            let (restore_outputs, restore_inputs) =
                (this.hub.history).read_wallet(&wallet_id, |h| h.restore_held_coins());
            let mut rows: Vec<CoinInfo> = view
                .coins
                .iter()
                .filter(|m| filter.include_locked || !m.coin.user_locked)
                .filter(|m| !filter.fully_mixed_only || (m.denominated() && m.fully_mixed))
                .map(|m| {
                    let c = &m.coin;
                    let u = &c.utxo;
                    let address = u.address.to_string();
                    CoinInfo {
                        outpoint: u.outpoint,
                        label: labels.get(&address).cloned(),
                        address,
                        amount: u.value(),
                        confirmations: u.confirmations(height),
                        block_height: u.is_confirmed.then_some(u.height),
                        timestamp: c.block_time,
                        instant_locked: u.is_instantlocked,
                        chain_locked: c.chain_locked,
                        user_locked: c.user_locked,
                        reserved: c.reserved,
                        is_change: c.is_change,
                        is_coinbase: u.is_coinbase,
                        coinjoin_denominated: m.denominated(),
                        coinjoin_rounds: (m.denominated() && m.rounds >= 0)
                            .then_some(m.rounds as u32),
                        spendable: can_spend && c.chosen_selectable(height),
                        asset_lock_spendable: c.asset_lock_selectable(height),
                        excluded: c.excluded,
                        pending_unproven: restore_outputs.contains(&u.outpoint.txid)
                            || restore_inputs.contains(&u.outpoint),
                    }
                })
                .filter(|row| {
                    filter
                        .min_confirmations
                        .is_none_or(|n| row.confirmations >= n)
                })
                .collect();
            rows.sort_by(|a, b| b.amount.cmp(&a.amount).then(a.outpoint.cmp(&b.outpoint)));
            Ok(rows)
        })
        .await
    }

    /// Checks that every outpoint is an unspent output of the wallet.
    async fn require_unspent(
        &self,
        wallet_id: WalletId,
        outpoints: &[OutPoint],
    ) -> Result<(), EngineError> {
        let wallet = self.wallet(&wallet_id).await?;
        let unspent: HashSet<OutPoint> = {
            let state = crate::wallet_read::info_of(&wallet).await?;
            read_coins(&state.core_wallet)
                .coins
                .into_iter()
                .map(|c| c.utxo.outpoint)
                .collect()
        };
        match outpoints.iter().find(|o| !unspent.contains(o)) {
            Some(o) => Err(EngineError::OutpointNotFound(*o)),
            None => Ok(()),
        }
    }

    /// "Lock unspent" (QT-070): excludes the outpoints from automatic
    /// selection and coin control until unlocked. Persisted. Holds the
    /// wallet's coin fence across its check and write, so it waits for a
    /// build that read the coins before it to reserve its inputs (module
    /// doc).
    pub async fn lock_outpoints(
        self: &Arc<Self>,
        wallet_id: WalletId,
        outpoints: Vec<OutPoint>,
    ) -> Result<(), EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            let _fence = this.coin_fence(wallet_id).await?;
            this.require_unspent(wallet_id, &outpoints).await?;
            let id = wallet_id.to_string();
            this.appdb_op(move |db| {
                let now = now_secs();
                for o in &outpoints {
                    let (txid, vout) = lock_key(o);
                    db.lock_manual(&id, &txid, vout, now)?;
                }
                Ok(())
            })
            .await
        })
        .await
    }

    /// "Unlock unspent": deletes a user lock or releases a dust lock (which
    /// dust protection then leaves alone). A masternode collateral is
    /// locked again by the next coin read or follower pass, where Core keeps
    /// the unlock until a restart: only `release-collateral` frees one. An
    /// outpoint that is neither locked nor an unspent output is
    /// `OutpointNotFound`; one a masternode
    /// row holds (a ProTx operation's inputs, a shared session's
    /// reservation, MG-04b BL-346) is refused and nothing is unlocked; an
    /// operation abandoned in Activity holds nothing (MG-10 §1.10, D49). Under
    /// the coin fence, as "Lock unspent": rows take coins only under it.
    pub async fn unlock_outpoints(
        self: &Arc<Self>,
        wallet_id: WalletId,
        outpoints: Vec<OutPoint>,
    ) -> Result<(), EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            let _fence = this.coin_fence(wallet_id).await?;
            let id = wallet_id.to_string();
            let keys: Vec<(String, u32)> = outpoints.iter().map(lock_key).collect();
            let active: HashSet<(String, u32)> = this
                .appdb_op({
                    let id = id.clone();
                    move |db| {
                        Ok(db
                            .locks(&id)?
                            .into_iter()
                            .filter(|r| r.is_locked())
                            .map(|r| (r.txid, r.vout))
                            .collect())
                    }
                })
                .await?;
            let unlisted: Vec<OutPoint> = outpoints
                .iter()
                .zip(&keys)
                .filter(|(_, k)| !active.contains(*k))
                .map(|(o, _)| *o)
                .collect();
            this.require_unspent(wallet_id, &unlisted).await?;
            // An operation whose transaction was abandoned holds nothing
            // (MG-10 §1.10, D49): settled first, also after a restart. A
            // held coin then refuses with the settling's failure, if any.
            let settled = (this.settle_operation_locks(wallet_id).await).map_err(|e| {
                EngineError::Storage(format!("releasing a masternode transaction's coins: {e}"))
            });
            this.appdb_op(move |db| {
                let held = db.held_outpoints(&id, dw_appdb::Holder::None)?;
                if keys.iter().any(|k| held.contains(k)) {
                    return Ok(Err(settled.err().unwrap_or_else(|| {
                        EngineError::InvalidArgument(
                            "the coin is reserved by a masternode transaction".into(),
                        )
                    })));
                }
                let now = now_secs();
                for (txid, vout) in &keys {
                    db.unlock(&id, txid, *vout, now)?;
                }
                Ok(Ok(()))
            })
            .await?
        })
        .await
    }

    /// Outpoints currently locked (user or dust), oldest first.
    pub async fn locked_outpoints(
        self: &Arc<Self>,
        wallet_id: WalletId,
    ) -> Result<Vec<OutPoint>, EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            this.wallet(&wallet_id).await?;
            let id = wallet_id.to_string();
            let rows = this.appdb_op(move |db| db.locks(&id)).await?;
            rows.into_iter()
                .filter(|r| r.is_locked())
                .map(|r| {
                    Txid::from_str(&r.txid)
                        .map(|txid| OutPoint::new(txid, r.vout))
                        .map_err(|_| EngineError::Storage(format!("bad lock txid {:?}", r.txid)))
                })
                .collect()
        })
        .await
    }

    /// Dash Core's `spendzeroconfchange` (QT-065): whether the wallet's own
    /// unconfirmed change is treated as spendable. Default `true`.
    pub async fn spend_unconfirmed_change(self: &Arc<Self>) -> Result<bool, EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            this.manager()?;
            this.appdb_op(|db| {
                Ok(db
                    .setting(GLOBAL_SCOPE, SPEND_UNCONFIRMED_CHANGE_KEY)?
                    .as_deref()
                    != Some("0"))
            })
            .await
        })
        .await
    }

    /// Turns "Spend unconfirmed change" on or off. The change takes effect
    /// the next time the wallet's coins are read.
    pub async fn set_spend_unconfirmed_change(
        self: &Arc<Self>,
        on: bool,
    ) -> Result<(), EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            this.manager()?;
            this.appdb_op(move |db| {
                db.set_setting(
                    GLOBAL_SCOPE,
                    SPEND_UNCONFIRMED_CHANGE_KEY,
                    if on { None } else { Some("0") },
                )
            })
            .await
        })
        .await
    }

    /// Dust attack protection threshold in duffs (`None` = off; QT-075).
    pub async fn dust_protection(self: &Arc<Self>) -> Result<Option<u64>, EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            this.manager()?;
            this.appdb_op(|db| parse_threshold(db.setting(GLOBAL_SCOPE, DUST_PROTECTION_KEY)?))
                .await
        })
        .await
    }

    /// Turns dust protection on (1…1,000,000 duffs) or off. Coins are locked
    /// the next time the wallet's coins are read.
    pub async fn set_dust_protection(
        self: &Arc<Self>,
        threshold: Option<u64>,
    ) -> Result<(), EngineError> {
        if let Some(t) = threshold
            && !(1..=DUST_PROTECTION_MAX).contains(&t)
        {
            return Err(EngineError::InvalidArgument(format!(
                "dust threshold {t} is outside 1..={DUST_PROTECTION_MAX}"
            )));
        }
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            this.manager()?;
            this.appdb_op(move |db| {
                db.set_setting(
                    GLOBAL_SCOPE,
                    DUST_PROTECTION_KEY,
                    threshold.map(|t| t.to_string()).as_deref(),
                )
            })
            .await
        })
        .await
    }
}
