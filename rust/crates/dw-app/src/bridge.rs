//! The event bridge: every engine event reaches the renderer as one Tauri
//! event, `engine://event`, with a typed payload ([`AppEvent`]).
//!
//! Semantics (E0-13 D-row "events"):
//!
//! - **The engine never waits.** [`TauriSink::emit`] maps the event to its
//!   bounded DTO (the mapping reads the whole engine input, e.g. sorts a
//!   lock report's flows, before it cuts), offers it to a bounded
//!   queue ([`QUEUE`] events) and returns; it does no serialising or IPC. A
//!   forwarder thread emits each queued event.
//! - **Order.** One queue, one consumer, one Tauri event name: the renderer
//!   sees events in the order the engine sent them, across all kinds.
//! - **Bounded memory; an overflow is one signal.** When the webview falls
//!   [`QUEUE`] events behind, further events are dropped and the forwarder
//!   then sends `eventsOverflowed`, coalesced (one for a run of drops it has
//!   not reported yet): the renderer re-reads everything. Queued events are
//!   DTOs with bounded payloads, so the queue's memory is bounded too.
//!   The rate is bounded upstream (the engine debounces `sync`, `balances`,
//!   `historyChanged` and `platform` to 4 Hz per domain and `coinJoin` to
//!   1 Hz), so the queue fills only when the webview stalls.
//! - **One-shot news stays readable.** Every event's news is also state a
//!   command reads (D3 lists them). Notices and lock reports, which have no
//!   other home, are kept in an [`EventMemory`] before the queue
//!   (`recentNotices`, `lastLockReport`).
//! - **Bounded payloads.** `historyChanged` sends at most [`MAX_TXIDS`]
//!   txids; a larger batch is sent empty, which the engine already defines
//!   as "reload the whole history". `newTransactions` sends the first
//!   [`MAX_TXIDS`] with the full `count`; `dashPayNews` the engine's first
//!   `MAX_NEWS` events, the rest counted. A notice's detail is cut to
//!   [`MAX_DETAIL_BYTES`], a lock report's lists to `dto::platform`'s
//!   caps (the rest counted), and every engine id to `MAX_ID_BYTES`: no
//!   event encodes to more than [`MAX_EVENT_BYTES`]. The copies
//!   [`EventMemory`] keeps are the same bounded DTOs.
//! - **Hints, not rows.** Payloads say what changed; the renderer re-queries
//!   (DESIGN-opus §1.5 rule 4). Lease, lock and dispatch events carry their
//!   data because that data is the news.
//! - **Engine-side variants are forwarded.** dw-ffi withholds `platform`,
//!   `leaseChanged`, `lockProgress`, `dispatchResolved` and the E0-04/E0-05
//!   notices because the Swift shells are frozen; E0-04 §13, §16.7 and §16.8
//!   leave them engine-side "until E0-13", which is this binding.
//! - Events sent before the page listens are lost; the renderer queries
//!   everything when it starts.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dw_engine::{DashNetwork, EngineEvent, EventSink, NoticeCode, PlatformChange};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime};
use ts_rs::TS;

use dw_engine::platform::MAX_NEWS;

use crate::api::social::DashPayEventInfo;
use crate::dto::platform::{DispatchSettled, Lease, LockOutcome, LockProgress, MAX_ID_BYTES};
use crate::dto::{Balances, LockStateName, SyncStatus, cap_text, mirror_enum};
use crate::error::{AppError, EngineCode};

/// The Tauri event every engine event is sent on.
pub const EVENT: &str = "engine://event";

/// Txids per `historyChanged` or `newTransactions` payload.
pub const MAX_TXIDS: usize = 256;

/// Events waiting for the webview at most. Each is at most
/// [`MAX_EVENT_BYTES`], so a full queue holds at most 32 MB, and a few
/// hundred KB in practice.
pub const QUEUE: usize = 1024;

/// The encoded size of an [`AppEvent`] at most, whatever the engine sends:
/// every text and list in one is capped (`dto::cap_text`, [`MAX_TXIDS`],
/// [`MAX_DETAIL_BYTES`], `dto::platform::MAX_*`, `dto::MAX_SYNC_PHASES`;
/// `tests::every_event_fits_its_byte_bound`). The largest is a full lock
/// report.
pub const MAX_EVENT_BYTES: usize = 32 * 1024;

