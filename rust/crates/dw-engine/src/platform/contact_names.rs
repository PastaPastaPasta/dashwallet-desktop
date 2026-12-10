//! Contact usernames for the contacts read model (DP2-01). platform-wallet
//! keeps contacts' profiles but not their DPNS names, so the session keeps
//! them: a read that shows a contact whose names are not known (or are stale)
//! queues a background fetch, and the fetch signals `Platform{Contacts}` for
//! the identities that asked once the names land or change. Reads never wait.
//! In memory only: a cold start shows display names and aliases until the
//! first fetch answers. Every name as it lands is reported to provenance
//! (`Provenance::show_labels`), whose re-fetch verifies the names shown.
//!
//! An identity may own several names. The one a contact shows is [`pick`]ed
//! from them: the name the wallet added the contact by (the search hit or
//! link a request went out under, kept in app.sqlite as the wallet's
//! `CHOSEN_PREFIX` setting so it survives a restart, a re-sync and a
//! `.dwbackup`), unless the identity also owns a contested name, which then
//! wins; a contact added any other way shows the first by normalized label,
//! as before. A chosen name shows only once a fetch found the identity
//! owning it.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dash_sdk::platform::dpns_usernames::{convert_to_homograph_safe_chars, is_contested_username};
use dpp::platform_value::string_encoding::Encoding;
use dpp::prelude::Identifier;

use super::errors::PlatformError;
use super::runtime::guard;
use crate::{NetworkSession, PlatformChange, WalletId};

/// The wallet-scoped setting that holds the name a contact was added by:
/// the key is this and the contact's Base58 id, the value the name.
pub(crate) const CHOSEN_PREFIX: &str = "dp_contact_name/";

/// How long a fetched name is shown before it is asked for again.
const FRESH: Duration = Duration::from_secs(3600);
/// How long after a failed fetch the next read retries.
const RETRY: Duration = Duration::from_secs(60);
/// The names of one identity a fetch reads (DPNS `records.identity`).
const NAMES_PER_IDENTITY: u32 = 10;
/// How long one fetch may take before it counts as failed.
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) type BoxedFuture<'a, T> = std::pin::Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Where usernames come from: the SDK, or a test's script.
pub(super) trait NameSource: Send + Sync {
    /// The usernames `identity` holds, in any order; empty if none.
    fn usernames(
        &self,
        identity: Identifier,
    ) -> BoxedFuture<'_, Result<Vec<String>, PlatformError>>;
}

/// DPNS through the SDK: of the first `NAMES_PER_IDENTITY` domains Platform
/// returns for the identity, those whose `records.identity` and owner are
/// the identity (Platform has no main name; the contact's own pick is local
/// to their wallet).
struct SdkNames(Arc<dash_sdk::Sdk>);

impl NameSource for SdkNames {
    fn usernames(
        &self,
        identity: Identifier,
    ) -> BoxedFuture<'_, Result<Vec<String>, PlatformError>> {
        Box::pin(async move {
            let names = (self.0)
                .get_dpns_usernames_by_identity(identity, Some(NAMES_PER_IDENTITY))
                .await?;
            Ok(names
                .into_iter()
                .filter(|n| n.owner_id == identity && n.records_identity_id == Some(identity))
                .map(|n| n.label)
                .collect())
        })
    }
}

/// `names` first by normalized label (then spelling), one per normalized
/// label.
fn ordered(mut names: Vec<String>) -> Vec<String> {
    names.sort_by_cached_key(|n| (convert_to_homograph_safe_chars(n), n.clone()));
    names.dedup_by_key(|n| convert_to_homograph_safe_chars(n));
    names
}

