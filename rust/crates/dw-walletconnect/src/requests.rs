//! The lifecycle of every admitted `wc_sessionRequest`, from its arrival to
//! the delivery of its one reply, kept in a single map whose entries change
//! state only through the transitions below. The client calls them under its
//! one lock, so arrival, reservation, answer, delivery, expiry, session
//! removal and teardown are each ordered entirely before or after the others.
//!
//! | from                    | transition                    | to                                     |
//! |-------------------------|-------------------------------|----------------------------------------|
//! | —                       | `admit`                       | `Pending`                              |
//! | `Pending` (attached)    | `reserve`                     | `Reserved`                             |
//! | `Reserved` (attached)   | `release`                     | `Pending`                              |
//! | `Pending`/`Reserved`    | `answer`                      | `Answered { sending }`                 |
//! | `Answered { sending }`  | `finish_send`                 | gone (delivered) or `Answered{queued}` |
//! | `Answered { queued }`   | `start_send`                  | `Answered { sending }`                 |
//! | `Pending` (attached)    | `detach` (teardown)           | `Answered { queued }`, denied, detached|
//! | `Pending`, no session key| `detach` (teardown)          | gone                                   |
//! | `Reserved`/`Answered`   | `detach` (teardown)           | same stage, detached                   |
//! | `Pending` (attached)    | `detach_topics` (wallet closed)| gone, untold                          |
//! | `Reserved`/`Answered`   | `detach_topics` (wallet closed)| same stage, detached                  |
//! | any                     | `expire`, `drop_undeliverable`| gone                                   |
//! | detached, not sending   | `expire_detached`             | gone                                   |
//! | attached                | `drop_topic`, `clear_attached`| gone                                   |
//! | attached, not answered  | `clear_unanswered`            | gone                                   |
//!
//! Every other transition is refused and leaves the entry as it was. A
//! detached entry keeps its session key, so its reply still reaches the
//! dapp over a relay connection of its own after teardown cleared the client.

use std::collections::BTreeMap;

use serde_json::Value;
use zeroize::Zeroizing;

use crate::protocol::SessionRequest;

pub(crate) type RequestKey = (String, u64);

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Reply {
    Ok(Value),
    Err { code: i64, message: String },
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Stage {
    /// Admitted and waiting for the wallet's answer.
    Pending,
    /// An approval started; teardown detaches it instead of declining it.
    Reserved,
    /// Answered. `envelope` is the encrypted reply a send already used,
    /// resent byte for byte so the relay drops a duplicate.
    Answered {
        reply: Reply,
        envelope: Option<String>,
        sending: bool,
    },
}

pub(crate) struct Entry {
    pub(crate) request: SessionRequest,
    pub(crate) stage: Stage,
    pub(crate) detached: Option<Zeroizing<[u8; 32]>>,
}

/// Where a reply waiting to be resent goes out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Route {
    /// On the client's relay.
    Attached,
    /// Over a relay connection of its own, after teardown.
    Detached,
}

#[derive(Default)]
pub(crate) struct Requests(BTreeMap<RequestKey, Entry>);

