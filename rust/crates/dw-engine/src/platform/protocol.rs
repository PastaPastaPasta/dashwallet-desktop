//! The network's Platform protocol version, for the features and prices
//! that follow it (release 0.1: the contested-name lock, the shielded pool's
//! gate) and for `NetworkSession::protocol_compatibility` (`startup.rs`).
//!
//! The SDK starts at the network's floor (`dash_sdk::sdk::min_protocol_version`,
//! 14 on every network at the pin) or the session's
//! `initial_protocol_version`, and every proof-verified response's metadata
//! ratchets it up to at most `PlatformVersion::latest()`. [`NetworkSession::protocol_version`]
//! reads that clamped value offline; [`NetworkSession::refresh_protocol_version`]
//! asks Platform once (a proven `getEpochsInfo`) and keeps returning the
//! clamped SDK version so an upgraded network blocks no flow.
//!
//! [`ProtocolRuntime`] records the unclamped version Platform actually runs,
//! from `ExtendedEpochInfo::fetch_current`'s proved epoch (which decodes raw
//! `u32` bytes and verifies the quorum signature without `PlatformVersion::get`),
//! but only when every quorum key that read's proofs used was SPV-verified
//! (`trust::scoped`). A key the trusted service served in Degraded mode
//! proves nothing about the network's rules, so a version seen under one, or
//! ratcheted by any other response through
//! `SdkBuilder::with_protocol_version_observer`, is logged and never raises it.
//! Before the first verified answer it is `None` ("unknown").

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};

use dash_sdk::platform::fetch_current_no_parameters::FetchCurrent;
use dash_sdk::sdk::ProtocolVersionObserver;
use dpp::block::extended_epoch_info::ExtendedEpochInfo;
use dpp::block::extended_epoch_info::v0::ExtendedEpochInfoV0Getters;
use dpp::version::PlatformVersion;
use tokio::runtime::Handle;
use tokio::task::JoinSet;

use super::errors::PlatformError;
use super::trust;
use crate::events::SessionHub;
use crate::session::Manager;
use crate::{NetworkSession, PlatformChange, WalletId};

#[cfg(test)]
pub(crate) type TestProtocolFetch = Arc<dyn Fn() -> Result<u32, PlatformError> + Send + Sync>;

type SessionReach = (Weak<Manager>, Weak<SessionHub>);

/// Tracks the highest Platform protocol version proved under SPV-verified
/// quorum keys in this session (`0` = unknown), and the highest seen only
/// under unverified ones (for the log), and runs background epoch refreshes
/// while SPV runs.
pub(crate) struct ProtocolRuntime {
    observed: AtomicU32,
    unverified: AtomicU32,
    reach: Mutex<Option<SessionReach>>,
    tasks: Mutex<Option<JoinSet<()>>>,
    pass: tokio::sync::Mutex<()>,
    #[cfg(test)]
    pub(crate) test_fetch: Mutex<Option<TestProtocolFetch>>,
    #[cfg(test)]
    pub(crate) hold_fetch: Mutex<Option<Arc<crate::coins::TestPause>>>,
}

fn guard<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Default for ProtocolRuntime {
    fn default() -> Self {
        Self {
            observed: AtomicU32::new(0),
            unverified: AtomicU32::new(0),
            reach: Mutex::new(None),
            tasks: Mutex::new(Some(JoinSet::new())),
            pass: tokio::sync::Mutex::new(()),
            #[cfg(test)]
            test_fetch: Mutex::new(None),
            #[cfg(test)]
            hold_fetch: Mutex::new(None),
        }
    }
}

impl ProtocolRuntime {
    pub(crate) fn attach(&self, manager: Weak<Manager>, hub: Weak<SessionHub>) {
        *guard(&self.reach) = Some((manager, hub));
    }

    pub(crate) fn observed(&self) -> Option<u32> {
        let v = self.observed.load(Ordering::Acquire);
        (v > 0).then_some(v)
    }

    pub(crate) fn observer(self: &Arc<Self>) -> ProtocolVersionObserver {
        let this = Arc::clone(self);
        Arc::new(move |version| this.record(version, false))
    }

    /// `verified`: every quorum key the proof used was SPV-verified. Only
    /// then does `version` count for `protocol_compatibility` and a
    /// pre-check's `credits.rules_unsupported`.
    pub(crate) fn record(&self, version: u32, verified: bool) {
        if version == 0 {
            return;
        }
        if !verified {
            let previous = self.unverified.fetch_max(version, Ordering::AcqRel);
            if previous < version && version > self.observed.load(Ordering::Acquire) {
                tracing::debug!(
                    target: "dash_sdk::protocol_version",
                    version,
                    "protocol version not attributed to SPV-verified quorum keys \
                     (a response's metadata, or a read under a key SPV has not \
                     verified); not used for compatibility or refusals"
                );
            }
            return;
        }
        let previous = self.observed.fetch_max(version, Ordering::AcqRel);
        if previous >= version {
            return;
        }
        let reach = guard(&self.reach).clone();
        let Some((manager, hub)) = reach else {
            return;
        };
        let Some(hub) = hub.upgrade() else {
            return;
        };
        if let Some(manager) = manager.upgrade() {
            for id in manager.list_wallet_ids_blocking() {
                hub.pump
                    .mark_platform(WalletId(id), [PlatformChange::Startup]);
            }
        }
    }