/// The name a contact shows of `labels`, the names its identity holds first
/// by normalized label. With `chosen` (the name the wallet added it by)
/// among them: a contested name of the identity, the chosen one first, else
/// the chosen one as Platform spells it. Otherwise the first, as a contact
/// added any other way shows.
pub(super) fn pick<'a>(labels: &'a [String], chosen: Option<&str>) -> Option<&'a str> {
    let first = labels.first()?;
    let normalized = chosen.map(convert_to_homograph_safe_chars);
    let Some(named) =
        (labels.iter()).find(|l| Some(convert_to_homograph_safe_chars(l)) == normalized)
    else {
        return Some(first);
    };
    if is_contested_username(named) {
        return Some(named);
    }
    Some(
        labels
            .iter()
            .find(|l| is_contested_username(l))
            .unwrap_or(named),
    )
}

#[derive(Debug, Default)]
struct NameState {
    /// The identity's names, first by normalized label.
    labels: Vec<String>,
    /// When the last fetch answered, and whether it failed.
    checked: Option<(Instant, bool)>,
    in_flight: bool,
    /// The identities whose reads showed this contact since the fetch was
    /// queued: each gets a `Contacts` signal when it lands.
    waiters: BTreeSet<(WalletId, String)>,
}

impl NameState {
    fn due(&self, now: Instant) -> bool {
        !self.in_flight
            && self.checked.is_none_or(|(at, failed)| {
                now.duration_since(at) >= if failed { RETRY } else { FRESH }
            })
    }
}

/// A wallet's chosen names (`CHOSEN_PREFIX`), by contact.
#[derive(Debug, Default)]
struct Chosen {
    names: HashMap<Identifier, String>,
    loaded: bool,
    /// The load running now, by its epoch; a load of an earlier entry (a
    /// wallet forgotten meanwhile) lands nothing.
    loading: Option<u64>,
    /// The identities whose reads came before the load: each gets a
    /// `Contacts` signal when it lands.
    waiters: BTreeSet<String>,
}

/// The session's contact usernames. Clones share them.
#[derive(Default, Clone)]
pub(crate) struct ContactNames {
    states: Arc<Mutex<HashMap<Identifier, NameState>>>,
    chosen: Arc<Mutex<HashMap<WalletId, Chosen>>>,
    loads: Arc<std::sync::atomic::AtomicU64>,
    /// Tests: replaces the SDK.
    #[cfg(test)]
    pub(super) source: Arc<Mutex<Option<Arc<dyn NameSource>>>>,
}

impl ContactNames {
    /// The first name fetched for `identity`, as a contact added without a
    /// chosen name shows.
    #[cfg(test)]
    pub(super) fn label(&self, identity: &Identifier) -> Option<String> {
        guard(&self.states).get(identity)?.labels.first().cloned()
    }

    /// Every name fetched for `identity`, first by normalized label.
    pub(super) fn labels(&self, identity: &Identifier) -> Vec<String> {
        (guard(&self.states).get(identity)).map_or_else(Vec::new, |s| s.labels.clone())
    }

    /// The name `contact` shows to wallet `wallet` ([`pick`]).
    pub(crate) fn shown(&self, wallet: &WalletId, contact: &Identifier) -> Option<String> {
        let chosen = guard(&self.chosen);
        let chosen = chosen.get(wallet).and_then(|c| c.names.get(contact));
        let states = guard(&self.states);
        pick(&states.get(contact)?.labels, chosen.map(String::as_str)).map(str::to_owned)
    }

    /// Records in memory that wallet `wallet` added `contact` by `name`; the
    /// name chosen before, for [`Self::unchoose`].
    pub(super) fn choose(
        &self,
        wallet: WalletId,
        contact: Identifier,
        name: String,
    ) -> Option<String> {
        (guard(&self.chosen).entry(wallet).or_default().names).insert(contact, name)
    }

    /// Undoes [`Self::choose`]: `before` is what it returned.
    pub(super) fn unchoose(&self, wallet: WalletId, contact: Identifier, before: Option<String>) {
        let mut chosen = guard(&self.chosen);
        let names = &mut chosen.entry(wallet).or_default().names;
        match before {
            Some(name) => names.insert(contact, name),
            None => names.remove(&contact),
        };
    }

