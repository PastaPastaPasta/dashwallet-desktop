//! The payment protocol messages (BIP70 `paymentrequest.proto`, which Dash
//! uses unchanged with the network names "main" and "test"), written as
//! prost messages, and the raw rewrite that yields the signed bytes.

use prost::Message;
use prost::bytes::Buf;
use prost::encoding::decode_varint;

use crate::Bip70Error;

#[derive(Clone, PartialEq, Message)]
pub struct Output {
    #[prost(uint64, optional, tag = "1")]
    pub amount: Option<u64>,
    #[prost(bytes = "vec", required, tag = "2")]
    pub script: Vec<u8>,
}

#[derive(Clone, PartialEq, Message)]
pub struct PaymentDetails {
    #[prost(string, optional, tag = "1")]
    pub network: Option<String>,
    #[prost(message, repeated, tag = "2")]
    pub outputs: Vec<Output>,
    #[prost(uint64, required, tag = "3")]
    pub time: u64,
    #[prost(uint64, optional, tag = "4")]
    pub expires: Option<u64>,
    #[prost(string, optional, tag = "5")]
    pub memo: Option<String>,
    #[prost(string, optional, tag = "6")]
    pub payment_url: Option<String>,
    #[prost(bytes = "vec", optional, tag = "7")]
    pub merchant_data: Option<Vec<u8>>,
}

#[derive(Clone, PartialEq, Message)]
pub struct PaymentRequest {
    #[prost(uint32, optional, tag = "1")]
    pub payment_details_version: Option<u32>,
    #[prost(string, optional, tag = "2")]
    pub pki_type: Option<String>,
    #[prost(bytes = "vec", optional, tag = "3")]
    pub pki_data: Option<Vec<u8>>,
    #[prost(bytes = "vec", required, tag = "4")]
    pub serialized_payment_details: Vec<u8>,
    #[prost(bytes = "vec", optional, tag = "5")]
    pub signature: Option<Vec<u8>>,
}

#[derive(Clone, PartialEq, Message)]
pub struct X509Certificates {
    #[prost(bytes = "vec", repeated, tag = "1")]
    pub certificate: Vec<Vec<u8>>,
}

#[derive(Clone, PartialEq, Message)]
pub struct Payment {
    #[prost(bytes = "vec", optional, tag = "1")]
    pub merchant_data: Option<Vec<u8>>,
    #[prost(bytes = "vec", repeated, tag = "2")]
    pub transactions: Vec<Vec<u8>>,
    #[prost(message, repeated, tag = "3")]
    pub refund_to: Vec<Output>,
    #[prost(string, optional, tag = "4")]
    pub memo: Option<String>,
}

#[derive(Clone, PartialEq, Message)]
pub struct PaymentAck {
    #[prost(message, required, tag = "1")]
    pub payment: Payment,
    #[prost(string, optional, tag = "2")]
    pub memo: Option<String>,
}

/// Decodes `raw` as `M` once it is within `limit` bytes.
pub(crate) fn decode<M: Message + Default>(raw: &[u8], limit: usize) -> Result<M, Bip70Error> {
    if raw.len() > limit {
        return Err(Bip70Error::TooLarge);
    }
    M::decode(raw).map_err(|_| Bip70Error::Malformed)
}

const SIGNATURE_FIELD: u64 = 5;
const LENGTH_DELIMITED: u64 = 2;

/// The bytes a merchant signs: the request as received with every
/// `signature` field replaced by an empty one (BIP70: "serialized with the
/// signature field set to an empty value"). Rewriting the received bytes,
/// rather than re-encoding the decoded message, keeps the merchant's field
/// order and any field this decoder does not know.
pub(crate) fn signed_bytes(raw: &[u8]) -> Result<Vec<u8>, Bip70Error> {
    let mut out = Vec::with_capacity(raw.len());
    let mut buf = raw;
    while buf.has_remaining() {
        let start = buf;
        let key = decode_varint(&mut buf).map_err(|_| Bip70Error::Malformed)?;
        let (field, wire) = (key >> 3, key & 7);
        let skip = match wire {
            0 => {
                decode_varint(&mut buf).map_err(|_| Bip70Error::Malformed)?;
                0
            }
            1 => 8,
            LENGTH_DELIMITED => {
                usize::try_from(decode_varint(&mut buf).map_err(|_| Bip70Error::Malformed)?)
                    .map_err(|_| Bip70Error::Malformed)?
            }
            5 => 4,
            _ => return Err(Bip70Error::Malformed),
        };
        if skip > buf.remaining() {
            return Err(Bip70Error::Malformed);
        }
        buf.advance(skip);
        if field == SIGNATURE_FIELD {
            if wire != LENGTH_DELIMITED {
                return Err(Bip70Error::Malformed);
            }
            out.extend_from_slice(&[((SIGNATURE_FIELD << 3) | LENGTH_DELIMITED) as u8, 0]);
        } else {
            out.extend_from_slice(&start[..start.len() - buf.len()]);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_signed_bytes_empty_the_signature_and_keep_everything_else() {
        let request = PaymentRequest {
            payment_details_version: Some(1),
            pki_type: Some("x509+sha256".into()),
            pki_data: Some(vec![1, 2, 3]),
            serialized_payment_details: vec![9; 300],
            signature: Some(vec![7; 70]),
        };
        let raw = request.encode_to_vec();
        let expected = PaymentRequest {
            signature: Some(Vec::new()),
            ..request
        }
        .encode_to_vec();
        assert_eq!(signed_bytes(&raw).unwrap(), expected);

        // A field this decoder does not know stays where it was.
        let mut unknown = raw.clone();
        unknown.extend_from_slice(&[0x38, 0x01]);
        let mut want = expected.clone();
        want.extend_from_slice(&[0x38, 0x01]);
        assert_eq!(signed_bytes(&unknown).unwrap(), want);

        assert_eq!(
            signed_bytes(&raw[..raw.len() - 1]),
            Err(Bip70Error::Malformed)
        );
    }

    #[test]
    fn decoding_refuses_more_than_the_limit() {
        let raw = PaymentAck::default().encode_to_vec();
        assert!(decode::<PaymentAck>(&raw, raw.len()).is_ok());
        assert_eq!(
            decode::<PaymentAck>(&vec![0; 11], 10),
            Err(Bip70Error::TooLarge)
        );
        assert_eq!(
            decode::<PaymentAck>(&[0xff], 10),
            Err(Bip70Error::Malformed)
        );
    }
}