/// Notices [`EventMemory`] keeps.
pub const NOTICES: usize = 64;

/// Bytes of a notice's detail the app passes on and keeps.
pub const MAX_DETAIL_BYTES: usize = 1024;

/// How long the forwarder waits for an event before it looks at the
/// overflow flag anyway: a drop recorded after the forwarder emptied the
/// queue is reported within this, even if the engine then goes quiet.
const OVERFLOW_CHECK: Duration = Duration::from_millis(250);

/// An engine event as the renderer receives it. `network` is the network's
/// directory name (`mainnet`, `testnet`, `regtest`, `devnet-<name>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AppEvent {
    SessionOpened {
        network: String,
    },
    SessionClosed {
        network: String,
    },
    /// A wallet was registered, or keys were attached to one: reload the list.
    WalletCreated {
        network: String,
        wallet_id: String,
    },
    WalletRemoved {
        network: String,
        wallet_id: String,
    },
    SpvStateChanged {
        network: String,
        running: bool,
    },
    /// ≤ 4 Hz, trailing edge kept.
    Sync {
        network: String,
        status: SyncStatus,
    },
    /// The balance known so far (`catchingUp` while the scan has not reached
    /// the wallet's birth height); `null` before the wallet's state was read.
    Balances {
        network: String,
        wallet_id: String,
        balances: Option<Balances>,
    },
    /// Transactions added or changed status. Empty `txids`: reload the
    /// whole history.
    HistoryChanged {
        network: String,
        wallet_id: String,
        txids: Vec<String>,
    },
    /// Also kept for `recentNotices`, with its `seq`.
    Notice {
        network: Option<String>,
        code: NoticeCodeName,
        detail: String,
    },
    /// Not an engine event: the webview fell [`QUEUE`] events behind and
    /// later events were dropped. Re-read every query; read
    /// `recentNotices` for notices. Coalesced: one for the drops since the
    /// last one, sent after the event the forwarder was sending when they
    /// happened (or within 250 ms when it was idle); events queued before
    /// the drops may still follow it.
    EventsOverflowed,
    VaultLockState {
        network: String,
        state: LockStateName,
    },
    /// Transactions seen for the first time, batched over 100 ms (QT-031…033).
    /// `catchUp`: SPV was not caught up (dash-qt shows no popups then).
    NewTransactions {
        network: String,
        wallet_id: String,
        /// The first [`MAX_TXIDS`] of the batch.
        txids: Vec<String>,
        /// One per `txids`: whether the engine learned of it live (the
        /// mempool, an InstantSend lock or a block near the network tip)
        /// rather than by the catch-up scan.
        live: Vec<bool>,
        /// The batch's size.
        count: u32,
        catch_up: bool,
    },
    WalletLoadChanged {
        network: String,
        wallet_id: String,
        loaded: bool,
    },
    /// Mixing status, CoinJoin balances or progress changed (≤ 1 Hz).
    CoinJoin {
        network: String,
        wallet_id: String,
    },
    /// DashPay data changed (DASHPAY §3.5, ≤ 4 Hz): re-query `change`'s domain.
    Platform {
        network: String,
        wallet_id: String,
        change: PlatformChangeName,
    },
    /// A masternode of interest or a track, label or key changed (MG-03,
    /// ≤ 1 Hz): re-read what is shown.
    Masternodes {
        network: String,
    },
    LeaseChanged {
        network: String,
        lease: Lease,
    },
    LockProgress {
        network: String,
        progress: LockProgress,
    },
    MoveProgress {
        network: String,
        wallet_id: String,
        progress_id: u32,
        stage: MoveStage,
        status: MoveProgressStatus,
    },
    AppConnectProgress {
        network: String,
        wallet_id: String,
        request: String,
        step: ConnectStep,
        status: ConnectStepStatus,
    },
    DispatchResolved {
        network: String,
        settled: DispatchSettled,
    },
    /// DashPay news for the OS notifier (DP2-05): unread events of the
    /// identity that notify, at most [`MAX_NEWS`] (the engine's), `more`
    /// counting the rest. Public data only. Show one notification per event
    /// for up to 3, else one summary; the bell (`dashpayEvents`) holds them.
    DashPayNews {
        network: String,
        wallet_id: String,
        identity: String,
        events: Vec<DashPayEventInfo>,
        more: u32,
    },
    /// Governance data or sync state changed (MG-02, ≤ 1 Hz): re-read what
    /// is shown.
    Governance {
        network: String,
    },
    /// Prices changed (MP-01: a fetch, a setting, a price turning stale or
    /// expiring, mainnet opened or closed): re-read `ratesStatus`. Prices
    /// are the app's, not a network's.
    Rates,
    /// An automatic backup was written: re-read the automatic backups and
    /// their failures.
    Backups {
        network: String,
    },
}