    /// The epoch of a load of wallet `wallet`'s chosen names to start now,
    /// if one is due; records `waiter` while one runs.
    fn claim_chosen(&self, wallet: WalletId, waiter: &str) -> Option<u64> {
        let mut chosen = guard(&self.chosen);
        let c = chosen.entry(wallet).or_default();
        if c.loaded {
            return None;
        }
        c.waiters.insert(waiter.to_owned());
        if c.loading.is_some() {
            return None;
        }
        let epoch = (self.loads).fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        c.loading = Some(epoch);
        Some(epoch)
    }

    /// Lands load `epoch` of wallet `wallet`'s chosen names (`None`: it
    /// failed and the next read retries); the identities to signal. A name
    /// chosen meanwhile stays.
    fn land_chosen(
        &self,
        wallet: WalletId,
        epoch: u64,
        rows: Option<Vec<(Identifier, String)>>,
    ) -> BTreeSet<String> {
        let mut chosen = guard(&self.chosen);
        let Some(c) = (chosen.get_mut(&wallet)).filter(|c| c.loading == Some(epoch)) else {
            return BTreeSet::new();
        };
        c.loading = None;
        let Some(rows) = rows else {
            return BTreeSet::new();
        };
        c.loaded = true;
        for (contact, name) in rows {
            c.names.entry(contact).or_insert(name);
        }
        std::mem::take(&mut c.waiters)
    }

    /// Marks the due ones of `ids` in flight and records `waiter` on each
    /// one still to land; the ones to fetch now.
    fn claim(
        &self,
        ids: impl IntoIterator<Item = Identifier>,
        waiter: (WalletId, String),
    ) -> Vec<Identifier> {
        let now = Instant::now();
        let mut states = guard(&self.states);
        let mut claimed = Vec::new();
        for id in ids {
            let state = states.entry(id).or_default();
            if state.due(now) {
                state.in_flight = true;
                claimed.push(id);
            }
            if state.in_flight {
                state.waiters.insert(waiter.clone());
            }
        }
        claimed
    }

    /// Tests: whether a fetch for `identity` is still owed.
    #[cfg(test)]
    pub(super) fn in_flight(&self, identity: &Identifier) -> bool {
        guard(&self.states)
            .get(identity)
            .is_some_and(|s| s.in_flight)
    }

    /// Tests: makes `identity`'s name due again.
    #[cfg(test)]
    pub(super) fn expire(&self, identity: &Identifier) {
        if let Some(state) = guard(&self.states).get_mut(identity) {
            state.checked = None;
        }
    }

    /// Tests: lands `name` for `identity` without a fetch.
    #[cfg(test)]
    pub(super) fn show(&self, identity: Identifier, name: &str) {
        let mut states = guard(&self.states);
        let state = states.entry(identity).or_default();
        state.labels = vec![name.to_owned()];
        state.checked = Some((Instant::now(), false));
    }

    /// Shows no name for `identity`, as a fetch that found none does.
    #[cfg(test)]
    pub(super) fn hide(&self, identity: Identifier) {
        guard(&self.states).entry(identity).or_default().labels = Vec::new();
    }

    /// Drops the waiters and chosen names of a wallet the session forgets.
    pub(super) fn forget(&self, wallet: &WalletId) {
        for state in guard(&self.states).values_mut() {
            state.waiters.retain(|(w, _)| w != wallet);
        }
        guard(&self.chosen).remove(wallet);
    }

    /// Stores a fetch's answer; the identities to signal (none when nothing
    /// shown changed). Changed names are published while the names are
    /// locked, so publications follow the landings and the last one is the
    /// names shown (Sol r3 R3-01). A failure keeps the names and publishes
    /// nothing.
    fn land(
        &self,
        id: Identifier,
        answer: Result<Vec<String>, PlatformError>,
        publish: Publish<'_>,
    ) -> BTreeSet<(WalletId, String)> {
        let mut states = guard(&self.states);
        let state = states.entry(id).or_default();
        state.in_flight = false;
        let waiters = std::mem::take(&mut state.waiters);
        match answer.map(ordered) {
            Ok(labels) => {
                state.checked = Some((Instant::now(), false));
                if state.labels != labels {
                    state.labels = labels;
                    publish(id, &state.labels);
                    return waiters;
                }
            }
            Err(e) => {
                tracing::debug!(error = %e, "could not fetch a contact's username");
                state.checked = Some((Instant::now(), true));
            }
        }
        BTreeSet::new()
    }