impl Requests {
    pub(crate) fn len(&self) -> usize {
        self.0.len()
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    #[cfg(test)]
    pub(crate) fn contains_key(&self, key: &RequestKey) -> bool {
        self.0.contains_key(key)
    }

    #[cfg(test)]
    pub(crate) fn get(&self, key: &RequestKey) -> Option<&SessionRequest> {
        self.0.get(key).map(|e| &e.request)
    }

    pub(crate) fn entry(&self, key: &RequestKey) -> Option<&Entry> {
        self.0.get(key)
    }

    #[cfg(test)]
    pub(crate) fn keys(&self) -> impl Iterator<Item = &RequestKey> {
        self.0.keys()
    }

    /// Arrival: `request` enters `Pending`, unless its key is already in the
    /// lifecycle.
    pub(crate) fn admit(&mut self, request: SessionRequest) -> bool {
        let key = (request.topic.clone(), request.id);
        if self.0.contains_key(&key) {
            return false;
        }
        self.0.insert(
            key,
            Entry {
                request,
                stage: Stage::Pending,
                detached: None,
            },
        );
        true
    }

    /// Whether `key` still waits for an answer on the client with its
    /// deadline after `cutoff`.
    pub(crate) fn is_waiting(&self, key: &RequestKey, cutoff: u64) -> bool {
        self.0.get(key).is_some_and(|e| {
            e.detached.is_none()
                && matches!(e.stage, Stage::Pending | Stage::Reserved)
                && e.request.expires_at > cutoff
        })
    }

    /// `Pending` → `Reserved` for an approval, while its deadline is after
    /// `cutoff`.
    pub(crate) fn reserve(&mut self, key: &RequestKey, cutoff: u64) -> bool {
        match self.0.get_mut(key) {
            Some(e)
                if e.detached.is_none()
                    && e.stage == Stage::Pending
                    && e.request.expires_at > cutoff =>
            {
                e.stage = Stage::Reserved;
                true
            }
            _ => false,
        }
    }

    /// `Reserved` → `Pending`: the approval ended and left the request open.
    /// A detached request stays reserved: teardown already passed it by.
    pub(crate) fn release(&mut self, key: &RequestKey) -> bool {
        match self.0.get_mut(key) {
            Some(e) if e.detached.is_none() && e.stage == Stage::Reserved => {
                e.stage = Stage::Pending;
                true
            }
            _ => false,
        }
    }

    /// `Pending`/`Reserved` → `Answered { sending }` with `envelope`; the
    /// first answer wins.
    pub(crate) fn answer(&mut self, key: &RequestKey, reply: Reply, envelope: String) -> bool {
        match self.0.get_mut(key) {
            Some(e) if matches!(e.stage, Stage::Pending | Stage::Reserved) => {
                e.stage = Stage::Answered {
                    reply,
                    envelope: Some(envelope),
                    sending: true,
                };
                true
            }
            _ => false,
        }
    }

    /// The end of a send of `key`: gone when it landed or cannot be resent,
    /// otherwise queued again. An attached reply is queued only while
    /// `attached_live` (client enabled, session held); a detached one until
    /// its deadline. The route it is queued on.
    pub(crate) fn finish_send(
        &mut self,
        key: &RequestKey,
        resend: bool,
        attached_live: bool,
    ) -> Option<Route> {
        let entry = self.0.get_mut(key)?;
        let Stage::Answered { sending, .. } = &mut entry.stage else {
            return None;
        };
        if !*sending {
            return None;
        }
        let route = if entry.detached.is_some() {
            Route::Detached
        } else {
            Route::Attached
        };
        if resend && (route == Route::Detached || attached_live) {
            *sending = false;
            return Some(route);
        }
        self.0.remove(key);
        None
    }

    /// The first reply queued on `route`.
    pub(crate) fn first_queued(&self, route: Route) -> Option<RequestKey> {
        self.queued(route).next()
    }

    pub(crate) fn has_queued(&self, route: Route) -> bool {
        self.queued(route).next().is_some()
    }

    fn queued(&self, route: Route) -> impl Iterator<Item = RequestKey> + '_ {
        self.0
            .iter()
            .filter(move |(_, e)| {
                e.detached.is_some() == (route == Route::Detached)
                    && matches!(e.stage, Stage::Answered { sending: false, .. })
            })
            .map(|(k, _)| k.clone())
    }

    /// `Answered { queued }` → `Answered { sending }`: the envelope to send,
    /// encoded with `encode` the first time. An entry whose reply cannot be
    /// encoded is dropped.
    pub(crate) fn start_send(
        &mut self,
        key: &RequestKey,
        encode: impl FnOnce(&Reply) -> Option<String>,
    ) -> Option<String> {
        let entry = self.0.get_mut(key)?;
        let Stage::Answered {
            reply,
            envelope,
            sending,
        } = &mut entry.stage
        else {
            return None;
        };
        if *sending {
            return None;
        }
        if envelope.is_none() {
            *envelope = encode(reply);
        }
        let Some(envelope) = envelope.clone() else {
            self.0.remove(key);
            return None;
        };
        *sending = true;
        Some(envelope)
    }