/// The domain of a `platform` event. Identities are Base58.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "domain",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PlatformChangeName {
    /// Identities, their keys, profiles or names (contact views too).
    Identities,
    /// The identity's contacts, requests, contact accounts or ignored senders.
    Contacts {
        identity: String,
    },
    /// A tracked asset lock; `draft` is `null` for one no registration names (a top-up).
    Registration {
        draft: Option<String>,
    },
    Payments {
        identity: String,
    },
    /// The DPNS name states.
    Names,
    /// The identity's notifications feed or unread count.
    Events {
        identity: String,
    },
    /// The wallet's DashPay bring-up outcome (`dashpay_startup`, and with it
    /// `dashpay_status`).
    Startup,
    /// The wallet's Platform-address balances or their activity.
    PlatformAddresses,
    /// The wallet's shielded account (`shielded_status`, `shielded_sync_info`,
    /// `shielded_history`).
    Shielded,
}

impl From<PlatformChange> for PlatformChangeName {
    fn from(c: PlatformChange) -> Self {
        match c {
            PlatformChange::Identities => Self::Identities,
            PlatformChange::Contacts { identity } => Self::Contacts {
                identity: cap_text(identity, MAX_ID_BYTES),
            },
            PlatformChange::Registration { draft } => Self::Registration {
                draft: draft.map(|d| cap_text(d, MAX_ID_BYTES)),
            },
            PlatformChange::Payments { identity } => Self::Payments {
                identity: cap_text(identity, MAX_ID_BYTES),
            },
            PlatformChange::Names => Self::Names,
            PlatformChange::Events { identity } => Self::Events {
                identity: cap_text(identity, MAX_ID_BYTES),
            },
            PlatformChange::Startup => Self::Startup,
            PlatformChange::PlatformAddresses => Self::PlatformAddresses,
            PlatformChange::Shielded => Self::Shielded,
        }
    }
}

/// Non-fatal conditions the UI may surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum NoticeCodeName {
    /// The trusted quorum service is unreachable; proof checks retry lazily.
    PlatformContextUnavailable,
    /// dash-spv reported a fatal sync error.
    SpvError,
    /// Shutdown left a worker running (see the detail).
    UncleanShutdown,
    /// No SPV progress for 45 s while not caught up; offer `rotatePeers`.
    SyncStalled,
    /// An automatic wallet backup failed; the detail names the wallet and cause.
    BackupFailed,
    /// No longer sent (E0-04 DEC-134); kept as the engine keeps it.
    WalletSecretNotDeleted,
    /// A wallet's DashPay bring-up ended short of settled; read `dashpayStartup`.
    DashPayStartupIncomplete,
    /// A tracked asset lock has no dispatch record; it is kept and not sent.
    DispatchRecordMissing,
    /// A hand-off ran outside any dispatch scope (an engine bug); it was not sent.
    UnscopedDispatch,
    /// The dispatch journal cannot be opened or is newer than this build;
    /// leased hand-offs are refused.
    DispatchJournalUnavailable,
    /// SPV and the trusted quorum service disagree on a quorum key: every
    /// proof citing it is refused with `platform.trust_mismatch`. Once per
    /// quorum and session; the detail names the quorum.
    PlatformTrustMismatch,
    /// A Dash Core export that did not end had left its unencrypted staging
    /// file; the session's open deleted it. The detail is its path.
    ExportStagingDeleted,
    /// As `exportStagingDeleted`, but it could not be deleted: the detail is
    /// its path, for the user to delete. Again at each open until deleted.
    ExportStagingNotDeleted,
}

