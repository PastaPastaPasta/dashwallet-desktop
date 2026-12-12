use std::time::{Duration, Instant};

use nusb::transfer::{In, Interrupt, Out};
use nusb::{Endpoint, MaybeFuture};
use prost::Message;

use crate::{Error, Result, proto};

pub(crate) trait Link {
    fn send(&mut self, packet: [u8; 64], timeout: Duration) -> Result<()>;
    fn receive(&mut self, timeout: Duration) -> Result<[u8; 64]>;
    fn begin_cancel(&mut self) {}
}

pub(crate) struct Usb<'scope> {
    reader: Endpoint<Interrupt, In>,
    writer: Endpoint<Interrupt, Out>,
    cancelled: &'scope dyn Fn() -> bool,
}

impl<'scope> Usb<'scope> {
    pub fn open(cancelled: &'scope dyn Fn() -> bool) -> Result<Self> {
        if cancelled() {
            return Err(Error::Cancelled);
        }
        let mut devices = nusb::list_devices()
            .wait()
            .map_err(|_| Error::Usb)?
            .filter(|info| (info.vendor_id(), info.product_id()) == (0x1209, 0x53c1));
        let device = devices.next().ok_or(Error::Missing)?;
        if devices.next().is_some() {
            return Err(Error::Multiple);
        }
        let handle = device.open().wait().map_err(|_| Error::Usb)?;
        let interface = handle.claim_interface(0).wait().map_err(|_| Error::Usb)?;
        Ok(Self {
            reader: interface.endpoint(0x81).map_err(|_| Error::Usb)?,
            writer: interface.endpoint(0x01).map_err(|_| Error::Usb)?,
            cancelled,
        })
    }
}

impl Link for Usb<'_> {
    fn begin_cancel(&mut self) {
        self.cancelled = &|| false;
    }

    fn send(&mut self, packet: [u8; 64], timeout: Duration) -> Result<()> {
        let transfer = self
            .writer
            .transfer_blocking(packet.to_vec().into(), timeout);
        if transfer.status.is_err() || transfer.actual_len != 64 {
            return Err(Error::Transport);
        }
        Ok(())
    }

    fn receive(&mut self, timeout: Duration) -> Result<[u8; 64]> {
        if self.reader.pending() == 0 {
            self.reader.submit(self.reader.allocate(64));
        }
        let start = Instant::now();
        loop {
            let remaining = timeout
                .checked_sub(start.elapsed())
                .ok_or(Error::Transport)?;
            let reply = self
                .reader
                .wait_next_complete(remaining.min(Duration::from_millis(200)));
            if (self.cancelled)() {
                return Err(Error::Cancelled);
            }
            if let Some(reply) = reply {
                let packet = reply.into_result().map_err(|_| Error::Transport)?;
                return packet[..].try_into().map_err(|_| Error::Protocol);
            }
        }
    }
}

const LIMIT: usize = 64 * 1024;

pub(crate) struct Wire<LinkType> {
    link: LinkType,
    deadline: Instant,
    pub buttons: usize,
}

impl<LinkType: Link> Wire<LinkType> {
    pub fn new(link: LinkType) -> Self {
        Self {
            link,
            deadline: Instant::now() + Duration::from_secs(15 * 60),
            buttons: 0,
        }
    }

    fn remaining(&self) -> Result<Duration> {
        self.deadline
            .checked_duration_since(Instant::now())
            .ok_or(Error::Transport)
    }

    fn write(&mut self, kind: u16, message: impl Message) -> Result<()> {
        let len = message.encoded_len();
        if len > LIMIT {
            return Err(Error::Unsupported);
        }
        let mut frame = Vec::with_capacity(len + 8);
        frame.extend_from_slice(b"##");
        frame.extend_from_slice(&kind.to_be_bytes());
        frame.extend_from_slice(&(len as u32).to_be_bytes());
        message.encode(&mut frame).map_err(|_| Error::Protocol)?;
        for chunk in frame.chunks(63) {
            let mut packet = [0; 64];
            packet[0] = b'?';
            packet[1..=chunk.len()].copy_from_slice(chunk);
            self.link
                .send(packet, self.remaining()?.min(Duration::from_secs(2)))?;
        }
        Ok(())
    }