    /// Teardown: detaches every attached request whose session key
    /// `session_key` still knows, so its one reply can still be delivered:
    /// a `Pending` one is answered with `decline`, and its key returned; a
    /// `Reserved` or `Answered` one keeps its stage. A `Pending` one without
    /// a key is dropped.
    pub(crate) fn detach(
        &mut self,
        decline: &Reply,
        session_key: impl Fn(&str) -> Option<Zeroizing<[u8; 32]>>,
    ) -> Vec<RequestKey> {
        let mut declined = Vec::new();
        self.0.retain(|key, e| {
            if e.detached.is_some() {
                return true;
            }
            e.detached = session_key(&key.0);
            if e.stage == Stage::Pending {
                if e.detached.is_none() {
                    return false;
                }
                e.stage = Stage::Answered {
                    reply: decline.clone(),
                    envelope: None,
                    sending: false,
                };
                declined.push(key.clone());
            }
            true
        });
        declined
    }

    /// A wallet closed: its `topics`' `Pending` requests are dropped untold,
    /// their `Reserved` and `Answered` ones detached as [`Self::detach`]
    /// does, and what stayed attached there dropped.
    pub(crate) fn detach_topics(
        &mut self,
        topics: &[String],
        session_key: impl Fn(&str) -> Option<Zeroizing<[u8; 32]>>,
    ) {
        self.0.retain(|key, e| {
            if e.detached.is_some() || !topics.contains(&key.0) {
                return true;
            }
            if e.stage == Stage::Pending {
                return false;
            }
            e.detached = session_key(&key.0);
            true
        });
        for topic in topics {
            self.drop_topic(topic);
        }
    }

    /// Drops every entry teardown did not detach.
    pub(crate) fn clear_attached(&mut self) {
        self.0.retain(|_, e| e.detached.is_some());
    }

    /// Drops every attached entry not answered yet, keeping the replies
    /// that still wait to be sent.
    pub(crate) fn clear_unanswered(&mut self) {
        self.0
            .retain(|_, e| e.detached.is_some() || matches!(e.stage, Stage::Answered { .. }));
    }

    /// The session of `topic` is gone: drops its attached entries.
    pub(crate) fn drop_topic(&mut self, topic: &str) {
        self.0
            .retain(|(t, _), e| t != topic || e.detached.is_some());
    }

    pub(crate) fn remove(&mut self, key: &RequestKey) -> bool {
        self.0.remove(key).is_some()
    }

    /// Removes every entry past its deadline at `now`; the attached ones that
    /// were still waiting for an answer, which the dapp is told expired.
    pub(crate) fn expire(&mut self, now: u64) -> Vec<RequestKey> {
        let mut unanswered = Vec::new();
        self.0.retain(|key, e| {
            if e.request.expires_at > now {
                return true;
            }
            if e.detached.is_none() && matches!(e.stage, Stage::Pending | Stage::Reserved) {
                unanswered.push(key.clone());
            }
            false
        });
        unanswered
    }

    /// Drops every detached entry past its deadline at `now`, with its
    /// session key, unless a send of its reply is under way; the end of that
    /// send drops it.
    pub(crate) fn expire_detached(&mut self, now: u64) {
        self.0.retain(|_, e| {
            e.detached.is_none()
                || e.request.expires_at > now
                || matches!(e.stage, Stage::Answered { sending: true, .. })
        });
    }

    /// The earliest deadline of a detached entry.
    pub(crate) fn next_detached_deadline(&self) -> Option<u64> {
        (self.0.values())
            .filter(|e| e.detached.is_some())
            .map(|e| e.request.expires_at)
            .min()
    }

    /// Drops what can no longer be delivered at `now`: replies waiting to be
    /// resent past their deadline or, when attached, whose session `live`
    /// no longer holds, and detached requests past their deadline.
    pub(crate) fn drop_undeliverable(&mut self, now: u64, live: impl Fn(&str) -> bool) {
        self.0.retain(|(t, _), e| {
            let expired = e.request.expires_at <= now;
            match (&e.stage, e.detached.is_some()) {
                (Stage::Answered { sending: true, .. }, _) => true,
                (_, true) => !expired,
                (Stage::Answered { .. }, false) => !expired && live(t),
                _ => true,
            }
        });
    }
}

