//! WalletConnect v2 pairing URI parsing (`wc:<topic>@2?relay-protocol=irn&symKey=<hex>`).

use zeroize::Zeroizing;

use crate::Error;
use crate::crypto::decode_hex_32;

const MAX_URI_BYTES: usize = 4096;

#[derive(Clone, PartialEq, Eq)]
pub struct PairingUri {
    pub topic: String,
    pub version: u8,
    pub relay_protocol: String,
    pub sym_key: Zeroizing<[u8; 32]>,
    pub expiry_timestamp: Option<u64>,
    pub methods: Vec<String>,
}

impl std::fmt::Debug for PairingUri {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairingUri")
            .field("topic", &self.topic)
            .field("version", &self.version)
            .field("relay_protocol", &self.relay_protocol)
            .field("expiry_timestamp", &self.expiry_timestamp)
            .field("methods", &self.methods)
            .finish_non_exhaustive()
    }
}

impl PairingUri {
    pub fn parse(uri: &str, now_secs: u64) -> Result<Self, Error> {
        let trimmed = uri.trim();
        if trimmed.len() > MAX_URI_BYTES {
            return Err(Error::InvalidUri("URI is too long".into()));
        }
        if trimmed.chars().any(char::is_control) {
            return Err(Error::InvalidUri("URI contains control characters".into()));
        }
        let rest = trimmed
            .strip_prefix("wc:")
            .ok_or_else(|| Error::InvalidUri("missing wc: scheme".into()))?;
        let (topic_version, query) = rest
            .split_once('?')
            .ok_or_else(|| Error::InvalidUri("missing query parameters".into()))?;
        let (topic, version_str) = topic_version
            .split_once('@')
            .ok_or_else(|| Error::InvalidUri("missing @version".into()))?;
        if topic.len() != 64 || !topic.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::InvalidUri("topic must be 32 bytes of hex".into()));
        }
        let version = version_str
            .parse::<u8>()
            .map_err(|_| Error::InvalidUri("invalid version".into()))?;
        if version != 2 {
            return Err(Error::InvalidUri(
                "only WalletConnect v2 is supported".into(),
            ));
        }

        let mut relay_protocol: Option<String> = None;
        let mut sym_key_hex: Option<Zeroizing<String>> = None;
        let mut expiry_timestamp: Option<u64> = None;
        let mut methods: Vec<String> = Vec::new();

        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            match key.as_ref() {
                "relay-protocol" => relay_protocol = Some(value.into_owned()),
                "symKey" => sym_key_hex = Some(Zeroizing::new(value.into_owned())),
                "expiryTimestamp" => {
                    let parsed = value
                        .parse::<u64>()
                        .map_err(|_| Error::InvalidUri("invalid expiryTimestamp".into()))?;
                    expiry_timestamp = Some(parsed);
                }
                "methods" => {
                    methods = value
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect();
                }
                _ => {}
            }
        }

        let relay_protocol =
            relay_protocol.ok_or_else(|| Error::InvalidUri("missing relay-protocol".into()))?;
        if relay_protocol != "irn" {
            return Err(Error::InvalidUri("only irn relay is supported".into()));
        }

        let sym_key_hex = sym_key_hex.ok_or_else(|| Error::InvalidUri("missing symKey".into()))?;
        let sym_key = Zeroizing::new(
            decode_hex_32(&sym_key_hex)
                .map_err(|_| Error::InvalidUri("symKey must be 64 hex characters".into()))?,
        );

        if expiry_timestamp.is_some_and(|exp| exp <= now_secs) {
            return Err(Error::Expired);
        }

        Ok(Self {
            topic: topic.to_ascii_lowercase(),
            version,
            relay_protocol,
            sym_key,
            expiry_timestamp,
            methods,
        })
    }

    pub fn to_uri_string(&self) -> Zeroizing<String> {
        let mut out = format!(
            "wc:{}@{}?relay-protocol={}&symKey={}",
            self.topic,
            self.version,
            self.relay_protocol,
            hex::encode(&self.sym_key[..])
        );
        if let Some(exp) = self.expiry_timestamp {
            out.push_str(&format!("&expiryTimestamp={exp}"));
        }
        Zeroizing::new(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex_symkey_wc_v2_uri() {
        let topic = "ab".repeat(32);
        let sym = "cd".repeat(32);
        let uri =
            format!("wc:{topic}@2?relay-protocol=irn&symKey={sym}&expiryTimestamp=2000000000");
        let parsed = PairingUri::parse(&uri, 1_700_000_000).unwrap();
        assert_eq!(parsed.topic, topic);
        assert_eq!(parsed.version, 2);
        assert_eq!(parsed.relay_protocol, "irn");
        assert_eq!(*parsed.sym_key, [0xcd; 32]);
        assert_eq!(parsed.expiry_timestamp, Some(2_000_000_000));
    }

    #[test]
    fn rejects_expired_or_invalid_uri() {
        let topic = "ab".repeat(32);
        let sym = "cd".repeat(32);
        let expired = format!("wc:{topic}@2?relay-protocol=irn&symKey={sym}&expiryTimestamp=100");
        assert_eq!(PairingUri::parse(&expired, 200), Err(Error::Expired));
        assert!(matches!(
            PairingUri::parse("https://example.com", 200),
            Err(Error::InvalidUri(_))
        ));
        assert!(matches!(
            PairingUri::parse(
                &format!("wc:{topic}@1?relay-protocol=irn&symKey={sym}"),
                200
            ),
            Err(Error::InvalidUri(_))
        ));
        assert!(matches!(
            PairingUri::parse(
                &format!("wc:{topic}@2?relay-protocol=waku&symKey={sym}"),
                200
            ),
            Err(Error::InvalidUri(_))
        ));
    }
}