    /// Lands a fetch that never answered: the name stays, nothing to
    /// publish.
    fn fail(&self, id: Identifier) {
        self.land(id, Err(PlatformError::Unavailable), &|_, _| {});
    }
}

/// Where a landing publishes changed names: `Provenance::show_labels`.
type Publish<'a> = &'a dyn Fn(Identifier, &[String]);

/// The names a fetch task still owes an answer. Whatever it has not landed
/// when it ends (session close, a panic, the runtime shutting down) lands
/// as failed, so no name stays in flight.
struct Owed {
    names: ContactNames,
    ids: VecDeque<Identifier>,
}

impl Drop for Owed {
    fn drop(&mut self) {
        for id in self.ids.drain(..) {
            self.names.fail(id);
        }
    }
}

impl NetworkSession {
    fn name_source(&self) -> Option<Arc<dyn NameSource>> {
        #[cfg(test)]
        if let Some(source) = guard(&self.platform.contacts.names.source).clone() {
            return Some(source);
        }
        let manager = self.manager().ok()?;
        Some(Arc::new(SdkNames(manager.sdk_arc())))
    }

    /// Queues a background fetch of the due names among `ids`, shown to
    /// `identity` of wallet `id`, and a load of the wallet's chosen names
    /// once. Session close cancels them (`ContactsRuntime::close`).
    pub(super) fn fetch_contact_names(
        &self,
        id: WalletId,
        identity: &str,
        ids: impl IntoIterator<Item = Identifier>,
    ) {
        if !self.platform.enabled {
            return;
        }
        self.load_chosen_names(id, identity);
        let names = self.platform.contacts.names.clone();
        let claimed = names.claim(ids, (id, identity.to_owned()));
        if claimed.is_empty() {
            return;
        }
        let (Some(source), Ok(live)) = (self.name_source(), self.live()) else {
            for contact in claimed {
                names.fail(contact);
            }
            return;
        };
        let (hub, provenance) = (Arc::clone(&self.hub), live.provenance);
        let mut owed = Owed {
            names,
            ids: claimed.into(),
        };
        (self.platform.contacts).spawn(&self.rt, async move {
            while let Some(&contact) = owed.ids.front() {
                let answer = tokio::time::timeout(FETCH_TIMEOUT, source.usernames(contact))
                    .await
                    .unwrap_or(Err(PlatformError::Timeout));
                owed.ids.pop_front();
                let publish = |c, labels: &[String]| provenance.show_labels(c, labels);
                for (wallet, identity) in owed.names.land(contact, answer, &publish) {
                    (hub.pump).mark_platform(wallet, [PlatformChange::Contacts { identity }]);
                }
            }
        });
    }
}

impl NetworkSession {
    /// Loads wallet `id`'s chosen names from app.sqlite in the background,
    /// once; `identity` gets a `Contacts` signal when they land.
    fn load_chosen_names(&self, id: WalletId, identity: &str) {
        let names = self.platform.contacts.names.clone();
        let Some(epoch) = names.claim_chosen(id, identity) else {
            return;
        };
        let Ok(live) = self.live() else {
            names.land_chosen(id, epoch, None);
            return;
        };
        let (db, hub) = (live.appdb, Arc::clone(&self.hub));
        (self.platform.contacts).spawn(&self.rt, async move {
            let scope = id.to_string();
            let read = crate::coins::appdb_job(db, move |db| {
                db.settings_with_prefix(&scope, CHOSEN_PREFIX)
            })
            .await;
            let rows = read
                .inspect_err(|e| tracing::warn!(wallet_id = %id, error = %e, "chosen contact names not loaded"))
                .ok()
                .map(|rows| {
                    (rows.into_iter())
                        .filter_map(|(key, name)| {
                            let contact = key.strip_prefix(CHOSEN_PREFIX)?;
                            Some((Identifier::from_string(contact, Encoding::Base58).ok()?, name))
                        })
                        .collect()
                });
            let waiters = names.land_chosen(id, epoch, rows);
            if !waiters.is_empty() {
                let changes = waiters.into_iter().map(|identity| PlatformChange::Contacts { identity });
                (hub.pump).mark_platform(id, changes);
            }
        });
    }