#[cfg(test)]
impl Requests {
    /// Admits `request` already answered with `reply`, waiting to be sent.
    pub(crate) fn queue(&mut self, request: SessionRequest, reply: Reply) {
        let key = (request.topic.clone(), request.id);
        assert!(self.admit(request));
        if let Some(e) = self.0.get_mut(&key) {
            e.stage = Stage::Answered {
                reply,
                envelope: None,
                sending: false,
            };
        }
    }

    pub(crate) fn is_queued(&self, key: &RequestKey) -> bool {
        self.0
            .get(key)
            .is_some_and(|e| matches!(e.stage, Stage::Answered { sending: false, .. }))
    }

    pub(crate) fn queued_len(&self) -> usize {
        self.queued(Route::Attached).count() + self.queued(Route::Detached).count()
    }

    pub(crate) fn set_expiry(&mut self, key: &RequestKey, expires_at: u64) {
        if let Some(e) = self.0.get_mut(key) {
            e.request.expires_at = expires_at;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Metadata;

    fn request(id: u64, expires_at: u64) -> SessionRequest {
        SessionRequest {
            id,
            topic: "t".into(),
            chain_id: String::new(),
            method: String::new(),
            params: Value::Null,
            peer: Metadata {
                name: String::new(),
                description: String::new(),
                url: String::new(),
                icons: vec![],
            },
            expires_at,
        }
    }

    fn key(id: u64) -> RequestKey {
        ("t".into(), id)
    }

    fn ok() -> Reply {
        Reply::Ok(Value::Null)
    }

    fn stage(r: &Requests, id: u64) -> Option<Stage> {
        r.entry(&key(id)).map(|e| e.stage.clone())
    }

    fn with(stages: &[(u64, &str)]) -> Requests {
        let mut r = Requests::default();
        for (id, s) in stages {
            assert!(r.admit(request(*id, 100)));
            match *s {
                "pending" => {}
                "reserved" => assert!(r.reserve(&key(*id), 0)),
                "sending" => assert!(r.answer(&key(*id), ok(), "env".into())),
                "queued" => {
                    assert!(r.answer(&key(*id), ok(), "env".into()));
                    assert_eq!(r.finish_send(&key(*id), true, true), Some(Route::Attached));
                }
                other => panic!("{other}"),
            }
        }
        r
    }

    #[test]
    fn a_detached_entry_goes_with_its_key_at_its_deadline_unless_sending() {
        let mut r = with(&[(1, "reserved"), (2, "sending"), (3, "pending")]);
        assert!(r.admit(request(4, 200)));
        assert!(r.reserve(&key(4), 0));
        assert_eq!(r.next_detached_deadline(), None);
        r.detach(&ok(), |_| Some(Zeroizing::new([7u8; 32])));
        assert_eq!(r.next_detached_deadline(), Some(100));
        r.expire_detached(99);
        assert_eq!(r.len(), 4);
        r.expire_detached(100);
        assert_eq!(stage(&r, 1), None);
        assert_eq!(stage(&r, 3), None);
        assert!(stage(&r, 2).is_some());
        assert_eq!(stage(&r, 4), Some(Stage::Reserved));
        assert_eq!(r.next_detached_deadline(), Some(100));
        assert_eq!(r.finish_send(&key(2), true, false), Some(Route::Detached));
        r.expire_detached(100);
        assert_eq!(stage(&r, 2), None);
        assert_eq!(r.next_detached_deadline(), Some(200));
        r.expire_detached(200);
        assert!(r.is_empty());
        assert_eq!(r.next_detached_deadline(), None);
    }

    #[test]
    fn a_key_enters_the_lifecycle_once() {
        let mut r = Requests::default();
        assert!(r.admit(request(1, 100)));
        assert!(!r.admit(request(1, 200)));
        assert_eq!(r.get(&key(1)).unwrap().expires_at, 100);
    }

    #[test]
    fn only_a_pending_request_with_time_left_is_reserved() {
        let mut r = with(&[
            (1, "pending"),
            (2, "reserved"),
            (3, "sending"),
            (4, "queued"),
        ]);
        assert!(!r.reserve(&key(1), 100));
        assert!(r.reserve(&key(1), 99));
        for id in [1, 2, 3, 4, 9] {
            assert!(!r.reserve(&key(id), 0), "{id}");
        }
        assert_eq!(stage(&r, 1), Some(Stage::Reserved));
    }

    #[test]
    fn only_a_reserved_request_is_released() {
        let mut r = with(&[
            (1, "pending"),
            (2, "reserved"),
            (3, "sending"),
            (4, "queued"),
        ]);
        assert!(r.release(&key(2)));
        assert_eq!(stage(&r, 2), Some(Stage::Pending));
        for id in [1, 2, 3, 4, 9] {
            assert!(!r.release(&key(id)), "{id}");
        }
        assert!(matches!(
            stage(&r, 3),
            Some(Stage::Answered { sending: true, .. })
        ));
    }

    #[test]
    fn the_first_answer_wins() {
        let mut r = with(&[
            (1, "pending"),
            (2, "reserved"),
            (3, "sending"),
            (4, "queued"),
        ]);
        assert!(r.answer(&key(1), ok(), "a".into()));
        assert!(r.answer(&key(2), ok(), "b".into()));
        let err = Reply::Err {
            code: 1,
            message: String::new(),
        };
        for id in [1, 2, 3, 4, 9] {
            assert!(!r.answer(&key(id), err.clone(), "c".into()), "{id}");
            if let Some(Stage::Answered { reply, .. }) = stage(&r, id) {
                assert_eq!(reply, ok());
            }
        }
    }

    #[test]
    fn a_send_ends_only_a_send_in_progress() {
        let mut r = with(&[
            (1, "pending"),
            (2, "reserved"),
            (3, "sending"),
            (4, "queued"),
        ]);
        for id in [1, 2, 4, 9] {
            assert_eq!(r.finish_send(&key(id), true, true), None, "{id}");
            assert_eq!(r.finish_send(&key(id), false, true), None, "{id}");
        }
        assert_eq!(stage(&r, 1), Some(Stage::Pending));
        assert!(matches!(
            stage(&r, 4),
            Some(Stage::Answered { sending: false, .. })
        ));

        assert_eq!(r.finish_send(&key(3), false, true), None);
        assert!(!r.contains_key(&key(3)));
    }

    #[test]
    fn an_attached_reply_is_queued_only_while_its_session_lives() {
        let mut r = with(&[(1, "sending"), (2, "sending")]);
        assert_eq!(r.finish_send(&key(1), true, false), None);
        assert!(!r.contains_key(&key(1)));
        assert_eq!(r.finish_send(&key(2), true, true), Some(Route::Attached));
        assert_eq!(r.first_queued(Route::Attached), Some(key(2)));
        assert_eq!(r.first_queued(Route::Detached), None);
    }

    #[test]
    fn only_a_queued_reply_starts_a_send_and_keeps_its_envelope() {
        let mut r = with(&[
            (1, "pending"),
            (2, "reserved"),
            (3, "sending"),
            (4, "queued"),
        ]);
        for id in [1, 2, 3, 9] {
            assert_eq!(r.start_send(&key(id), |_| Some("x".into())), None, "{id}");
        }
        assert_eq!(
            r.start_send(&key(4), |_| Some("x".into())).as_deref(),
            Some("env")
        );
        assert_eq!(r.start_send(&key(4), |_| Some("x".into())), None);
    }

    #[test]
    fn teardown_declines_pending_and_detaches_reserved_and_answered() {
        let mut r = with(&[
            (1, "pending"),
            (2, "reserved"),
            (3, "sending"),
            (4, "queued"),
        ]);
        let key_for = |_: &str| Some(Zeroizing::new([7u8; 32]));
        let deny = Reply::Err {
            code: 5000,
            message: "User rejected".into(),
        };
        assert_eq!(r.detach(&deny, key_for), vec![key(1)]);
        assert_eq!(
            stage(&r, 1),
            Some(Stage::Answered {
                reply: deny.clone(),
                envelope: None,
                sending: false,
            })
        );
        assert_eq!(
            r.start_send(&key(1), |_| Some("deny".into())),
            Some("deny".into())
        );
        assert_eq!(r.finish_send(&key(1), false, false), None);
        r.clear_attached();
        assert_eq!(r.len(), 3);
        assert!(!r.is_waiting(&key(2), 0));
        assert!(!r.reserve(&key(2), 0));
        assert_eq!(r.first_queued(Route::Detached), Some(key(4)));
        assert_eq!(r.finish_send(&key(3), true, false), Some(Route::Detached));
        assert!(!r.release(&key(2)));
        assert!(r.answer(&key(2), ok(), "late".into()));

        r.drop_topic("t");
        r.drop_undeliverable(0, |_| false);
        assert_eq!(r.len(), 3);
        r.drop_undeliverable(100, |_| false);
        assert_eq!(r.keys().cloned().collect::<Vec<_>>(), vec![key(2)]);
        assert!(r.detach(&deny, key_for).is_empty());
    }

    #[test]
    fn closing_a_wallet_detaches_its_approved_and_answered_requests() {
        let mut r = with(&[
            (1, "pending"),
            (2, "reserved"),
            (3, "sending"),
            (4, "queued"),
        ]);
        assert!(r.admit(SessionRequest {
            topic: "other".into(),
            ..request(5, 100)
        }));
        r.detach_topics(&["t".into()], |_| Some(Zeroizing::new([7u8; 32])));
        assert_eq!(
            r.keys().cloned().collect::<Vec<_>>(),
            vec![("other".into(), 5), key(2), key(3), key(4)]
        );
        assert_eq!(stage(&r, 2), Some(Stage::Reserved));
        assert!(!r.is_waiting(&key(2), 0));
        assert!(r.is_waiting(&("other".into(), 5), 0));
        assert_eq!(r.first_queued(Route::Detached), Some(key(4)));
        assert_eq!(r.finish_send(&key(3), true, false), Some(Route::Detached));
        assert!(r.answer(&key(2), ok(), "late".into()));

        let mut r = with(&[(2, "reserved"), (4, "queued")]);
        r.detach_topics(&["t".into()], |_| None);
        assert!(r.is_empty());
    }

    #[test]
    fn teardown_without_a_session_key_leaves_nothing_to_deliver() {
        let mut r = with(&[(1, "pending"), (2, "reserved"), (4, "queued")]);
        assert!(r.detach(&ok(), |_| None).is_empty());
        r.clear_attached();
        assert!(r.is_empty());
    }

    #[test]
    fn disabling_keeps_only_answers_waiting_to_be_sent() {
        let mut r = with(&[
            (1, "pending"),
            (2, "reserved"),
            (3, "sending"),
            (4, "queued"),
        ]);
        r.clear_unanswered();
        assert_eq!(r.keys().cloned().collect::<Vec<_>>(), vec![key(3), key(4)]);
        r.clear_attached();
        assert!(r.is_empty());
    }

    #[test]
    fn expiry_tells_only_unanswered_attached_requests() {
        let mut r = with(&[
            (1, "pending"),
            (2, "reserved"),
            (3, "sending"),
            (4, "queued"),
        ]);
        assert!(r.admit(request(5, 200)));
        assert_eq!(r.expire(100), vec![key(1), key(2)]);
        assert_eq!(r.keys().cloned().collect::<Vec<_>>(), vec![key(5)]);
    }

    #[test]
    fn a_queued_reply_whose_session_or_deadline_is_gone_is_dropped() {
        let mut r = with(&[(1, "pending"), (3, "sending"), (4, "queued")]);
        r.drop_undeliverable(0, |_| true);
        assert_eq!(r.len(), 3);
        r.drop_undeliverable(100, |_| true);
        assert!(r.contains_key(&key(1)) && r.contains_key(&key(3)));
        assert!(!r.contains_key(&key(4)));
        assert!(r.admit(request(4, 200)));
        assert!(r.answer(&key(4), ok(), "env".into()));
        assert_eq!(r.finish_send(&key(4), true, true), Some(Route::Attached));
        r.drop_undeliverable(0, |_| false);
        assert!(!r.contains_key(&key(4)));
        r.drop_topic("t");
        assert!(r.is_empty());
    }
}