    fn read(&mut self) -> Result<(u16, Vec<u8>)> {
        let first = self
            .link
            .receive(self.remaining()?.min(Duration::from_secs(180)))?;
        if &first[..3] != b"?##" {
            return Err(Error::Protocol);
        }
        let kind = u16::from_be_bytes([first[3], first[4]]);
        let len = u32::from_be_bytes([first[5], first[6], first[7], first[8]]) as usize;
        if len > LIMIT {
            return Err(Error::Protocol);
        }
        let mut data = first[9..].to_vec();
        while data.len() < len {
            let next = self
                .link
                .receive(self.remaining()?.min(Duration::from_secs(2)))?;
            if next[0] != b'?' {
                return Err(Error::Protocol);
            }
            data.extend_from_slice(&next[1..]);
        }
        data.truncate(len);
        Ok((kind, data))
    }

    fn reply(&mut self) -> Result<(u16, Vec<u8>)> {
        let (kind, bytes) = self.read()?;
        if kind == 3 {
            let failure = proto::Failure::decode(&bytes[..]).map_err(|_| Error::Protocol)?;
            return Err(match failure.code {
                Some(4 | 6) => Error::Cancelled,
                _ => Error::Refused,
            });
        }
        Ok((kind, bytes))
    }

    pub fn call<Response: Message + Default>(
        &mut self,
        kind: u16,
        message: impl Message,
        expect: u16,
    ) -> Result<Response> {
        self.write(kind, message)?;
        for _ in 0..128 {
            let (reply, bytes) = self.reply()?;
            match reply {
                26 => {
                    self.buttons += 1;
                    self.write(27, proto::Empty {})?;
                }
                41 if kind == 11 => self.write(42, proto::PassphraseAck { on_device: true })?,
                _ if reply == expect => {
                    return Response::decode(&bytes[..]).map_err(|_| Error::Protocol);
                }
                _ => return Err(Error::Protocol),
            }
        }
        Err(Error::Protocol)
    }

    pub fn cancel(&mut self) {
        self.link.begin_cancel();
        self.deadline = Instant::now() + Duration::from_secs(1);
        if self.write(20, proto::Empty {}).is_ok() {
            loop {
                match self.read() {
                    Ok((2 | 3, _)) => break,
                    Ok(_) | Err(Error::Protocol) => continue,
                    Err(_) => break,
                }
            }
        }
    }