    /// Records durably that wallet `id` added `contact` by `name`.
    pub(super) async fn record_chosen_name(
        &self,
        id: WalletId,
        contact: Identifier,
        name: String,
    ) -> Result<(), crate::EngineError> {
        let (scope, key) = (id.to_string(), chosen_key(&contact));
        self.appdb_op(move |db| db.set_setting_durable(&scope, &key, Some(&name)))
            .await
    }
}

/// The `CHOSEN_PREFIX` key of `contact`.
pub(crate) fn chosen_key(contact: &Identifier) -> String {
    format!("{CHOSEN_PREFIX}{}", contact.to_string(Encoding::Base58))
}

#[cfg(test)]
mod tests {
    use super::super::provenance::Provenance;
    use super::*;

    const W: WalletId = WalletId([0xAA; 32]);

    fn id(n: u8) -> Identifier {
        Identifier::from([n; 32])
    }

    fn waiter(owner: &str) -> (WalletId, String) {
        (W, owner.to_owned())
    }

    /// One fetch at a time per name, every reader meanwhile waits for it, and
    /// only a change signals; a failure signals no one and is not retried at
    /// once.
    #[test]
    fn a_name_is_fetched_once_and_signals_only_a_change() {
        let names = ContactNames::default();
        assert_eq!(names.claim([id(2), id(3)], waiter("a")), [id(2), id(3)]);
        assert!(names.claim([id(2)], waiter("b")).is_empty());
        assert_eq!(
            names.land(id(2), Ok(vec!["bob".into()]), &|_, _| {}),
            BTreeSet::from([waiter("a"), waiter("b")])
        );
        assert_eq!(names.label(&id(2)).as_deref(), Some("bob"));
        assert!(names.claim([id(2)], waiter("a")).is_empty());

        assert!(
            names
                .land(id(3), Err(PlatformError::Unavailable), &|_, _| {})
                .is_empty()
        );
        assert_eq!(names.label(&id(3)), None);
        assert!(names.claim([id(3)], waiter("a")).is_empty());

        // Stale again, the same answer: nothing shown changes.
        guard(&names.states).get_mut(&id(2)).unwrap().checked = None;
        assert_eq!(names.claim([id(2)], waiter("a")), [id(2)]);
        assert!(
            names
                .land(id(2), Ok(vec!["bob".into()]), &|_, _| {})
                .is_empty()
        );
        // A name that goes away is a change.
        guard(&names.states).get_mut(&id(2)).unwrap().checked = None;
        assert_eq!(names.claim([id(2)], waiter("a")), [id(2)]);
        assert_eq!(
            names.land(id(2), Ok(vec![]), &|_, _| {}),
            BTreeSet::from([waiter("a")])
        );
        assert_eq!(names.label(&id(2)), None);
    }

    /// A forgotten wallet's readers are not signalled; a fetch task that
    /// ends early lands what it owed as failed.
    #[test]
    fn forgotten_waiters_and_owed_names() {
        let names = ContactNames::default();
        let other = (WalletId([0xBB; 32]), "b".to_owned());
        names.claim([id(2)], waiter("a"));
        names.claim([id(2)], other.clone());
        names.forget(&W);
        assert_eq!(
            names.land(id(2), Ok(vec!["bob".into()]), &|_, _| {}),
            BTreeSet::from([other])
        );

        names.claim([id(3), id(4)], waiter("a"));
        drop(Owed {
            names: names.clone(),
            ids: VecDeque::from([id(3), id(4)]),
        });
        let states = guard(&names.states);
        for n in [3, 4] {
            let state = &states[&id(n)];
            assert!(!state.in_flight);
            assert!(state.checked.is_some_and(|(_, failed)| failed));
        }
    }