    pub(crate) async fn fetch(&self, sdk: &dash_sdk::Sdk) -> Option<u32> {
        let (fetched, tally) = trust::scoped(self.read_network(sdk)).await;
        if let Some(version) = fetched {
            self.record(version, tally.verified());
        }
        fetched
    }

    async fn read_network(&self, sdk: &dash_sdk::Sdk) -> Option<u32> {
        #[cfg(test)]
        {
            crate::coins::pause_at(&self.hold_fetch).await;
            let hook = guard(&self.test_fetch).clone();
            if let Some(hook) = hook {
                return hook().ok().filter(|&v| v > 0);
            }
        }
        fetch_epoch_protocol_version(sdk).await
    }

    pub(crate) fn kick(self: &Arc<Self>, rt: &Handle) {
        #[cfg(test)]
        if guard(&self.test_fetch).is_none() {
            return;
        }
        let this = Arc::clone(self);
        let mut tasks = guard(&self.tasks);
        let Some(set) = tasks.as_mut() else {
            return;
        };
        while set.try_join_next().is_some() {}
        set.spawn_on(
            async move {
                let Ok(_pass) = this.pass.try_lock() else {
                    return;
                };
                let sdk = guard(&this.reach)
                    .as_ref()
                    .and_then(|(m, _)| m.upgrade())
                    .map(|m| m.sdk_arc());
                let Some(sdk) = sdk else {
                    return;
                };
                let _ = this.fetch(&sdk).await;
            },
            rt,
        );
    }

    pub(crate) fn stop(&self) {
        if let Some(set) = guard(&self.tasks).as_mut() {
            set.abort_all();
            while set.try_join_next().is_some() {}
        }
    }

    pub(crate) async fn close(&self) {
        let set = guard(&self.tasks).take();
        if let Some(mut set) = set {
            set.abort_all();
            while set.join_next().await.is_some() {}
        }
    }
}

impl NetworkSession {
    /// The network's protocol version as the SDK last proved it (the floor
    /// before any proof). In-memory read.
    #[allow(dead_code, reason = "lane E1's shielded gate reads it")]
    pub(crate) fn protocol_version(&self) -> Result<u32, PlatformError> {
        let _op = self.try_enter()?;
        Ok(self.manager()?.sdk_arc().protocol_version_number())
    }

    /// The network's protocol version after one proven read of Platform's
    /// current epoch; the version learned so far when that read fails, and
    /// clamped to at most `PlatformVersion::latest()` so an upgraded network
    /// blocks no flow while `protocol_compatibility` records the real version.
    pub(crate) async fn refresh_protocol_version(self: &Arc<Self>) -> Result<u32, PlatformError> {
        let this = Arc::clone(self);
        Ok(self
            .on_runtime(async move {
                #[cfg(test)]
                crate::coins::pause_at(&this.platform.hold_refresh).await;
                let _op = this.enter().await?;
                let sdk = this.manager()?.sdk_arc();
                // A close does not wait for this read: its guard would hold
                // the close's gate for as long as Platform takes to answer.
                tokio::select! {
                    biased;
                    () = this.gate.until_closed() => return Err(this.not_open()),
                    _ = this.platform.protocol.fetch(&sdk) => {}
                }
                Ok(sdk.protocol_version_number())
            })
            .await?)
    }

    pub(crate) fn kick_protocol_refresh(&self) {
        if self.platform.is_running() {
            self.platform.protocol.kick(&self.rt);
        }
    }
}

/// Queries the newest started epoch (proved) and returns its unclamped
/// `protocol_version`. Inside `ExtendedEpochInfo::fetch_current`, verified
/// response metadata also ratchets `sdk`'s clamped version upward when known.
async fn fetch_epoch_protocol_version(sdk: &dash_sdk::Sdk) -> Option<u32> {
    if !sdk.prove() {
        return None;
    }
    match ExtendedEpochInfo::fetch_current(sdk).await {
        Ok(epoch) => Some(epoch.protocol_version()).filter(|&v| v > 0),
        Err(error) => {
            tracing::warn!(
                target: "dash_sdk::protocol_version",
                %error,
                version = sdk.protocol_version_number(),
                "proven protocol-version refresh failed; keeping the highest \
                 proof-verified version learned so far"
            );
            None
        }
    }
}

/// `sdk`'s protocol version after one proven refresh; the one it holds when
/// the refresh fails (the SDK logs why).
pub(crate) async fn refreshed(sdk: &dash_sdk::Sdk) -> u32 {
    sdk.refresh_protocol_version()
        .await
        .unwrap_or_else(|_| sdk.protocol_version_number())
}

/// The rules at `protocol_version`; a version this build does not know is
/// `internal` (the SDK never ratchets past the latest it knows).
pub(crate) fn platform_version(
    protocol_version: u32,
) -> Result<&'static PlatformVersion, PlatformError> {
    PlatformVersion::get(protocol_version).map_err(|e| PlatformError::Internal {
        detail: format!("protocol version {protocol_version}: {e}"),
    })
}
