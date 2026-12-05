//! The `args` of a `dashpay session` request, checked against the DashPay
//! command grammar before clap sees them (review DW-E0-09 r2 finding 1).
//!
//! clap copies its arguments into ordinary allocations, freed unwiped. So
//! each token is checked first, in place in its zeroizing buffer: it must
//! be a subcommand of the command reached so far, an option of that command
//! (`--name`, `--name value` or `--name=value`), or a value of the type the
//! option or the next positional takes ([`Ty`]). Anything else (an unknown
//! option, a surplus value, a value of the wrong form) refuses the request
//! with the token's position, never its text. The command tree and the
//! option names come from clap's own definition; this module adds only each
//! value's type.
//!
//! Every value is public by contract (m4 §1): clap copies it unwiped, and
//! no form check can tell a key from an id of the same shape, so a
//! credential travels only in `input`. Free text ([`Ty::Text`]: names,
//! notes, a search), a URL or a path that looks like a bearer input is
//! refused anyway, as a diagnostic.

use std::sync::OnceLock;

use clap::{Arg, ArgAction, Command, CommandFactory};
use zeroize::Zeroizing;

use super::RequestArgs;

/// A value's type.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Ty {
    /// A wallet id: 64 lower-case hex characters.
    WalletId,
    /// An identity or contact id: Base58 of 32 bytes.
    Identity,
    /// An id the engine issued (a draft, an invitation link, a faucet key,
    /// an activity cursor): 1–64 of `[0-9a-z_-]`.
    EngineId,
    /// What `dispatch-status` takes: a txid or state-transition hash (64
    /// lower-case hex) or a funding step id (`registration/<id>/funding`,
    /// `topup/<id>/funding`).
    Artifact,
    /// A txid: 64 lower-case hex.
    Txid,
    /// What `registration.in_progress` names: a draft id, or a funding
    /// step id (`registration/<id>/funding`).
    Blocker,
    /// A Dash address: 26–35 Base58 characters.
    Address,
    /// A shielded address: bech32m of `dash` or `tdash`, lower case.
    ShieldedAddress,
    /// A decimal integer that fits a `u64`, without a leading zero.
    U64,
    /// The same, for a `u32`.
    U32,
    /// One of these names.
    Enum(&'static [&'static str]),
    /// A DPNS label: 3–63 of `[A-Za-z0-9-]`, not starting or ending with
    /// `-`.
    Label,
    /// What `name search` takes: 1–63 of `[A-Za-z0-9-]`.
    LabelText,
    /// A DPNS name: a label, with `.dash` or without.
    Username,
    /// What `identity find` takes: an identity id or a DPNS name.
    IdentityOrName,
    /// An `http(s)://` URL: up to 2048 printable ASCII characters, not
    /// bearer-shaped.
    Url,
    /// A file path: 1–4096 of `[A-Za-z0-9._/ +@,~-]`, not bearer-shaped.
    Path,
    /// Free text up to this many bytes, without control characters but LF
    /// and tab, not bearer-shaped.
    Text(usize),
}

const SECTIONS: &[&str] = &["requests", "contacts", "pending", "hidden"];
const SORTS: &[&str] = &["display_name", "username", "date_added", "last_activity"];
const FILTERS: &[&str] = &["all", "sent", "received"];
const SIZES: &[&str] = &["small", "large"];