mirror_enum!(NoticeCode => NoticeCodeName {
    PlatformContextUnavailable, SpvError, UncleanShutdown, SyncStalled, BackupFailed,
    WalletSecretNotDeleted, DashPayStartupIncomplete, DispatchRecordMissing, UnscopedDispatch,
    DispatchJournalUnavailable, PlatformTrustMismatch, ExportStagingDeleted, ExportStagingNotDeleted
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MoveStage {
    CheckTransfer,
    CoreAssetLock,
    ConfirmCoreLock,
    ShieldedProof,
    BuildPlatformWithdrawal,
    PlatformSubmission,
    ConfirmPlatformWithdrawal,
    CreditPlatform,
    RefreshShielded,
}

mirror_enum!(dw_engine::MoveStage => MoveStage {
    CheckTransfer, CoreAssetLock, ConfirmCoreLock, ShieldedProof, BuildPlatformWithdrawal,
    PlatformSubmission, ConfirmPlatformWithdrawal, CreditPlatform, RefreshShielded
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MoveProgressStatus {
    Running,
    Done,
    Pending,
    Failed { code: String },
}

impl From<dw_engine::MoveProgressStatus> for MoveProgressStatus {
    fn from(status: dw_engine::MoveProgressStatus) -> Self {
        use dw_engine::MoveProgressStatus as Status;
        match status {
            Status::Running => Self::Running,
            Status::Done => Self::Done,
            Status::Pending => Self::Pending,
            Status::Failed { code } => Self::Failed {
                code: cap_text(code, MAX_ID_BYTES),
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ConnectStep {
    Keys,
    Confirm,
    Send,
}

mirror_enum!(dw_engine::ConnectStep => ConnectStep {
    Keys, Confirm, Send
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ConnectStepStatus {
    Active,
    Done,
}

mirror_enum!(dw_engine::ConnectStepStatus => ConnectStepStatus {
    Active, Done
});

impl From<EngineEvent> for AppEvent {
    fn from(event: EngineEvent) -> Self {
        let net = |n: DashNetwork| n.dir_name();
        let hex = |txids: Vec<dashcore::Txid>| -> Vec<String> {
            txids
                .iter()
                .take(MAX_TXIDS)
                .map(ToString::to_string)
                .collect()
        };
        match event {
            EngineEvent::SessionOpened { network } => AppEvent::SessionOpened {
                network: net(network),
            },
            EngineEvent::SessionClosed { network } => AppEvent::SessionClosed {
                network: net(network),
            },
            EngineEvent::MoveProgress {
                network,
                wallet_id,
                progress_id,
                stage,
                status,
            } => AppEvent::MoveProgress {
                network: net(network),
                wallet_id: wallet_id.to_string(),
                progress_id,
                stage: stage.into(),
                status: status.into(),
            },
            EngineEvent::AppConnectProgress {
                network,
                wallet_id,
                request,
                step,
                status,
            } => AppEvent::AppConnectProgress {
                network: net(network),
                wallet_id: wallet_id.to_string(),
                request: cap_text(request, MAX_ID_BYTES),
                step: step.into(),
                status: status.into(),
            },
            EngineEvent::WalletCreated { network, wallet_id } => AppEvent::WalletCreated {
                network: net(network),
                wallet_id: wallet_id.to_string(),
            },
            EngineEvent::WalletRemoved { network, wallet_id } => AppEvent::WalletRemoved {
                network: net(network),
                wallet_id: wallet_id.to_string(),
            },
            EngineEvent::SpvStateChanged { network, running } => AppEvent::SpvStateChanged {
                network: net(network),
                running,
            },
            EngineEvent::Sync { network, snapshot } => AppEvent::Sync {
                network: net(network),
                status: snapshot.into(),
            },
            EngineEvent::Balances {
                network,
                wallet_id,
                balances,
            } => AppEvent::Balances {
                network: net(network),
                wallet_id: wallet_id.to_string(),
                balances: balances.map(Into::into),
            },
            EngineEvent::HistoryChanged {
                network,
                wallet_id,
                txids,
            } => AppEvent::HistoryChanged {
                network: net(network),
                wallet_id: wallet_id.to_string(),
                // Too many to name: the engine's "reload the whole history".
                txids: if txids.len() > MAX_TXIDS {
                    Vec::new()
                } else {
                    hex(txids)
                },
            },
            EngineEvent::Notice {
                network,
                code,
                detail,
            } => AppEvent::Notice {
                network: network.map(net),
                code: code.into(),
                detail: cap_text(detail, MAX_DETAIL_BYTES),
            },
            EngineEvent::VaultLockState { network, state } => AppEvent::VaultLockState {
                network: net(network),
                state: state.into(),
            },
            EngineEvent::NewTransactions {
                network,
                wallet_id,
                txids,
                live,
                catch_up,
            } => AppEvent::NewTransactions {
                network: net(network),
                wallet_id: wallet_id.to_string(),
                count: u32::try_from(txids.len()).unwrap_or(u32::MAX),
                live: (txids.iter().take(MAX_TXIDS))
                    .map(|t| live.contains(t))
                    .collect(),
                txids: hex(txids),
                catch_up,
            },
            EngineEvent::WalletLoadChanged {
                network,
                wallet_id,
                loaded,
            } => AppEvent::WalletLoadChanged {
                network: net(network),
                wallet_id: wallet_id.to_string(),
                loaded,
            },
            EngineEvent::CoinJoin { network, wallet_id } => AppEvent::CoinJoin {
                network: net(network),
                wallet_id: wallet_id.to_string(),
            },
            EngineEvent::Platform {
                network,
                wallet_id,
                change,
            } => AppEvent::Platform {
                network: net(network),
                wallet_id: wallet_id.to_string(),
                change: change.into(),
            },
            EngineEvent::Masternodes { network } => AppEvent::Masternodes {
                network: net(network),
            },
            EngineEvent::LeaseChanged { network, lease } => AppEvent::LeaseChanged {
                network: net(network),
                lease: lease.into(),
            },
            EngineEvent::LockProgress { network, phase } => AppEvent::LockProgress {
                network: net(network),
                progress: phase.into(),
            },
            EngineEvent::DispatchResolved { network, resolved } => AppEvent::DispatchResolved {
                network: net(network),
                settled: resolved.into(),
            },
            EngineEvent::Governance { network } => AppEvent::Governance {
                network: net(network),
            },
            EngineEvent::Rates => AppEvent::Rates,
            EngineEvent::Backups { network } => AppEvent::Backups {
                network: net(network),
            },
            EngineEvent::DashPayNews {
                network,
                wallet_id,
                identity,
                events,
                more,
            } => {
                let dropped =
                    u32::try_from(events.len().saturating_sub(MAX_NEWS)).unwrap_or(u32::MAX);
                AppEvent::DashPayNews {
                    network: net(network),
                    wallet_id: wallet_id.to_string(),
                    identity: cap_text(identity, MAX_ID_BYTES),
                    events: (events.into_iter().take(MAX_NEWS))
                        .map(|e| DashPayEventInfo::from(e).capped())
                        .collect(),
                    more: more.saturating_add(dropped),
                }
            }
        }
    }
}

/// A notice as `recentNotices` returns it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RecentNotice {
    /// Increases by one per notice, from 1, for the life of the process.
    pub seq: u64,
    pub network: Option<String>,
    pub code: NoticeCodeName,
    pub detail: String,
}

/// What the renderer can read again after an overflow dropped the event
/// that said it (D3): the last [`NOTICES`] notices (`recentNotices`) and
/// each network's last lock report (`lastLockReport`). Recorded from the
/// mapped, bounded event before it is queued. A network's lock report is
/// forgotten when its session closes (the engine's last event for it) or
/// opens, so the memory holds at most one report per open network.
#[derive(Default)]
pub struct EventMemory {
    notices: Mutex<(u64, VecDeque<RecentNotice>)>,
    lock_reports: Mutex<HashMap<String, LockOutcome>>,
}

impl EventMemory {
    pub(crate) fn record(&self, event: &AppEvent) {
        match event {
            AppEvent::Notice {
                network,
                code,
                detail,
            } => {
                let mut log = self.notices.lock().unwrap_or_else(|e| e.into_inner());
                let (seq, notices) = &mut *log;
                *seq += 1;
                if notices.len() == NOTICES {
                    notices.pop_front();
                }
                notices.push_back(RecentNotice {
                    seq: *seq,
                    network: network.clone(),
                    code: *code,
                    detail: detail.clone(),
                });
            }
            AppEvent::LockProgress {
                network,
                progress: LockProgress::Done { report },
            } => {
                self.reports().insert(network.clone(), report.clone());
            }
            AppEvent::SessionOpened { network } | AppEvent::SessionClosed { network } => {
                self.reports().remove(network);
            }
            _ => {}
        }
    }

    fn reports(&self) -> std::sync::MutexGuard<'_, HashMap<String, LockOutcome>> {
        self.lock_reports.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Oldest first.
    pub fn recent_notices(&self) -> Vec<RecentNotice> {
        let log = self.notices.lock().unwrap_or_else(|e| e.into_inner());
        log.1.iter().cloned().collect()
    }

    /// The report of the last revocation of every lease on `network` (its
    /// directory name) since its session opened: the last `lockProgress`
    /// `done`, from a lock or any other full revocation.
    pub fn last_lock_report(&self, network: &str) -> Option<LockOutcome> {
        self.reports().get(network).cloned()
    }
}

/// The engine's sink: hands each event to the forwarder thread.
pub struct TauriSink {
    tx: mpsc::SyncSender<AppEvent>,
    /// Set when an event was dropped; the forwarder clears it and sends
    /// `eventsOverflowed`.
    overflowed: Arc<AtomicBool>,
    memory: Arc<EventMemory>,
}

impl TauriSink {
    /// Starts the forwarder thread. It runs for the life of the process:
    /// it holds an `AppHandle`, which owns the engine and so this sink, so
    /// the queue never closes before exit; events still queued at exit
    /// are not sent (the window is gone).
    pub fn new<R: Runtime>(app: AppHandle<R>, memory: Arc<EventMemory>) -> Result<Self, AppError> {
        Self::with_forwarder(QUEUE, memory, move |event| {
            if let Err(e) = app.emit(EVENT, event) {
                eprintln!("dw-app: could not forward an engine event: {e}");
            }
        })
    }

    /// The sink over a queue of `capacity` and a forwarder calling `emit`.
    fn with_forwarder(
        capacity: usize,
        memory: Arc<EventMemory>,
        mut emit: impl FnMut(AppEvent) + Send + 'static,
    ) -> Result<Self, AppError> {
        let (tx, rx) = mpsc::sync_channel::<AppEvent>(capacity);
        let overflowed = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&overflowed);
        std::thread::Builder::new()
            .name("dw-app-events".into())
            .spawn(move || {
                loop {
                    match rx.recv_timeout(OVERFLOW_CHECK) {
                        Ok(event) => emit(event),
                        Err(RecvTimeoutError::Timeout) => {}
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                    // A drop can be recorded after the queue drained (the
                    // engine thread paused between `Full` and the store):
                    // the timeout still brings the loop back here.
                    if flag.swap(false, Ordering::AcqRel) {
                        emit(AppEvent::EventsOverflowed);
                    }
                }
            })
            .map_err(|e| AppError::new(EngineCode::Io, format!("event thread: {e}")))?;
        Ok(TauriSink {
            tx,
            overflowed,
            memory,
        })
    }
}

impl EventSink for TauriSink {
    fn emit(&self, event: EngineEvent) {
        let event = AppEvent::from(event);
        self.memory.record(&event);
        match self.tx.try_send(event) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => self.overflowed.store(true, Ordering::Release),
            // Only once the forwarder is gone, while the app exits.
            Err(TrySendError::Disconnected(_)) => {}
        }
    }
}