    pub fn end_session(&mut self) -> Result<()> {
        self.deadline = Instant::now() + Duration::from_secs(1);
        self.write(83, proto::Empty {})?;
        match self.reply()? {
            (2, _) => Ok(()),
            _ => Err(Error::Protocol),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    #[derive(Default)]
    struct Loopback(VecDeque<[u8; 64]>);

    impl Link for Loopback {
        fn send(&mut self, packet: [u8; 64], _: Duration) -> Result<()> {
            self.0.push_back(packet);
            Ok(())
        }

        fn receive(&mut self, _: Duration) -> Result<[u8; 64]> {
            self.0.pop_front().ok_or(Error::Transport)
        }
    }

    #[test]
    fn established_sessions_end_on_success_refusal_and_account_mismatch() {
        use crate::tests::ACCOUNT;
        use key_wallet::bip32::{ChildNumber, ExtendedPubKey};
        let account: ExtendedPubKey = ACCOUNT.parse().unwrap();
        let wrong = account.derive_pub(&[ChildNumber::from(1)]).unwrap();
        let state = proto::Features {
            vendor: Some("trezor.io".into()),
            model: Some("T".into()),
            internal_model: Some("T2T1".into()),
            major_version: 2,
            minor_version: 13,
            initialized: Some(true),
            unlocked: Some(true),
            session_id: Some(vec![1; 32]),
            capabilities: vec![2],
            safety_checks: Some(0),
            ..Default::default()
        };
        let key = proto::PublicKey {
            xpub: ACCOUNT.into(),
            ..Default::default()
        };
        for outcome in [Ok(()), Err(Error::Refused), Err(Error::Mismatch)] {
            let mut wire = Wire::new(Loopback::default());
            wire.write(17, state.clone()).unwrap();
            wire.write(12, key.clone()).unwrap();
            wire.write(17, state.clone()).unwrap();
            if outcome.is_ok() {
                wire.write(17, state.clone()).unwrap();
                wire.write(12, key.clone()).unwrap();
            } else {
                wire.write(3, proto::Failure { code: Some(4) }).unwrap();
            }
            wire.write(
                if outcome == Err(Error::Refused) { 3 } else { 2 },
                proto::Empty {},
            )
            .unwrap();
            let expected = if outcome == Err(Error::Mismatch) {
                wrong
            } else {
                account
            };
            let result = crate::session(
                &mut wire.link,
                account.network,
                Some(&expected),
                |device, _| {
                    assert_ne!(outcome, Err(Error::Mismatch));
                    device.buttons += 1;
                    if outcome.is_ok() {
                        Ok(())
                    } else {
                        Err(Error::Refused)
                    }
                },
            );
            assert_eq!(result, outcome);
            let mut sent = Vec::new();
            while !wire.link.0.is_empty() {
                sent.push(wire.read().unwrap().0);
            }
            if result.is_ok() {
                assert_eq!(sent, [0, 11, 0, 0, 11, 83]);
            } else {
                assert_eq!(sent, [0, 11, 0, 20, 83]);
            }
        }
    }

    impl Link for &mut Loopback {
        fn send(&mut self, packet: [u8; 64], timeout: Duration) -> Result<()> {
            (**self).send(packet, timeout)
        }

        fn receive(&mut self, timeout: Duration) -> Result<[u8; 64]> {
            (**self).receive(timeout)
        }
    }

    #[test]
    fn cancelled_mid_frame_drains_continuations_before_the_next_request() {
        let mut wire = Wire::new(Loopback::default());
        wire.write(
            30,
            proto::Address {
                address: "a".repeat(256),
            },
        )
        .unwrap();
        wire.link.0.pop_front();
        wire.write(3, proto::Failure { code: Some(4) }).unwrap();
        wire.write(2, proto::Empty {}).unwrap();
        wire.write(17, proto::Empty {}).unwrap();
        wire.cancel();
        wire.end_session().unwrap();
        let _: proto::Empty = wire.call(0, proto::Empty {}, 17).unwrap();
        for kind in [20, 83, 0] {
            assert_eq!(wire.read().unwrap(), (kind, vec![]));
        }
        assert!(wire.link.0.is_empty());
    }

    #[test]
    fn end_session_preserves_device_failure_codes() {
        for (code, expected) in [
            (4, Error::Cancelled),
            (6, Error::Cancelled),
            (1, Error::Refused),
        ] {
            let mut wire = Wire::new(Loopback::default());
            wire.write(3, proto::Failure { code: Some(code) }).unwrap();
            assert_eq!(wire.end_session(), Err(expected));
        }
    }

    #[test]
    fn cancellation_drains_the_reply_even_with_an_in_flight_prompt() {
        let mut wire = Wire::new(Loopback::default());
        wire.write(26, proto::Empty {}).unwrap();
        wire.write(3, proto::Failure { code: Some(4) }).unwrap();
        wire.cancel();
        assert_eq!(wire.read().unwrap(), (20, vec![]));
        assert!(wire.link.0.is_empty());
    }

    #[test]
    fn framing_checks_header_length_and_every_continuation() {
        let mut wire = Wire::new(Loopback::default());
        let message = proto::Address {
            address: "a".repeat(256),
        };
        wire.write(30, message.clone()).unwrap();
        assert_eq!(wire.read().unwrap(), (30, message.encode_to_vec()));
        wire.write(30, message.clone()).unwrap();
        wire.link.0[1][0] = 0;
        assert_eq!(wire.read(), Err(Error::Protocol));
        assert_eq!(wire.read(), Err(Error::Protocol));
        let mut wire = Wire::new(Loopback::default());
        wire.write(30, message.clone()).unwrap();
        wire.link.0[0][5..9].copy_from_slice(&u32::MAX.to_be_bytes());
        assert_eq!(wire.read(), Err(Error::Protocol));
        let mut wire = Wire::new(Loopback::default());
        wire.write(30, message.clone()).unwrap();
        wire.link.0.pop_back();
        assert_eq!(wire.read(), Err(Error::Transport));
        wire.deadline = Instant::now();
        assert_eq!(wire.write(30, message), Err(Error::Transport));
    }
}