/// The type of `arg`'s values in the command `cmd` (the leaf subcommand's
/// name); `None` for an argument with no type, which refuses it.
fn value_type(cmd: &str, arg: &str) -> Option<Ty> {
    Some(match (cmd, arg) {
        (_, "wallet") => Ty::WalletId,
        (_, "identity" | "existing_identity" | "contact") => Ty::Identity,
        ("activity", "cursor") => Ty::EngineId,
        (_, "draft" | "invitation_id" | "link_id" | "faucet_key") => Ty::EngineId,
        (_, "artifact") => Ty::Artifact,
        (_, "txid") => Ty::Txid,
        (_, "past_unknown_funding") => Ty::Blocker,
        ("send", "to") => Ty::ShieldedAddress,
        (_, "to") => Ty::Address,
        (_, "cursor" | "up_to" | "max_duffs" | "max_credits" | "duffs" | "credits" | "amount") => {
            Ty::U64
        }
        (_, "limit" | "offset" | "vout") => Ty::U32,
        ("finish-transfer", "kind") => Ty::Enum(&["shielded", "platform-address"]),
        (_, "sections") => Ty::Enum(SECTIONS),
        (_, "sort") => Ty::Enum(SORTS),
        (_, "filter") => Ty::Enum(FILTERS),
        (_, "size") => Ty::Enum(SIZES),
        // The checklist reports the rules a bad label breaks.
        ("check", "label") => Ty::Text(256),
        (_, "prefix") => Ty::LabelText,
        (_, "label" | "temporary_label") => Ty::Label,
        (_, "username") => Ty::Username,
        ("find", "query") => Ty::IdentityOrName,
        (_, "avatar_url") => Ty::Url,
        ("prepare-avatar", "url") => Ty::Url,
        ("prepare-avatar", "file") => Ty::Path,
        ("prepare-avatar", "gravatar") => Ty::Text(254),
        ("pictures", "set") => Ty::Enum(&["on", "off"]),
        (_, "input_file" | "faucet_proof_file" | "avatar_file") => Ty::Path,
        // DP5-02 T2's test-only `invite create`.
        ("create", "phrase_file" | "out") => Ty::Path,
        (_, "display_name" | "alias" | "text") => Ty::Text(256),
        // Orchard's memo field.
        ("send", "memo") => Ty::Text(36),
        (_, "public_message" | "note") => Ty::Text(1024),
        // `profile show`'s JSON: texts, an avatar URL (2048) and its hashes.
        ("set", "baseline") => Ty::Text(4096),
        _ => return None,
    })
}

impl Ty {
    /// What a value of this type is, for a refusal.
    fn describe(self) -> &'static str {
        match self {
            Ty::WalletId => "a wallet id (64 lower-case hex characters)",
            Ty::Identity => "an identity id (Base58 of 32 bytes)",
            Ty::EngineId => "an id the engine issued (1-64 of [0-9a-z_-])",
            Ty::Artifact => "a txid, a state-transition hash or a funding step id",
            Ty::Txid => "a txid (64 lower-case hex characters)",
            Ty::Blocker => "a draft id or a registration's funding step id",
            Ty::Address => "a Dash address",
            Ty::ShieldedAddress => "a shielded address (bech32m)",
            Ty::U64 | Ty::U32 => "a decimal number",
            Ty::Enum(_) => "one of the listed names",
            Ty::Label => "a DPNS label (3-63 of [A-Za-z0-9-], no edge hyphen)",
            Ty::LabelText => "label text (1-63 of [A-Za-z0-9-])",
            Ty::Username => "a DPNS name",
            Ty::IdentityOrName => "an identity id or a DPNS name",
            Ty::Url => "an http(s) URL that is not a bearer input",
            Ty::Path => "a file path (of [A-Za-z0-9._/ +@,~-]) that is not a bearer input",
            Ty::Text(_) => "text within its length, without control characters or a bearer input",
        }
    }

    /// Whether `v` is a value of this type. Reads `v` in place, with no
    /// copy.
    fn accepts(self, v: &str) -> bool {
        let b = v.as_bytes();
        match self {
            Ty::WalletId => is_hex64(b),
            Ty::Identity => b.len() <= 44 && base58_len(b) == Some(32),
            Ty::EngineId => is_engine_id(b),
            Ty::Txid => is_hex64(b),
            Ty::Artifact => {
                is_hex64(b)
                    || ["registration/", "topup/"].iter().any(|p| {
                        v.strip_prefix(p)
                            .and_then(|r| r.strip_suffix("/funding"))
                            .is_some_and(|id| is_engine_id(id.as_bytes()))
                    })
            }
            Ty::Blocker => {
                is_engine_id(b)
                    || (v.strip_prefix("registration/"))
                        .and_then(|r| r.strip_suffix("/funding"))
                        .is_some_and(|id| is_engine_id(id.as_bytes()))
            }
            Ty::Address => (26..=35).contains(&b.len()) && b.iter().all(|c| BASE58.contains(c)),
            Ty::ShieldedAddress => {
                let data = (v.strip_prefix("dash1")).or_else(|| v.strip_prefix("tdash1"));
                data.is_some_and(|d| {
                    (6..=120).contains(&d.len()) && d.bytes().all(|c| BECH32.contains(&c))
                })
            }
            Ty::U64 => is_decimal(b) && v.parse::<u64>().is_ok(),
            Ty::U32 => is_decimal(b) && v.parse::<u32>().is_ok(),
            Ty::Enum(names) => names.contains(&v),
            Ty::Label => is_label(b),
            Ty::LabelText => (1..=63).contains(&b.len()) && b.iter().all(is_label_char),
            Ty::Username => match b.len().checked_sub(5) {
                Some(n) if b[n..].eq_ignore_ascii_case(b".dash") => is_label(&b[..n]),
                _ => is_label(b),
            },
            Ty::IdentityOrName => Ty::Identity.accepts(v) || Ty::Username.accepts(v),
            Ty::Url => {
                let lower = |p: &[u8]| b.len() >= p.len() && b[..p.len()].eq_ignore_ascii_case(p);
                b.len() <= 2048
                    && (lower(b"https://") || lower(b"http://"))
                    && b.iter().all(|c| (0x21..0x7f).contains(c))
                    && !bearer_shaped(b)
            }
            Ty::Path => {
                (1..=4096).contains(&b.len())
                    && b.iter()
                        .all(|c| c.is_ascii_alphanumeric() || b"._/ +@,~-".contains(c))
                    && !bearer_shaped(b)
            }
            Ty::Text(cap) => {
                b.len() <= cap
                    && !v.chars().any(|c| c.is_control() && c != '\n' && c != '\t')
                    && !bearer_shaped(b)
            }
        }
    }
}