    /// Sol r3 R3-01: a landing publishes its name while the names are
    /// locked, so an earlier landing's publication can never overwrite a
    /// later one, however long it stalls. Worker A lands `bob` and stalls in
    /// its publication; worker B, due again meanwhile, re-spells the name or
    /// withdraws it, and lands only after A has published. Provenance ends
    /// with the name shown. A failure publishes nothing.
    #[test]
    fn a_landing_publishes_before_the_next_one_lands() {
        let bob = id(2);
        for later in [Some("B0b"), None] {
            let names = ContactNames::default();
            let appdb = Arc::new(dw_appdb::AppDb::open_in_memory().unwrap());
            let provenance = Arc::new(Provenance::open(appdb));
            let b = Mutex::new(None);
            names.claim([bob], waiter("a"));
            names.land(bob, Ok(vec!["bob".into()]), &|contact, label| {
                assert!(names.states.try_lock().is_err(), "published unlocked");
                // Worker B.
                let (b_names, b_provenance) = (names.clone(), Arc::clone(&provenance));
                *guard(&b) = Some(std::thread::spawn(move || {
                    b_names.expire(&bob);
                    assert_eq!(b_names.claim([bob], waiter("a")), [bob]);
                    let publish = |c, labels: &[String]| b_provenance.show_labels(c, labels);
                    b_names.land(
                        bob,
                        Ok(later.map(str::to_owned).into_iter().collect()),
                        &publish,
                    );
                }));
                std::thread::sleep(Duration::from_millis(200));
                let landed = guard(&b).as_ref().is_some_and(|b| b.is_finished());
                assert!(!landed, "B landed during A's publication");
                provenance.show_labels(contact, labels);
            });
            guard(&b).take().unwrap().join().unwrap();
            assert_eq!(names.label(&bob).as_deref(), later);
            let shown: Vec<_> = (later.iter()).map(|l| (bob, l.to_string())).collect();
            assert_eq!(provenance.shown_labels(), shown);

            names.expire(&bob);
            assert_eq!(names.claim([bob], waiter("a")), [bob]);
            let published = |_, _: &[String]| panic!("a failure published");
            names.land(bob, Err(PlatformError::Unavailable), &published);
            assert_eq!(names.label(&bob).as_deref(), later);
            assert_eq!(provenance.shown_labels(), shown);
        }
    }

    /// A name is due when never asked, an hour after an answer, a minute
    /// after a failure, and never while in flight.
    #[test]
    fn when_a_name_is_due() {
        let now = Instant::now();
        let second = Duration::from_secs(1);
        let checked = |failed| NameState {
            checked: Some((now, failed)),
            ..Default::default()
        };
        assert!(NameState::default().due(now));
        assert!(!checked(false).due(now + FRESH - second));
        assert!(checked(false).due(now + FRESH));
        assert!(!checked(true).due(now + RETRY - second));
        assert!(checked(true).due(now + RETRY));
        let flying = NameState {
            in_flight: true,
            ..Default::default()
        };
        assert!(!flying.due(now + FRESH));
    }

    fn labels(names: &[&str]) -> Vec<String> {
        ordered(names.iter().map(|n| n.to_string()).collect())
    }

    /// The issue's identity holds three names. Added by any of them, it
    /// shows that one as Platform spells it; with no choice, or a choice it
    /// does not hold, the first by normalized label, as before.
    #[test]
    fn a_contact_shows_the_name_it_was_added_by() {
        let held = labels(&["xkIsAlittle69", "23456789876543234567", "zz-top-2"]);
        assert_eq!(held, ["23456789876543234567", "xkIsAlittle69", "zz-top-2"]);
        assert_eq!(pick(&held, None), Some("23456789876543234567"));
        assert_eq!(pick(&held, Some("xkisalittle69")), Some("xkIsAlittle69"));
        assert_eq!(pick(&held, Some("XK1SAL1TTLE69")), Some("xkIsAlittle69"));
        assert_eq!(pick(&held, Some("zz-top-2")), Some("zz-top-2"));
        assert_eq!(
            pick(&held, Some("someone-else")),
            Some("23456789876543234567")
        );
        assert_eq!(pick(&[], Some("xkisalittle69")), None);
    }

