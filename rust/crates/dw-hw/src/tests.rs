use super::*;
use std::net::UdpSocket;
use std::str::FromStr;
use std::time::Duration;

pub(crate) const ACCOUNT: &str = "tpubDDKn3FtHc74CaRrRbi1WFdJNaaenZkDWqq9NsEhcafnDZ4VuKeuLG2aKHm5SuwuLgAhRkkfHqcCxpnVNSrs5kJYZXwa6Ud431VnevzzzK3U";

pub(crate) struct Emulator {
    channel: UdpSocket,
    approve: bool,
}

impl Emulator {
    pub fn new(approve: bool) -> Self {
        let channel = UdpSocket::bind("127.0.0.1:0").unwrap();
        channel.connect("127.0.0.1:24524").unwrap();
        Self { channel, approve }
    }
}

impl Link for Emulator {
    fn send(&mut self, packet: [u8; 64], _: Duration) -> Result<()> {
        self.channel.send(&packet).unwrap();
        if &packet[..5] == b"?##\x00\x1b" {
            let debug = UdpSocket::bind("127.0.0.1:0").unwrap();
            std::thread::sleep(Duration::from_millis(150));
            let mut decision = [0; 64];
            decision[..10].copy_from_slice(b"?##\x00\x64\x00\x00\x00\x02\x08");
            decision[10] = self.approve.into();
            debug.send_to(&decision, "127.0.0.1:24525").unwrap();
            if !self.approve {
                std::thread::sleep(Duration::from_millis(250));
                decision[10] = 1;
                debug.send_to(&decision, "127.0.0.1:24525").unwrap();
            }
        }
        Ok(())
    }

    fn receive(&mut self, timeout: Duration) -> Result<[u8; 64]> {
        self.channel
            .set_read_timeout(Some(timeout.min(Duration::from_secs(4))))
            .unwrap();
        let mut packet = [0; 64];
        match self.channel.recv(&mut packet) {
            Ok(64) => Ok(packet),
            _ => Err(Error::Transport),
        }
    }
}

#[test]
#[ignore = "requires a local T2T1 emulator with the all x12 test mnemonic"]
fn emulator() {
    let (main_key, main_address) =
        session(Emulator::new(true), Network::Mainnet, None, pair_device).unwrap();
    let main_path = DerivationPath::from_str("m/44'/5'/0'/0/0").unwrap();
    session(
        Emulator::new(true),
        Network::Mainnet,
        Some(&main_key),
        |device, key| message(device, key, &main_path, &main_address, b"Dash fixture"),
    )
    .unwrap();
    let network = Network::Testnet;
    let (key, address) = session(Emulator::new(true), network, None, pair_device).unwrap();
    assert_eq!(key.to_string(), ACCOUNT);
    let path = DerivationPath::from_str("m/44'/1'/0'/0/0").unwrap();
    session(Emulator::new(true), network, Some(&key), |device, key| {
        message(device, key, &path, &address, b"Dash fixture")
    })
    .unwrap();
    assert_eq!(
        session(Emulator::new(false), network, Some(&key), pair_device),
        Err(Error::Cancelled)
    );
    let wrong = key.derive_pub(&[ChildNumber::from(0)]).unwrap();
    assert_eq!(
        session(Emulator::new(true), network, Some(&wrong), pair_device),
        Err(Error::Mismatch)
    );
    transaction::tests::emulator_payment();
}

#[test]
fn message_display_limits() {
    assert_eq!(validate_message(b"Dash fixture\nLine 2"), Ok(()));
    assert_eq!(validate_message(&[b'a'; 1024]), Ok(()));
    for text in [b"".as_slice(), &[b'a'; 1025], b"a\0b", b"\x7f", b"\xff"] {
        assert_eq!(validate_message(text), Err(Error::Unsupported));
    }
}

#[test]
fn account_scope() {
    let drkp = "drkpS19nGNyoAxn6yWnv98rRYwdr3EUnXB1m7KETGH4P1Dts6M3YMPxL9kuCzGrnCyKcsFipEVnUH2Sx1LGhURnJUh4QbSZWsxMXVNj1sQBX4DB";
    let main = parse_account(drkp, Network::Mainnet).unwrap();
    let (_, public) = derive(&main, &"m/44'/5'/0'/0/0".parse().unwrap()).unwrap();
    assert_eq!(
        Address::p2pkh(&public, main.network).to_string(),
        "XdTw4G5AWW4cogGd7ayybyBNDbuB45UpgH"
    );
    assert_eq!(parse_account(drkp, Network::Testnet), Err(Error::Mismatch));
    assert_eq!(
        parse_account(ACCOUNT, Network::Mainnet),
        Err(Error::Mismatch)
    );
    let key = ExtendedPubKey::from_str(ACCOUNT).unwrap();
    for text in [
        "m/44'/5'/0'/0/1",
        "m/44'/1'/1'/0/1",
        "m/44'/1'/0'/2/0",
        "m/44'/1'/0'/1/1'",
        "m/9'/1'/0'/0/1",
    ] {
        assert_eq!(
            derive(&key, &text.parse().unwrap()),
            Err(Error::Unsupported)
        );
    }
}