const BECH32: &[u8] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";

const BASE58: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// The length of what `s` decodes to as Base58, or `None` if it is not
/// Base58 or decodes to more than 33 bytes. The number is built in a
/// zeroizing buffer on the stack.
fn base58_len(s: &[u8]) -> Option<usize> {
    let mut n = Zeroizing::new([0u8; 33]);
    for c in s {
        let mut carry = BASE58.iter().position(|a| a == c)? as u32;
        for byte in n.iter_mut().rev() {
            carry += u32::from(*byte) * 58;
            *byte = carry as u8;
            carry >>= 8;
        }
        if carry != 0 {
            return None;
        }
    }
    let ones = s.iter().take_while(|&&c| c == b'1').count();
    let zeros = n.iter().take_while(|&&b| b == 0).count();
    Some(ones + n.len() - zeros)
}

fn is_hex64(b: &[u8]) -> bool {
    b.len() == 64 && b.iter().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_engine_id(b: &[u8]) -> bool {
    (1..=64).contains(&b.len())
        && b.iter()
            .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'z' | b'_' | b'-'))
}

fn is_decimal(b: &[u8]) -> bool {
    !b.is_empty() && b.iter().all(u8::is_ascii_digit) && (b == b"0" || b[0] != b'0')
}

fn is_label_char(c: &u8) -> bool {
    c.is_ascii_alphanumeric() || *c == b'-'
}

fn is_label(b: &[u8]) -> bool {
    (3..=63).contains(&b.len())
        && b.iter().all(is_label_char)
        && b[0] != b'-'
        && b[b.len() - 1] != b'-'
}