    /// A contested name the identity holds wins over the chosen one; a
    /// chosen contested name stays itself. Without a choice the first name
    /// shows, contested or not.
    #[test]
    fn a_contested_name_wins_over_the_chosen_one() {
        let held = labels(&["xkisalittle69", "23456789876543234567", "premium"]);
        assert_eq!(pick(&held, Some("xkisalittle69")), Some("premium"));
        assert_eq!(pick(&held, None), Some("23456789876543234567"));
        let two = labels(&["alpha", "bravo", "x-9"]);
        assert_eq!(pick(&two, Some("bravo")), Some("bravo"));
        assert_eq!(pick(&two, Some("x-9")), Some("alpha"));
    }

    /// A single-name identity shows its name whatever was chosen.
    #[test]
    fn a_single_name_identity_is_unchanged() {
        let one = labels(&["bob"]);
        for chosen in [None, Some("bob"), Some("B0B"), Some("other")] {
            assert_eq!(pick(&one, chosen), Some("bob"));
        }
    }

    /// The names shown: a fetch's names with the wallet's choice, per
    /// wallet. A load lands once, signals its waiters, and keeps a name
    /// chosen meanwhile; a failed one is claimed again.
    #[test]
    fn chosen_names_load_once_per_wallet() {
        let names = ContactNames::default();
        let other = WalletId([0xBB; 32]);
        names.claim([id(2)], waiter("a"));
        names.land(id(2), Ok(vec!["zed".into(), "amy".into()]), &|_, _| {});
        assert_eq!(names.labels(&id(2)), ["amy", "zed"]);
        assert_eq!(names.shown(&W, &id(2)).as_deref(), Some("amy"));

        let first = names.claim_chosen(W, "a").unwrap();
        assert_eq!(names.claim_chosen(W, "b"), None);
        assert!(names.land_chosen(W, first, None).is_empty());
        let second = names.claim_chosen(W, "a").unwrap();
        assert_ne!(first, second);
        assert_eq!(names.choose(W, id(3), "carol".into()), None);
        assert_eq!(names.choose(W, id(4), "dan".into()), None);
        names.unchoose(W, id(4), None);
        let rows = vec![(id(2), "zed".to_owned()), (id(3), "stale".to_owned())];
        // An earlier load lands nothing.
        assert!(names.land_chosen(W, first, Some(rows.clone())).is_empty());
        assert_eq!(names.shown(&W, &id(2)).as_deref(), Some("amy"));
        assert_eq!(
            names.land_chosen(W, second, Some(rows)),
            BTreeSet::from(["a".to_owned(), "b".to_owned()])
        );
        assert_eq!(names.claim_chosen(W, "a"), None);
        assert_eq!(names.shown(&W, &id(2)).as_deref(), Some("zed"));
        assert_eq!(names.shown(&other, &id(2)).as_deref(), Some("amy"));
        assert_eq!(guard(&names.chosen)[&W].names[&id(3)], "carol");
        assert!(!guard(&names.chosen)[&W].names.contains_key(&id(4)));

        // A load from before a forget lands nothing into the new entry.
        let stale = names.claim_chosen(other, "a").unwrap();
        names.forget(&other);
        let fresh = names.claim_chosen(other, "a").unwrap();
        let rows = vec![(id(2), "zed".to_owned())];
        assert!(names.land_chosen(other, stale, Some(rows)).is_empty());
        assert_eq!(names.shown(&other, &id(2)).as_deref(), Some("amy"));
        assert!(!names.land_chosen(other, fresh, Some(vec![])).is_empty());

        names.forget(&W);
        assert_eq!(names.shown(&W, &id(2)).as_deref(), Some("amy"));
        assert!(names.claim_chosen(W, "a").is_some());
    }
}