/// Whether a value looks like a bearer input: the patterns DASHPAY §3.8's
/// log redaction uses (`dashpay://invite`, `dapk=`), a `dash:?` payload and
/// the mobile invitation link's host and key fields. A diagnostic only: the grammar, not
/// this list, keeps credentials away from clap.
fn bearer_shaped(b: &[u8]) -> bool {
    const PATTERNS: [&[u8]; 7] = [
        b"dashpay://invite",
        b"dash:?",
        b"dapk=",
        b"?pk=",
        b"&pk=",
        b"assetlocktx=",
        b"invitations.dashpay",
    ];
    PATTERNS
        .iter()
        .any(|p| b.windows(p.len()).any(|w| w.eq_ignore_ascii_case(p)))
}

/// The options and values a token may be: options that set a value, and
/// flags.
fn is_option(arg: &Arg) -> bool {
    !arg.is_positional()
        && matches!(
            arg.get_action(),
            ArgAction::Set | ArgAction::Append | ArgAction::SetTrue
        )
}

fn takes_value(arg: &Arg) -> bool {
    matches!(arg.get_action(), ArgAction::Set | ArgAction::Append)
}

/// Checks a request's arguments; the refusal names a position and the
/// command's own names, never a token.
pub(super) fn check(args: &[Zeroizing<String>]) -> Result<(), String> {
    static ROOT: OnceLock<Command> = OnceLock::new();
    let mut cmd = ROOT.get_or_init(|| {
        let mut root = RequestArgs::command();
        root.build();
        root
    });
    let mut path = Vec::new();
    let mut positionals = 0;
    let mut tokens = args.iter().map(|a| a.as_str()).enumerate();
    while let Some((i, tok)) = tokens.next() {
        let at = i + 1;
        let here = || format!("`{}`", path.join(" "));
        if let Some(option) = tok.strip_prefix("--") {
            let (name, inline) = match option.split_once('=') {
                Some((name, value)) => (name, Some(value)),
                None => (option, None),
            };
            let arg = cmd
                .get_arguments()
                .find(|a| is_option(a) && a.get_long() == Some(name))
                .ok_or_else(|| format!("argument {at} is not an option of {}", here()))?;
            let long = arg.get_long().unwrap_or_default();
            if !takes_value(arg) {
                if inline.is_some() {
                    return Err(format!("argument {at}: --{long} takes no value"));
                }
                continue;
            }
            let value = match inline {
                Some(v) => v,
                None => match tokens.next() {
                    Some((_, v)) if !v.starts_with('-') => v,
                    Some(_) => {
                        return Err(format!(
                            "argument {at}: --{long} needs a value (one that starts with `-` \
                             goes after `=`)"
                        ));
                    }
                    None => return Err(format!("argument {at}: --{long} needs a value")),
                },
            };
            check_value(cmd, arg, value)
                .map_err(|what| format!("argument {at}: --{long} takes {what}"))?;
        } else if tok.starts_with('-') {
            return Err(format!("argument {at} is not an option of {}", here()));
        } else if cmd.has_subcommands() {
            let sub = cmd
                .get_subcommands()
                .filter(|s| s.get_name() != "help")
                .find(|s| s.get_name() == tok || s.get_all_aliases().any(|a| a == tok))
                .ok_or_else(|| {
                    if path.is_empty() {
                        format!("argument {at} is not a DashPay command")
                    } else {
                        format!("argument {at} is not a command of {}", here())
                    }
                })?;
            path.push(sub.get_name());
            cmd = sub;
            positionals = 0;
        } else {
            let arg = cmd
                .get_positionals()
                .nth(positionals)
                .ok_or_else(|| format!("argument {at} is surplus: {} takes no more", here()))?;
            positionals += 1;
            check_value(cmd, arg, tok).map_err(|what| {
                format!(
                    "argument {at}: <{}> takes {what}",
                    arg.get_id().as_str().to_uppercase()
                )
            })?;
        }
    }
    Ok(())
}

fn check_value(cmd: &Command, arg: &Arg, value: &str) -> Result<(), &'static str> {
    let ty = value_type(cmd.get_name(), arg.get_id().as_str()).ok_or("no value dwcli can check")?;
    if ty.accepts(value) {
        Ok(())
    } else {
        Err(ty.describe())
    }
}
