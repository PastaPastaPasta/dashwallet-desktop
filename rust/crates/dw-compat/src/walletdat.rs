//! Dash Core `wallet.dat` files.
//!
//! - **SQLite descriptor wallets** (Dash Core v21+, the v24 default): a table
//!   `main(key BLOB PRIMARY KEY, value BLOB)` holding Core-serialized records
//!   (`src/wallet/walletdb.cpp`). This module reads the records an import
//!   needs:
//!   - `walletdescriptor` (id → descriptor string, creation time, range,
//!     next index);
//!   - `walletdescriptorkey` (id, pubkey → DER private key, its hash, and in
//!     Dash the BIP39 mnemonic and mnemonic passphrase);
//!   - `walletdescriptorckey` (id, pubkey → the same, encrypted with the
//!     master key, IV = `Hash(pubkey)`; see [`crate::crypter`]);
//!   - `mkey` (the master key encrypted with the wallet passphrase);
//!   - `name` / `purpose` (address book), `flags`.
//! - **Berkeley DB** legacy wallets (magic `0x00053162` at offset 12): the
//!   same records, plus `key` / `wkey` / `ckey`, `hdchain` / `chdchain` and
//!   `keymeta`. A crypted chain's seed and mnemonic are AES-256-CBC under
//!   the master key with IV = the first 16 bytes of the chain id.
//!
//! The SQLite file is opened read-only and immutable, so importing never
//! writes next to the user's file (no `-wal`/`-shm`/journal).

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use dashcore::ecdsa::{EcdsaPublicKey, EcdsaSecretKey};
use key_wallet::bip32::{ChildNumber, ExtendedPrivKey, ExtendedPubKey};
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, Zeroizing};

use crate::crypter::{self, MasterKeyRecord};
use crate::descriptor::PkhDescriptor;

/// `SQLite format 3\0`.
pub const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
/// Berkeley DB btree magic, at byte offset 12 of the first page.
pub const BDB_BTREE_MAGIC: u32 = 0x0005_3162;
/// `WALLET_FLAG_DESCRIPTORS`.
pub const FLAG_DESCRIPTORS: u64 = 1 << 34;
/// Largest record Core writes is a transaction; nothing in a wallet record
/// we read comes close.
const MAX_FIELD: u64 = 32 * 1024 * 1024;

/// Which wallet.dat container a file is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Container {
    Sqlite,
    BerkeleyDb,
}

/// Recognises a wallet.dat container from its first bytes.
pub fn sniff_container(head: &[u8]) -> Option<Container> {
    if head.starts_with(SQLITE_MAGIC) {
        return Some(Container::Sqlite);
    }
    let magic_at = |off: usize| {
        head.get(off..off + 4)
            .map(|b| [b[0], b[1], b[2], b[3]])
            .is_some_and(|b| {
                u32::from_le_bytes(b) == BDB_BTREE_MAGIC || u32::from_be_bytes(b) == BDB_BTREE_MAGIC
            })
    };
    magic_at(12).then_some(Container::BerkeleyDb)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WalletDatError {
    /// The file cannot be opened or read.
    Unreadable(String),
    /// A legacy (non-descriptor) SQLite wallet, or no `main` table.
    Unsupported(String),
    /// A record does not parse or keys do not match.
    Corrupt(String),
    /// Encrypted wallet and no passphrase given.
    PassphraseRequired,
    /// The passphrase does not decrypt the master key.
    WrongPassphrase,
    /// Legacy wallet with no HD chain to restore from.
    NoHdChain,
    /// A file has more standalone plaintext keys than the importer can check.
    TooManyPlainKeys,
    /// Legacy HD seed whose length the importer cannot store.
    SeedLength(usize),
    /// A legacy wallet with more than [`MAX_LEGACY_CHAIN_KEYS`] keys on one
    /// chain: read, and refused on purpose.
    RangeTooLarge,
    /// A legacy wallet with keys on an HD account other than 0.
    ExtraHdAccount(u32),
}

impl std::fmt::Display for WalletDatError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unreadable(d) => write!(f, "unreadable: {d}"),
            Self::Unsupported(d) => write!(f, "unsupported: {d}"),
            Self::Corrupt(d) => write!(f, "corrupt: {d}"),
            Self::PassphraseRequired => f.write_str("passphrase required"),
            Self::WrongPassphrase => f.write_str("wrong passphrase"),
            Self::NoHdChain => f.write_str("no HD chain"),
            Self::TooManyPlainKeys => write!(
                f,
                "more than {MAX_PLAIN_KEYS} standalone keys cannot be checked"
            ),
            Self::SeedLength(n) => write!(f, "HD seed is {n} bytes"),
            Self::RangeTooLarge => write!(
                f,
                "more than {MAX_LEGACY_CHAIN_KEYS} keys on one chain cannot be restored"
            ),
            Self::ExtraHdAccount(a) => {
                write!(f, "HD account {a} cannot be restored; only account 0 is")
            }
        }
    }
}

impl std::error::Error for WalletDatError {}

pub(crate) fn corrupt(what: impl Into<String>) -> WalletDatError {
    WalletDatError::Corrupt(what.into())
}

/// Reader over Core's serialization (`src/serialize.h`).
pub(crate) struct Reader<'a> {
    buf: &'a [u8],
}

impl<'a> Reader<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Self { buf }
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        if self.buf.len() < n {
            return None;
        }
        let (head, rest) = self.buf.split_at(n);
        self.buf = rest;
        Some(head)
    }

    pub fn compact_size(&mut self) -> Option<u64> {
        let first = *self.take(1)?.first()?;
        let n = match first {
            0..=252 => u64::from(first),
            253 => u64::from(u16::from_le_bytes(self.take(2)?.try_into().ok()?)),
            254 => u64::from(u32::from_le_bytes(self.take(4)?.try_into().ok()?)),
            255 => u64::from_le_bytes(self.take(8)?.try_into().ok()?),
        };
        (n <= MAX_FIELD).then_some(n)
    }

    /// `std::vector<unsigned char>` / `std::string`: CompactSize length + bytes.
    pub fn bytes(&mut self) -> Option<&'a [u8]> {
        let n = self.compact_size()? as usize;
        self.take(n)
    }

    pub fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }

    pub fn i32(&mut self) -> Option<i32> {
        Some(i32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }

    pub fn u64(&mut self) -> Option<u64> {
        Some(u64::from_le_bytes(self.take(8)?.try_into().ok()?))
    }

    pub fn i64(&mut self) -> Option<i64> {
        Some(i64::from_le_bytes(self.take(8)?.try_into().ok()?))
    }

    /// Core's `bool`: only 0 and 1.
    pub fn bool(&mut self) -> Option<bool> {
        match self.take(1)? {
            [0] => Some(false),
            [1] => Some(true),
            _ => None,
        }
    }

    pub fn hash256(&mut self) -> Option<[u8; 32]> {
        self.take(32)?.try_into().ok()
    }
}

/// `ec_seckey_import_der` (Core `src/key.cpp`): the 32-byte secret of a DER
/// `CPrivKey`.
pub(crate) fn der_secret(der: &[u8]) -> Option<Zeroizing<[u8; 32]>> {
    let mut r = Reader::new(der);
    if r.take(1)? != [0x30] {
        return None;
    }
    let lenb = *r.take(1)?.first()?;
    if lenb & 0x80 == 0 {
        return None;
    }
    let lenb = usize::from(lenb & 0x7f);
    if !(1..=2).contains(&lenb) {
        return None;
    }
    let len_bytes = r.take(lenb)?;
    let len = len_bytes
        .iter()
        .fold(0usize, |acc, b| acc << 8 | usize::from(*b));
    let body = r.take(len)?;
    let mut b = Reader::new(body);
    if b.take(3)? != [0x02, 0x01, 0x01] || b.take(1)? != [0x04] {
        return None;
    }
    let oslen = usize::from(*b.take(1)?.first()?);
    if oslen > 32 {
        return None;
    }
    let os = b.take(oslen)?;
    let mut out = Zeroizing::new([0u8; 32]);
    out[32 - oslen..].copy_from_slice(os);
    EcdsaSecretKey::from_bytes(&out).ok()?;
    Some(out)
}

/// One `walletdescriptor` record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DescriptorRecord {
    pub id: [u8; 32],
    /// The public descriptor string as stored (with checksum).
    pub descriptor: String,
    pub creation_time: u64,
    pub range_start: i32,
    pub range_end: i32,
    pub next_index: i32,
}

/// An address-book entry (`name` + `purpose` records).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddressBookEntry {
    pub address: String,
    pub label: String,
    /// `receive` / `send` / other, as stored; `None` without a purpose record.
    pub purpose: Option<String>,
}

/// A key record before decryption.
struct KeyRecord {
    descriptor_id: [u8; 32],
    pubkey: Vec<u8>,
    /// DER private key (plain) or AES ciphertext of the 32-byte secret.
    secret: Zeroizing<Vec<u8>>,
    mnemonic: Zeroizing<Vec<u8>>,
    mnemonic_passphrase: Zeroizing<Vec<u8>>,
    encrypted: bool,
}

/// Dash Core `CHDChain` (`hdchain` / `chdchain`). Seed and mnemonic are
/// ciphertext while `crypted` is set.
struct HdChild {
    account: u32,
    /// 0 external, 1 internal.
    change: u32,
    index: u32,
    pubkey: [u8; 33],
}

struct LegacyChain {
    id: [u8; 32],
    crypted: bool,
    seed: Zeroizing<Vec<u8>>,
    mnemonic: Zeroizing<Vec<u8>>,
    mnemonic_passphrase: Zeroizing<Vec<u8>>,
    /// Account index → (external counter, internal counter).
    accounts: BTreeMap<u32, (u32, u32)>,
}

struct CryptedKey {
    pubkey: Vec<u8>,
    secret: Zeroizing<Vec<u8>>,
}

/// Records gathered while walking key/value pairs.
#[derive(Default)]
struct Gather {
    names: BTreeMap<String, String>,
    purposes: BTreeMap<String, String>,
    hd_pubs: BTreeSet<Vec<u8>>,
    key_pubs: Vec<Vec<u8>>,
    /// A `key` or `wkey` record was read.
    plain_key: bool,
    plain_keys: usize,
    skipped_labels: u32,
}

/// The records of a wallet.dat an import uses, not yet decrypted.
pub struct SqliteWallet {
    pub flags: u64,
    pub descriptors: Vec<DescriptorRecord>,
    pub address_book: Vec<AddressBookEntry>,
    /// Address-book records beyond the import cap. They do not carry funds.
    pub address_book_skipped: u32,
    /// `activeexternalspk` / `activeinternalspk` descriptor ids.
    pub active_external: Option<[u8; 32]>,
    pub active_internal: Option<[u8; 32]>,
    /// The CoinJoin salt (`cj_salt`, or the older `ps_salt`), uint256 in
    /// internal byte order (Dash Core `src/wallet/walletdb.cpp:224-233`).
    pub coinjoin_salt: Option<[u8; 32]>,
    master_keys: Vec<MasterKeyRecord>,
    keys: Vec<KeyRecord>,
    legacy: Option<LegacyChain>,
    crypted_keys: Vec<CryptedKey>,
    /// Plain or encrypted keys that are not listed as `hdpubkey`. An HD
    /// chain does not make those keys derived from it.
    pub loose_keys: u32,
    /// HD public keys, with the account, change chain and address index
    /// Core stored beside them. The network is which BIP44 coin type
    /// derives them.
    hd_children: Vec<HdChild>,
    /// Persistent coin locks (`lockedutxo`), txid in internal byte order.
    pub locked_outpoints: Vec<([u8; 32], u32)>,
    /// `cscript` and watch-only scripts, which the HD import leaves out.
    pub scripts: u32,
    /// `Some(true)` when the address book has a mainnet address.
    pub address_mainnet: Option<bool>,
    earliest_key_time: Option<i64>,
}

impl std::fmt::Debug for SqliteWallet {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteWallet")
            .field("flags", &self.flags)
            .field("descriptors", &self.descriptors.len())
            .field("encrypted", &self.encrypted())
            .finish_non_exhaustive()
    }
}

/// A BIP39 phrase and its passphrase, as bytes.
pub type PhraseAndPassphrase = (Zeroizing<Vec<u8>>, Zeroizing<Vec<u8>>);

/// The HD root recovered from a wallet.dat.
pub struct HdRoot {
    /// BIP39 phrase and passphrase bytes as Core stored them (Dash
    /// descriptor wallets created with `createwallet`/`upgradetohd`).
    pub mnemonic: Option<PhraseAndPassphrase>,
    /// The 32-byte secret of the master key the active receive descriptor is
    /// rooted at, and its compressed public key.
    pub master_secret: Zeroizing<[u8; 32]>,
    pub master_pubkey: [u8; 33],
    /// The active receive descriptor (public form). For a legacy chain the
    /// key text is only a network hint (`xpub`, `tpub`, or `unknown`).
    pub external: PkhDescriptor,
    /// The legacy HD seed when the chain has no mnemonic (`sethdseed`).
    pub hd_seed: Option<Zeroizing<Vec<u8>>>,
}

impl std::fmt::Debug for HdRoot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HdRoot")
            .field("has_mnemonic", &self.mnemonic.is_some())
            .field("has_hd_seed", &self.hd_seed.is_some())
            .field("external", &self.external)
            .finish_non_exhaustive()
    }
}

impl SqliteWallet {
    /// The wallet the `(key, value)` records of its `main` table describe,
    /// as [`read_sqlite`] and [`read_bdb_bytes`] read them. Each record is
    /// parsed and dropped before the next is read, and the first error,
    /// from the source or from a record, ends the read.
    pub fn from_records<K: AsRef<[u8]>, V: AsRef<[u8]>>(
        records: impl IntoIterator<Item = Result<(K, V), WalletDatError>>,
    ) -> Result<Self, WalletDatError> {
        let mut wallet = empty_wallet();
        let mut gather = Gather::default();
        for record in records {
            let (key, value) = record?;
            parse_record(key.as_ref(), value.as_ref(), &mut wallet, &mut gather)?;
        }
        finish(&mut wallet, gather)?;
        Ok(wallet)
    }

    /// The key derivation rounds a passphrase costs here: every `mkey`
    /// record's together (at most [`crypter::MAX_ROUNDS`]).
    pub fn derivation_rounds(&self) -> u64 {
        self.master_keys.iter().map(|m| u64::from(m.rounds)).sum()
    }

    /// Whether the wallet has a master key record (`encryptwallet` ran).
    pub fn encrypted(&self) -> bool {
        !self.master_keys.is_empty()
            || self.keys.iter().any(|k| k.encrypted)
            || self.legacy.as_ref().is_some_and(|c| c.crypted)
            || !self.crypted_keys.is_empty()
    }

    pub fn is_descriptor_wallet(&self) -> bool {
        self.flags & FLAG_DESCRIPTORS != 0
    }

    /// Whether some key record carries a (possibly encrypted) mnemonic.
    pub fn has_mnemonic(&self) -> bool {
        self.keys.iter().any(|k| !k.mnemonic.is_empty())
    }

    /// The active receive descriptor record.
    pub fn external_descriptor(&self) -> Option<&DescriptorRecord> {
        let id = self.active_external?;
        self.descriptors.iter().find(|d| d.id == id)
    }

    /// Highest `next_index` of the active descriptors: how many addresses of
    /// a chain the wallet handed out.
    pub fn next_index(&self) -> u32 {
        if self.is_descriptor_wallet() {
            return self
                .descriptors
                .iter()
                .filter(|d| {
                    Some(d.id) == self.active_external || Some(d.id) == self.active_internal
                })
                .map(|d| d.next_index.max(0) as u32)
                .max()
                .unwrap_or(0);
        }
        self.legacy
            .as_ref()
            .and_then(|c| c.accounts.values().map(|(ext, int)| (*ext).max(*int)).max())
            .unwrap_or(0)
    }

    /// Legacy HD accounts as `(account, external counter, internal counter)`.
    /// The counters are how many keys Core derived on each chain, keypool
    /// included, kept apart so a restore does not treat them as one
    /// lookahead.
    pub fn hd_accounts(&self) -> Vec<(u32, u32, u32)> {
        self.legacy
            .as_ref()
            .map(|c| {
                c.accounts
                    .iter()
                    .map(|(&account, &(external, internal))| (account, external, internal))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Earliest descriptor creation time (UNIX seconds).
    pub fn birth_time(&self) -> Option<u64> {
        self.descriptors.iter().map(|d| d.creation_time).min()
    }

    /// Decrypts (when encrypted) the key of the active receive descriptor and
    /// its mnemonic. The key must be the master key the descriptor is rooted
    /// at, and its public key must match.
    pub fn hd_root(&self, passphrase: Option<&[u8]>) -> Result<HdRoot, WalletDatError> {
        if !self.is_descriptor_wallet() {
            return self.legacy_hd_root(passphrase);
        }
        let record = self
            .external_descriptor()
            .ok_or_else(|| corrupt("no active receive descriptor"))?;
        let external = PkhDescriptor::parse(&record.descriptor)
            .map_err(|e| WalletDatError::Unsupported(e.to_string()))?;
        let key = self
            .keys
            .iter()
            .find(|k| k.descriptor_id == record.id)
            .ok_or_else(|| {
                WalletDatError::Unsupported("watch-only descriptor wallet (no private key)".into())
            })?;
        let master = if key.encrypted {
            let pw = passphrase.ok_or(WalletDatError::PassphraseRequired)?;
            Some(self.master_key(pw, key)?)
        } else {
            None
        };
        let secret = match &master {
            Some(m) => {
                let plain = crypter::decrypt_secret(m, &key.secret, &key.pubkey)
                    .ok_or(WalletDatError::WrongPassphrase)?;
                crypter::secret32(&plain).ok_or(WalletDatError::WrongPassphrase)?
            }
            None => der_secret(&key.secret).ok_or_else(|| corrupt("private key DER"))?,
        };
        let pubkey = pubkey_of(&secret).ok_or_else(|| corrupt("private key out of range"))?;
        if pubkey[..] != key.pubkey[..] {
            return Err(if master.is_some() {
                WalletDatError::WrongPassphrase
            } else {
                corrupt("private key does not match its public key")
            });
        }
        // The descriptor must be rooted at this key (a master xpub, depth 0).
        let xpub = key_wallet::bip32::ExtendedPubKey::from_str(&external.key)
            .map_err(|e| corrupt(format!("descriptor key: {e}")))?;
        if xpub.depth != 0 || xpub.public_key.to_compressed() != pubkey {
            return Err(WalletDatError::Unsupported(
                "the receive descriptor is not rooted at the wallet's master key".into(),
            ));
        }
        let mnemonic = if key.mnemonic.is_empty() {
            None
        } else if let Some(m) = &master {
            let phrase = crypter::decrypt_secret(m, &key.mnemonic, &key.pubkey)
                .ok_or_else(|| corrupt("encrypted mnemonic"))?;
            let pass = if key.mnemonic_passphrase.is_empty() {
                Zeroizing::new(Vec::new())
            } else {
                crypter::decrypt_secret(m, &key.mnemonic_passphrase, &key.pubkey)
                    .ok_or_else(|| corrupt("encrypted mnemonic passphrase"))?
            };
            Some((phrase, pass))
        } else {
            Some((key.mnemonic.clone(), key.mnemonic_passphrase.clone()))
        };
        Ok(HdRoot {
            mnemonic,
            master_secret: secret,
            master_pubkey: pubkey,
            external,
            hd_seed: None,
        })
    }

    /// Opens a legacy BDB chain: passphrase when the chain or a `ckey` is
    /// encrypted, then the mnemonic or the raw seed.
    fn legacy_hd_root(&self, passphrase: Option<&[u8]>) -> Result<HdRoot, WalletDatError> {
        let master = if self.encrypted() {
            let pw = passphrase.ok_or(WalletDatError::PassphraseRequired)?;
            Some(self.legacy_master(pw)?)
        } else {
            None
        };
        if let Some(m) = &master {
            self.verify_crypted_keys(m)?;
        }
        let Some(chain) = &self.legacy else {
            return Err(WalletDatError::NoHdChain);
        };
        // An encrypted wallet's root decrypts under the same master key that
        // opened the other records. A plaintext chain next to an `mkey` or
        // `ckey` is a modified file, not a wallet Dash Core would load.
        if master.is_some() != chain.crypted {
            return Err(corrupt(if master.is_some() {
                "encrypted wallet has a plaintext HD chain"
            } else {
                "plaintext wallet has an encrypted HD chain"
            }));
        }
        let OpenedChain {
            seed,
            mnemonic,
            pass,
        } = open_chain(chain, master.as_deref())?;
        let has_mnemonic = !mnemonic.is_empty();
        if has_mnemonic {
            let derived = crate::bip39core::core_seed(&mnemonic, &pass);
            if derived.as_slice() != seed.as_slice() {
                return Err(corrupt("mnemonic does not derive the HD seed"));
            }
        } else if seed.len() != 64 {
            return Err(WalletDatError::SeedLength(seed.len()));
        }
        let (master_secret, master_pubkey) = bip32_master(&seed)?;
        let hint = if self.established_network(&seed)? {
            "xpub"
        } else {
            "tpub"
        };
        Ok(HdRoot {
            mnemonic: has_mnemonic.then_some((mnemonic, pass)),
            master_secret,
            master_pubkey,
            external: PkhDescriptor {
                key: Zeroizing::new(hint.to_owned()),
                path: "44h/0h/0h/0".into(),
            },
            hd_seed: (!has_mnemonic).then_some(seed),
        })
    }

    /// The master key that decrypts the crypted chain, or a `ckey` when
    /// there is no chain.
    fn legacy_master(&self, passphrase: &[u8]) -> Result<Zeroizing<[u8; 32]>, WalletDatError> {
        if self.master_keys.is_empty() {
            return Err(corrupt("encrypted wallet without a master key record"));
        }
        self.kdf_budget()?;
        for mk in &self.master_keys {
            let Some(master) = crypter::decrypt_master_key(mk, passphrase) else {
                continue;
            };
            if self.master_opens_legacy(&master) {
                return Ok(master);
            }
        }
        Err(WalletDatError::WrongPassphrase)
    }

    fn master_opens_legacy(&self, master: &[u8; 32]) -> bool {
        if let Some(chain) = &self.legacy
            && chain.crypted
        {
            let Some(seed) = crypter::aes_cbc_decrypt(master, &chain_iv(&chain.id), &chain.seed)
            else {
                return false;
            };
            return sha256d(&seed) == chain.id;
        }
        if let Some(key) = self.crypted_keys.first() {
            return crypter::decrypt_secret(master, &key.secret, &key.pubkey)
                .and_then(|plain| crypter::secret32(&plain))
                .is_some_and(|secret| pubkey_matches(&secret, &key.pubkey));
        }
        true
    }

    fn verify_crypted_keys(&self, master: &[u8; 32]) -> Result<(), WalletDatError> {
        for key in &self.crypted_keys {
            let Some(plain) = crypter::decrypt_secret(master, &key.secret, &key.pubkey) else {
                return Err(if self.legacy.as_ref().is_some_and(|c| c.crypted) {
                    corrupt("encrypted key")
                } else {
                    WalletDatError::WrongPassphrase
                });
            };
            let Some(secret) = crypter::secret32(&plain) else {
                return Err(corrupt("encrypted key"));
            };
            if !pubkey_matches(&secret, &key.pubkey) {
                return Err(corrupt("encrypted key does not match its public key"));
            }
        }
        Ok(())
    }

    /// Decrypts the master key with `passphrase`. Core keeps one `mkey`
    /// record per passphrase change history slot; any that decrypts a key
    /// matching `probe` is the right one.
    fn master_key(
        &self,
        passphrase: &[u8],
        probe: &KeyRecord,
    ) -> Result<Zeroizing<[u8; 32]>, WalletDatError> {
        if self.master_keys.is_empty() {
            return Err(corrupt("encrypted keys without a master key record"));
        }
        self.kdf_budget()?;
        for mk in &self.master_keys {
            let Some(master) = crypter::decrypt_master_key(mk, passphrase) else {
                continue;
            };
            let opens = crypter::decrypt_secret(&master, &probe.secret, &probe.pubkey)
                .and_then(|s| crypter::secret32(&s))
                .and_then(|s| pubkey_of(&s))
                .is_some_and(|pk| pk[..] == probe.pubkey[..]);
            if opens {
                return Ok(master);
            }
        }
        Err(WalletDatError::WrongPassphrase)
    }
}

impl SqliteWallet {
    /// Every `mkey` is tried until one opens the wallet. Each record is
    /// already capped; their rounds together are capped the same way, so a
    /// file of many candidates cannot multiply the work.
    fn kdf_budget(&self) -> Result<(), WalletDatError> {
        let total: u64 = self.master_keys.iter().map(|m| u64::from(m.rounds)).sum();
        if total > u64::from(crypter::MAX_ROUNDS) {
            return Err(corrupt(format!(
                "mkey records ask for {total} key derivation rounds (at most {})",
                crypter::MAX_ROUNDS
            )));
        }
        Ok(())
    }

    /// Mainnet when the stored HD children derive on coin type 5, test
    /// networks when they derive on coin type 1. Address-book labels are
    /// not evidence: a keypool with no `name` records still has to decide.
    fn established_network(&self, seed: &[u8]) -> Result<bool, WalletDatError> {
        if self.hd_children.is_empty() {
            return Err(WalletDatError::Unsupported(
                "the wallet's network cannot be established from its keys".into(),
            ));
        }
        let master = ErasedXprv(
            ExtendedPrivKey::new_master(dashcore::Network::Mainnet, seed)
                .map_err(|_| corrupt("HD seed is not a BIP32 seed"))?,
        );
        let mut accounts: BTreeMap<(u32, u32), ExtendedPubKey> = BTreeMap::new();
        let mut derives = |coin: u32, child: &HdChild| -> Result<bool, WalletDatError> {
            let xpub = match accounts.entry((coin, child.account)) {
                std::collections::btree_map::Entry::Occupied(e) => *e.get(),
                std::collections::btree_map::Entry::Vacant(e) => {
                    let path = [
                        ChildNumber::from_hardened_idx(44),
                        ChildNumber::from_hardened_idx(coin),
                        ChildNumber::from_hardened_idx(child.account),
                    ]
                    .into_iter()
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| corrupt("hdpubkey account"))?;
                    let account = ErasedXprv(
                        master
                            .0
                            .derive_priv(&path)
                            .map_err(|_| corrupt("hdpubkey account"))?,
                    );
                    *e.insert(ExtendedPubKey::from_priv(&account.0))
                }
            };
            let path = [
                ChildNumber::from_normal_idx(child.change),
                ChildNumber::from_normal_idx(child.index),
            ]
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| corrupt("hdpubkey record"))?;
            let derived = xpub
                .derive_pub(&path)
                .map_err(|_| corrupt("hdpubkey record"))?;
            Ok(derived.public_key.to_compressed() == child.pubkey)
        };
        let mut network = None;
        for child in &self.hd_children {
            let this = match (derives(5, child)?, derives(1, child)?) {
                (true, false) => true,
                (false, true) => false,
                _ => return Err(corrupt("HD public key does not match the wallet seed")),
            };
            if network.is_some_and(|prev| prev != this) {
                return Err(corrupt("HD public keys are for more than one network"));
            }
            network = Some(this);
        }
        let network = network == Some(true);
        if self.address_mainnet.is_some_and(|book| book != network) {
            return Err(corrupt("address book and HD keys disagree on the network"));
        }
        Ok(network)
    }
}

/// An extended private key erased on every return path.
struct ErasedXprv(ExtendedPrivKey);

impl Drop for ErasedXprv {
    fn drop(&mut self) {
        self.0.private_key.zeroize();
    }
}

fn chain_iv(id: &[u8; 32]) -> [u8; 16] {
    let mut iv = [0u8; 16];
    iv.copy_from_slice(&id[..16]);
    iv
}

fn sha256d(data: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(Sha256::digest(data));
    let mut out = [0u8; 32];
    out.copy_from_slice(&hash);
    out
}

struct OpenedChain {
    seed: Zeroizing<Vec<u8>>,
    mnemonic: Zeroizing<Vec<u8>>,
    pass: Zeroizing<Vec<u8>>,
}

fn open_chain(
    chain: &LegacyChain,
    master: Option<&[u8; 32]>,
) -> Result<OpenedChain, WalletDatError> {
    let iv = chain_iv(&chain.id);
    let seed = if chain.crypted {
        let master = master.ok_or_else(|| corrupt("encrypted HD chain without a master key"))?;
        crypter::aes_cbc_decrypt(master, &iv, &chain.seed).ok_or(WalletDatError::WrongPassphrase)?
    } else {
        chain.seed.clone()
    };
    if sha256d(&seed) != chain.id {
        return Err(if chain.crypted {
            WalletDatError::WrongPassphrase
        } else {
            corrupt("HD seed does not match its chain id")
        });
    }
    let mnemonic = open_field(chain.crypted, master, &iv, &chain.mnemonic)?;
    let pass = open_field(chain.crypted, master, &iv, &chain.mnemonic_passphrase)?;
    Ok(OpenedChain {
        seed,
        mnemonic,
        pass,
    })
}

fn open_field(
    crypted: bool,
    master: Option<&[u8; 32]>,
    iv: &[u8; 16],
    field: &Zeroizing<Vec<u8>>,
) -> Result<Zeroizing<Vec<u8>>, WalletDatError> {
    if field.is_empty() || !crypted {
        return Ok(field.clone());
    }
    let master = master.ok_or_else(|| corrupt("encrypted HD chain without a master key"))?;
    crypter::aes_cbc_decrypt(master, iv, field).ok_or(WalletDatError::WrongPassphrase)
}

fn bip32_master(seed: &[u8]) -> Result<(Zeroizing<[u8; 32]>, [u8; 33]), WalletDatError> {
    let mut master =
        key_wallet::bip32::ExtendedPrivKey::new_master(dashcore::Network::Mainnet, seed)
            .map_err(|_| corrupt("HD seed is not a BIP32 seed"))?;
    let pubkey = master.private_key.public_key().to_compressed();
    let mut secret = Zeroizing::new([0u8; 32]);
    secret.copy_from_slice(&master.private_key.to_bytes()[..]);
    master.private_key.zeroize();
    Ok((secret, pubkey))
}

fn pubkey_matches(secret: &[u8; 32], pubkey: &[u8]) -> bool {
    let Some(sk) = EcdsaSecretKey::from_bytes(secret).ok().map(Zeroizing::new) else {
        return false;
    };
    let pk = sk.public_key();
    pk.to_compressed().as_slice() == pubkey || pk.to_uncompressed().as_slice() == pubkey
}

fn pubkey_of(secret: &[u8; 32]) -> Option<[u8; 33]> {
    let sk = EcdsaSecretKey::from_bytes(secret).ok()?;
    Some(sk.public_key().to_compressed())
}

/// `file://` URI of `path` for SQLite (review L5): the absolute,
/// canonical path with every byte outside the URI path characters
/// percent-encoded, so `?`, `#`, `%` and a leading `//` (which would become
/// a URI authority) stay part of the path. Opened `mode=ro` and
/// `immutable=1`: nothing in the user's file or directory is written.
fn sqlite_uri(path: &Path) -> Result<String, WalletDatError> {
    // The drive colon stays as is on Windows, so SQLite sees `/C:` and drops the `/`.
    const KEEP: &[u8] = if cfg!(windows) { b"/-._~:" } else { b"/-._~" };
    let abs = std::fs::canonicalize(path).map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    #[cfg(unix)]
    let bytes = {
        use std::os::unix::ffi::OsStrExt;
        abs.as_os_str().as_bytes().to_vec()
    };
    #[cfg(windows)]
    let bytes = windows_uri_path(
        abs.to_str()
            .ok_or_else(|| WalletDatError::Unreadable("path is not valid Unicode".into()))?,
    )
    .into_bytes();
    let mut uri = String::from("file://");
    for b in bytes {
        if b.is_ascii_alphanumeric() || KEEP.contains(&b) {
            uri.push(char::from(b));
        } else {
            uri.push_str(&format!("%{b:02X}"));
        }
    }
    uri.push_str("?mode=ro&immutable=1");
    Ok(uri)
}

/// The URI path (UTF-8, `/` separators) of a canonical Windows path:
/// `\\?\C:\dir\file` becomes `/C:/dir/file`, and the network path
/// `\\?\UNC\server\share\file` becomes `//server/share/file`, which Win32
/// opens after `file://`'s empty authority.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_uri_path(canonical: &str) -> String {
    let path = match canonical.strip_prefix(r"\\?\UNC\") {
        Some(unc) => format!(r"\\{unc}"),
        None => canonical
            .strip_prefix(r"\\?\")
            .unwrap_or(canonical)
            .to_owned(),
    }
    .replace('\\', "/");
    if path.starts_with("//") {
        path
    } else {
        format!("/{path}")
    }
}

/// A wallet whose last writes are still in a `-wal` (or a hot rollback
/// `-journal`) next to it: Dash Core is running or did not shut down
/// cleanly. Read immutable, the file alone would be stale or torn, so the
/// import is refused with the reason (review L5).
fn pending_log(path: &Path) -> Option<PathBuf> {
    ["-wal", "-journal"].into_iter().find_map(|suffix| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        let log = PathBuf::from(name);
        std::fs::metadata(&log)
            .is_ok_and(|m| m.len() > 0)
            .then_some(log)
    })
}

/// Opens `path` read-only and immutable and reads the records an import
/// needs. Fails with `Unsupported` for a SQLite file that is not a wallet,
/// and with `Unreadable` while a non-empty `-wal` or `-journal` file sits
/// next to it (close Dash Core first).
pub fn read_sqlite(path: &Path) -> Result<SqliteWallet, WalletDatError> {
    if let Some(log) = pending_log(path) {
        return Err(WalletDatError::Unreadable(format!(
            "{} holds changes not yet written to the wallet file; close Dash Core (or let it shut \
             down cleanly) and import again",
            log.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default()
        )));
    }
    let uri = sqlite_uri(path)?;
    let conn = rusqlite::Connection::open_with_flags(
        uri,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_URI,
    )
    .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    let mut stmt = conn
        .prepare("SELECT key, value FROM main")
        .map_err(|e| WalletDatError::Unsupported(format!("no wallet table: {e}")))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?))
        })
        .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    SqliteWallet::from_records(rows.map(|row| {
        let (key, value) = row.map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
        Ok((key, Zeroizing::new(value)))
    }))
}

/// Reads a legacy Berkeley DB `wallet.dat` (or a descriptor wallet stored in
/// one) into the same records [`read_sqlite`] produces.
pub fn read_bdb(path: &Path) -> Result<SqliteWallet, WalletDatError> {
    let file = std::fs::File::open(path).map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    let meta = file
        .metadata()
        .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    if !meta.is_file() {
        return Err(WalletDatError::Unreadable(format!(
            "{} is not a file",
            path.display()
        )));
    }
    if meta.len() > crate::bdb::MAX_FILE as u64 {
        return Err(WalletDatError::Unreadable(format!(
            "{} is over {} bytes",
            path.display(),
            crate::bdb::MAX_FILE
        )));
    }
    let bytes = read_into_fixed(file, meta.len() as usize)?;
    read_bdb_bytes(&bytes)
}

/// Reads `source` into one zeroizing buffer sized before the first byte,
/// so no reallocation leaves an unwiped copy of the plaintext behind. A
/// source longer than `expected` (a file that grew after its size was
/// read) is refused rather than grown into.
fn read_into_fixed(
    mut source: impl Read,
    expected: usize,
) -> Result<Zeroizing<Vec<u8>>, WalletDatError> {
    let mut buf = Zeroizing::new(vec![0u8; expected + 1]);
    let mut filled = 0;
    while filled < buf.len() {
        match source.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(WalletDatError::Unreadable(e.to_string())),
        }
    }
    if filled > expected {
        return Err(WalletDatError::Unreadable(
            "the file changed while it was read".into(),
        ));
    }
    buf.truncate(filled);
    Ok(buf)
}

/// [`read_bdb`] over bytes already in memory.
pub fn read_bdb_bytes(bytes: &[u8]) -> Result<SqliteWallet, WalletDatError> {
    SqliteWallet::from_records(crate::bdb::read_pairs(bytes)?.into_iter().map(Ok))
}

fn empty_wallet() -> SqliteWallet {
    SqliteWallet {
        flags: 0,
        descriptors: Vec::new(),
        address_book: Vec::new(),
        address_book_skipped: 0,
        active_external: None,
        active_internal: None,
        coinjoin_salt: None,
        master_keys: Vec::new(),
        keys: Vec::new(),
        legacy: None,
        crypted_keys: Vec::new(),
        loose_keys: 0,
        hd_children: Vec::new(),
        locked_outpoints: Vec::new(),
        scripts: 0,
        address_mainnet: None,
        earliest_key_time: None,
    }
}

fn finish(w: &mut SqliteWallet, gather: Gather) -> Result<(), WalletDatError> {
    let Gather {
        names,
        mut purposes,
        hd_pubs,
        key_pubs,
        plain_key,
        skipped_labels,
        ..
    } = gather;
    for (address, label) in names {
        note_network(w, &address)?;
        let purpose = purposes.remove(&address);
        w.address_book.push(AddressBookEntry {
            address,
            label,
            purpose,
        });
    }
    w.address_book_skipped = skipped_labels;
    let encrypted = !w.master_keys.is_empty()
        || !w.crypted_keys.is_empty()
        || w.legacy.as_ref().is_some_and(|c| c.crypted);
    // Dash Core refuses any plaintext key in an encrypted wallet, one
    // beside a `ckey` of the same public key included.
    if encrypted && plain_key {
        return Err(corrupt("encrypted wallet has a plaintext key"));
    }
    if let Some(chain) = &w.legacy {
        check_chain_range(chain, &w.hd_children)?;
    }
    // A key Core did not list as `hdpubkey` is not shown to be on the HD
    // chain, including when the file has no `hdpubkey` records at all.
    w.loose_keys = key_pubs.iter().filter(|p| !hd_pubs.contains(*p)).count() as u32;
    Ok(())
}

/// The chain's counters are what the import restores, so they must cover
/// every HD key the file stores. Only account 0 is restored, up to
/// [`MAX_LEGACY_CHAIN_KEYS`] keys per chain.
fn check_chain_range(chain: &LegacyChain, children: &[HdChild]) -> Result<(), WalletDatError> {
    for (&account, &(external, internal)) in &chain.accounts {
        if account != 0 {
            return Err(WalletDatError::ExtraHdAccount(account));
        }
        if external > MAX_LEGACY_CHAIN_KEYS || internal > MAX_LEGACY_CHAIN_KEYS {
            return Err(WalletDatError::RangeTooLarge);
        }
    }
    for child in children {
        let Some(&(external, internal)) = chain.accounts.get(&child.account) else {
            return Err(corrupt(
                "hdpubkey for an account the HD chain does not have",
            ));
        };
        let counter = if child.change == 0 {
            external
        } else {
            internal
        };
        if child.index >= counter {
            return Err(corrupt("hdpubkey past its HD chain's counter"));
        }
    }
    Ok(())
}

fn note_network(w: &mut SqliteWallet, address: &str) -> Result<(), WalletDatError> {
    let Some(mainnet) = address_mainnet(address) else {
        return Ok(());
    };
    match w.address_mainnet {
        None => w.address_mainnet = Some(mainnet),
        Some(prev) if prev != mainnet => {
            return Err(corrupt("address book mixes mainnet and testnet addresses"));
        }
        Some(_) => {}
    }
    Ok(())
}

fn address_mainnet(address: &str) -> Option<bool> {
    use dashcore::address::NetworkUnchecked;
    let parsed = dashcore::Address::<NetworkUnchecked>::from_str(address).ok()?;
    let main = parsed.is_valid_for_network(dashcore::Network::Mainnet);
    let test = parsed.is_valid_for_network(dashcore::Network::Testnet);
    match (main, test) {
        (true, false) => Some(true),
        (false, true) => Some(false),
        _ => None,
    }
}

fn utf8(b: &[u8], what: &str) -> Result<String, WalletDatError> {
    String::from_utf8(b.to_vec()).map_err(|_| corrupt(format!("{what} is not UTF-8")))
}

fn parse_record(
    key: &[u8],
    value: &[u8],
    w: &mut SqliteWallet,
    g: &mut Gather,
) -> Result<(), WalletDatError> {
    let mut k = Reader::new(key);
    let Some(kind) = k.bytes() else {
        return Ok(());
    };
    let mut v = Reader::new(value);
    let bad = |what: &str| corrupt(format!("{what} record"));
    match kind {
        b"flags" => w.flags = v.u64().ok_or_else(|| bad("flags"))?,
        b"walletdescriptor" => {
            let id = k.hash256().ok_or_else(|| bad("walletdescriptor"))?;
            let descriptor = utf8(
                v.bytes().ok_or_else(|| bad("walletdescriptor"))?,
                "descriptor",
            )?;
            let creation_time = v.u64().ok_or_else(|| bad("walletdescriptor"))?;
            let next_index = v.i32().ok_or_else(|| bad("walletdescriptor"))?;
            let range_start = v.i32().ok_or_else(|| bad("walletdescriptor"))?;
            let range_end = v.i32().ok_or_else(|| bad("walletdescriptor"))?;
            w.descriptors.push(DescriptorRecord {
                id,
                descriptor,
                creation_time,
                range_start,
                range_end,
                next_index,
            });
        }
        b"activeexternalspk" | b"activeinternalspk" => {
            let id = v.hash256().ok_or_else(|| bad("active spk"))?;
            if kind == b"activeexternalspk" {
                w.active_external = Some(id);
            } else {
                w.active_internal = Some(id);
            }
        }
        b"walletdescriptorkey" | b"walletdescriptorckey" => {
            let encrypted = kind == b"walletdescriptorckey";
            let descriptor_id = k.hash256().ok_or_else(|| bad("descriptor key"))?;
            let pubkey = k.bytes().ok_or_else(|| bad("descriptor key"))?.to_vec();
            let secret = Zeroizing::new(v.bytes().ok_or_else(|| bad("descriptor key"))?.to_vec());
            if !encrypted {
                // Hash(pubkey ‖ privkey), checked by Core on load.
                let _hash = v.hash256().ok_or_else(|| bad("descriptor key"))?;
            }
            // Dash appends the mnemonic and its passphrase; older or imported
            // keys have neither.
            let (mnemonic, mnemonic_passphrase) = if v.is_empty() {
                (Vec::new(), Vec::new())
            } else {
                let m = v.bytes().ok_or_else(|| bad("descriptor key mnemonic"))?;
                let p = v.bytes().ok_or_else(|| bad("descriptor key mnemonic"))?;
                (m.to_vec(), p.to_vec())
            };
            w.keys.push(KeyRecord {
                descriptor_id,
                pubkey,
                secret,
                mnemonic: Zeroizing::new(mnemonic),
                mnemonic_passphrase: Zeroizing::new(mnemonic_passphrase),
                encrypted,
            });
        }
        b"mkey" => {
            let _id = k.u32().ok_or_else(|| bad("mkey"))?;
            let crypted_key = v.bytes().ok_or_else(|| bad("mkey"))?.to_vec();
            let salt = v.bytes().ok_or_else(|| bad("mkey"))?.to_vec();
            let derivation_method = v.u32().ok_or_else(|| bad("mkey"))?;
            let rounds = v.u32().ok_or_else(|| bad("mkey"))?;
            if rounds > crypter::MAX_ROUNDS {
                return Err(corrupt(format!(
                    "mkey record asks for {rounds} key derivation rounds (at most {})",
                    crypter::MAX_ROUNDS
                )));
            }
            let other_params = v.bytes().ok_or_else(|| bad("mkey"))?.to_vec();
            w.master_keys.push(MasterKeyRecord {
                crypted_key,
                salt,
                derivation_method,
                rounds,
                other_params,
            });
        }
        b"cj_salt" => w.coinjoin_salt = Some(v.hash256().ok_or_else(|| bad("cj_salt"))?),
        b"ps_salt" if w.coinjoin_salt.is_none() => {
            w.coinjoin_salt = Some(v.hash256().ok_or_else(|| bad("ps_salt"))?);
        }
        b"name" | b"purpose" => {
            let address = utf8(k.bytes().ok_or_else(|| bad("address book"))?, "address")?;
            let text =
                String::from_utf8_lossy(v.bytes().ok_or_else(|| bad("address book"))?).into_owned();
            let book = if kind == b"name" {
                &mut g.names
            } else {
                &mut g.purposes
            };
            if book.len() >= MAX_ADDRESS_BOOK_ENTRIES {
                if kind == b"name" {
                    g.skipped_labels = g.skipped_labels.saturating_add(1);
                }
                return Ok(());
            }
            book.insert(address, text);
        }
        b"hdchain" | b"chdchain" => {
            if w.legacy.is_some() {
                return Err(corrupt("conflicting HD chain records"));
            }
            let chain = parse_hdchain(&mut v)?;
            if chain.crypted != (kind == b"chdchain") {
                return Err(corrupt("HD chain type mismatch"));
            }
            w.legacy = Some(chain);
        }
        b"lockedutxo" => {
            let txid = k
                .take(32)
                .ok_or_else(|| bad("lockedutxo"))?
                .try_into()
                .map_err(|_| bad("lockedutxo"))?;
            let vout = k.u32().ok_or_else(|| bad("lockedutxo"))?;
            if w.locked_outpoints.len() >= MAX_LOCKED_OUTPOINTS {
                return Err(WalletDatError::Unsupported(
                    "the wallet has more coin locks than can be restored".into(),
                ));
            }
            w.locked_outpoints.push((txid, vout));
        }
        b"key" | b"ckey" => {
            let pubkey = k.bytes().ok_or_else(|| bad("key"))?.to_vec();
            let secret = v.bytes().ok_or_else(|| bad("key"))?;
            if kind == b"ckey" && (secret.len() != CRYPTED_KEY_LEN || !valid_pubkey(&pubkey)) {
                return Err(corrupt("encrypted key record"));
            }
            let secret = Zeroizing::new(secret.to_vec());
            if !v.is_empty() {
                let checksum = v.hash256().ok_or_else(|| bad("key"))?;
                let hashed = if kind == b"ckey" {
                    sha256d(&secret)
                } else {
                    let mut buf = Zeroizing::new(Vec::with_capacity(pubkey.len() + secret.len()));
                    buf.extend_from_slice(&pubkey);
                    buf.extend_from_slice(&secret);
                    sha256d(&buf)
                };
                if hashed != checksum {
                    return Err(corrupt("key checksum"));
                }
            }
            g.key_pubs.push(pubkey.clone());
            if kind == b"ckey" {
                w.crypted_keys.push(CryptedKey { pubkey, secret });
            } else if !plain_key_matches(&pubkey, &secret) {
                return Err(corrupt("private key does not match its public key"));
            } else {
                g.plain_keys = g.plain_keys.saturating_add(1);
                if g.plain_keys > MAX_PLAIN_KEYS {
                    return Err(WalletDatError::TooManyPlainKeys);
                }
                g.plain_key = true;
            }
        }
        b"wkey" => {
            let pubkey = k.bytes().ok_or_else(|| bad("wkey"))?.to_vec();
            let _version = v.i32().ok_or_else(|| bad("wkey"))?;
            let secret = v.bytes().ok_or_else(|| bad("wkey"))?;
            let _created = v.i64().ok_or_else(|| bad("wkey"))?;
            let _expires = v.i64().ok_or_else(|| bad("wkey"))?;
            let _comment = v.bytes().ok_or_else(|| bad("wkey"))?;
            if !plain_key_matches(&pubkey, secret) {
                return Err(corrupt("private key does not match its public key"));
            }
            g.key_pubs.push(pubkey);
            g.plain_keys = g.plain_keys.saturating_add(1);
            if g.plain_keys > MAX_PLAIN_KEYS {
                return Err(WalletDatError::TooManyPlainKeys);
            }
            g.plain_key = true;
        }
        b"keymeta" => {
            let _pubkey = k.bytes().ok_or_else(|| bad("keymeta"))?;
            let version = v.i32().ok_or_else(|| bad("keymeta"))?;
            let created = v.i64().ok_or_else(|| bad("keymeta"))?;
            if version >= 12 {
                let _fingerprint = v.take(4).ok_or_else(|| bad("keymeta"))?;
                let steps = v.compact_size().ok_or_else(|| bad("keymeta"))?;
                if steps > 16 {
                    return Err(corrupt("keymeta path"));
                }
                for _ in 0..steps {
                    v.u32().ok_or_else(|| bad("keymeta"))?;
                }
                v.bool().ok_or_else(|| bad("keymeta"))?;
            }
            if created > 0 {
                w.earliest_key_time = Some(
                    w.earliest_key_time
                        .map_or(created, |prev| prev.min(created)),
                );
            }
        }
        b"hdpubkey" => {
            let pubkey = k.bytes().ok_or_else(|| bad("hdpubkey"))?.to_vec();
            let child = parse_hd_pubkey(&mut v)?;
            if child.pubkey.as_slice() != pubkey.as_slice() {
                return Err(corrupt("hdpubkey does not match its key"));
            }
            // Refused here, before any key is derived, as the import would
            // refuse them later.
            if child.account != 0 {
                return Err(WalletDatError::ExtraHdAccount(child.account));
            }
            if child.index >= MAX_LEGACY_CHAIN_KEYS
                || w.hd_children.len() >= 2 * MAX_LEGACY_CHAIN_KEYS as usize
            {
                return Err(WalletDatError::RangeTooLarge);
            }
            g.hd_pubs.insert(pubkey);
            w.hd_children.push(child);
        }
        b"cscript" => {
            v.bytes().ok_or_else(|| bad("script"))?;
            w.scripts = w.scripts.saturating_add(1);
        }
        // `watchs` value is a single byte, not a string.
        b"watchs" => {
            if v.is_empty() {
                return Err(bad("watchs"));
            }
            w.scripts = w.scripts.saturating_add(1);
        }
        _ => {}
    }
    Ok(())
}

const MAX_CHAIN_FIELD: usize = 4096;

/// A `ckey`'s ciphertext: Dash Core's 32-byte private key (compressed or
/// not) under AES-256-CBC with PKCS#7 padding (`EncryptSecret`).
const CRYPTED_KEY_LEN: usize = 48;

/// A compressed (`02`/`03`) or uncompressed (`04`) serialization of a point
/// on the curve, as Dash Core writes a `CPubKey`.
fn valid_pubkey(pubkey: &[u8]) -> bool {
    matches!(
        (pubkey.len(), pubkey.first()),
        (33, Some(0x02 | 0x03)) | (65, Some(0x04))
    ) && EcdsaPublicKey::from_bytes(pubkey).is_ok()
}
/// Most keys a legacy wallet may have derived on one HD chain, keypool
/// included. The importer keeps the bound high enough for long-running
/// CoinJoin wallets while avoiding an unbounded address-pool allocation.
pub const MAX_LEGACY_CHAIN_KEYS: u32 = 100_000;

/// Most standalone plaintext keys the importer will validate. These keys are
/// not imported, so a larger count cannot be made useful by widening a pool.
pub const MAX_PLAIN_KEYS: usize = 100_000;

/// The most persistent coin locks (`lockedutxo`) a wallet may have.
pub const MAX_LOCKED_OUTPOINTS: usize = 10_000;

/// The most address-book labels (`name`) or purposes (`purpose`) a wallet
/// may have.
pub const MAX_ADDRESS_BOOK_ENTRIES: usize = 50_000;

/// One address carried into a Core descriptor-wallet export.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportAddress {
    pub address: String,
    /// 0 is receive, 1 is change.
    pub chain: u32,
    pub index: u32,
    pub used: bool,
}

/// Builds a plaintext Dash Core descriptor wallet in memory and returns
/// the serialized SQLite bytes.
///
/// Core opens descriptor wallets as a SQLite database whose `main` table
/// stores the same serialized records used by the legacy wallet database.
/// The private descriptor key is deliberately written in plaintext. The
/// caller has already redeemed a reveal grant and Core can encrypt the file
/// immediately with `encryptwallet` after opening it.
pub fn write_descriptor_wallet(
    master: &ExtendedPrivKey,
    mnemonic: &[u8],
    mnemonic_passphrase: &[u8],
    network: dashcore::Network,
    addresses: &[ExportAddress],
    labels: &[(String, String, String)],
) -> Result<(Vec<u8>, u32), WalletDatError> {
    let key = master.private_key.public_key().to_compressed();
    let coin = if network == dashcore::Network::Mainnet {
        5
    } else {
        1
    };
    let xpub = ExtendedPubKey::from_priv(master).to_string();
    let descriptor = |path: &str| {
        let body = format!("pkh({xpub}/{path}/*)");
        let sum =
            crate::descriptor::checksum(&body).ok_or_else(|| corrupt("descriptor checksum"))?;
        Ok::<_, WalletDatError>((body, format!("#{sum}")))
    };
    let descriptors = [
        descriptor(&format!("44h/{coin}h/0h/0"))?,
        descriptor(&format!("44h/{coin}h/0h/1"))?,
        descriptor(&format!("9h/{coin}h/4h/0h/0"))?,
    ];
    let paths: &[&[ChildNumber]] = &[
        &[
            ChildNumber::Hardened { index: 44 },
            ChildNumber::Hardened { index: coin },
            ChildNumber::Hardened { index: 0 },
            ChildNumber::Normal { index: 0 },
        ],
        &[
            ChildNumber::Hardened { index: 44 },
            ChildNumber::Hardened { index: coin },
            ChildNumber::Hardened { index: 0 },
            ChildNumber::Normal { index: 1 },
        ],
        &[
            ChildNumber::Hardened { index: 9 },
            ChildNumber::Hardened { index: coin },
            ChildNumber::Hardened { index: 4 },
            ChildNumber::Hardened { index: 0 },
            ChildNumber::Normal { index: 0 },
        ],
    ];

    let high_water = |chain: u32| -> i32 {
        addresses
            .iter()
            .filter(|a| a.chain == chain)
            .map(|a| a.index.saturating_add(1))
            .max()
            .unwrap_or(0) as i32
    };
    let next = [high_water(0), high_water(1), 0i32];
    let mut records = Vec::<(Vec<u8>, Vec<u8>)>::new();
    let mut flags = Vec::new();
    flags.extend_from_slice(&FLAG_DESCRIPTORS.to_le_bytes());
    records.push((db_key("flags"), flags));
    let mut ids = Vec::new();
    for (i, (body, checksum)) in descriptors.iter().enumerate() {
        let desc_with_checksum = format!("{body}{checksum}");
        let id: [u8; 32] = Sha256::digest(desc_with_checksum.as_bytes()).into();
        ids.push(id);
        let mut value = Vec::new();
        put_bytes(&mut value, desc_with_checksum.as_bytes());
        let range_end = std::cmp::max(next[i] + 1000, 1000);
        value.extend_from_slice(&0u64.to_le_bytes()); // creation_time
        value.extend_from_slice(&next[i].to_le_bytes()); // next_index
        value.extend_from_slice(&0i32.to_le_bytes()); // range_start
        value.extend_from_slice(&range_end.to_le_bytes()); // range_end
        records.push((db_key_with_hash("walletdescriptor", &id), value));
        let mut active = Vec::new();
        active.extend_from_slice(&id);
        if i == 0 {
            records.push((db_key("activeexternalspk"), active));
        } else if i == 1 {
            records.push((db_key("activeinternalspk"), active));
        }
    }
    let der = ec_private_key_der(&master.private_key.to_bytes(), &key)?;
    for id in &ids {
        let mut record_key = db_key_with_hash("walletdescriptorkey", id);
        put_bytes(&mut record_key, &key);
        let mut value = Vec::new();
        put_bytes(&mut value, &der);
        let mut key_checksum_input = Vec::with_capacity(key.len() + der.len());
        key_checksum_input.extend_from_slice(&key);
        key_checksum_input.extend_from_slice(&der);
        let checksum = sha256d(&key_checksum_input);
        value.extend_from_slice(&checksum);
        put_bytes(&mut value, mnemonic);
        put_bytes(&mut value, mnemonic_passphrase);
        records.push((record_key, value));
    }
    for (id, path) in ids.iter().zip(paths.iter()) {
        let derived = master
            .derive_priv(path)
            .map_err(|e| corrupt(format!("descriptor cache derivation: {e}")))?;
        let parent_xpub = ExtendedPubKey::from_priv(&derived);
        let parent_encoded = encode_xpub(&parent_xpub);
        let mut cache_key = db_key_with_hash("walletdescriptorcache", id);
        cache_key.extend_from_slice(&0u32.to_le_bytes());
        let mut cache_val = Vec::new();
        put_bytes(&mut cache_val, &parent_encoded);
        records.push((cache_key, cache_val));

        let last_hardened_idx = path
            .iter()
            .rposition(|c| matches!(c, ChildNumber::Hardened { .. }))
            .unwrap_or(0);
        let lh_path: Vec<ChildNumber> = path[..=last_hardened_idx].to_vec();
        let lh_derived = master
            .derive_priv(&lh_path)
            .map_err(|e| corrupt(format!("lh cache derivation: {e}")))?;
        let lh_xpub = ExtendedPubKey::from_priv(&lh_derived);
        let lh_encoded = encode_xpub(&lh_xpub);
        let mut lh_key = db_key_with_hash("walletdescriptorlhcache", id);
        lh_key.extend_from_slice(&0u32.to_le_bytes());
        let mut lh_val = Vec::new();
        put_bytes(&mut lh_val, &lh_encoded);
        records.push((lh_key, lh_val));
    }

    for (address, label, purpose) in labels {
        let mut name = db_key_with_text("name", address.as_bytes());
        let mut value = Vec::new();
        put_bytes(&mut value, label.as_bytes());
        records.push((std::mem::take(&mut name), value));
        let mut purpose_value = Vec::new();
        put_bytes(&mut purpose_value, purpose.as_bytes());
        records.push((
            db_key_with_text("purpose", address.as_bytes()),
            purpose_value,
        ));
    }
    let app_id = network_application_id(network);
    let mut conn = rusqlite::Connection::open_in_memory()
        .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    conn.execute_batch(&format!(
        "PRAGMA application_id = {app_id}; PRAGMA user_version = 0; CREATE TABLE main (key BLOB PRIMARY KEY, value BLOB NOT NULL);"
    ))
    .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    {
        let mut stmt = tx
            .prepare("INSERT INTO main (key, value) VALUES (?1, ?2)")
            .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
        for (record_key, value) in records {
            stmt.execute(rusqlite::params![record_key, value])
                .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
        }
    }
    tx.commit()
        .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    let data = conn
        .serialize(rusqlite::MAIN_DB)
        .map_err(|e| WalletDatError::Unreadable(e.to_string()))?;
    let bytes = data.to_vec();
    let count = addresses.len() as u32;
    Ok((bytes, count))
}

fn db_key(kind: &str) -> Vec<u8> {
    let mut key = Vec::new();
    put_bytes(&mut key, kind.as_bytes());
    key
}

fn db_key_with_hash(kind: &str, id: &[u8; 32]) -> Vec<u8> {
    let mut key = db_key(kind);
    key.extend_from_slice(id);
    key
}

fn db_key_with_text(kind: &str, text: &[u8]) -> Vec<u8> {
    let mut key = db_key(kind);
    put_bytes(&mut key, text);
    key
}

fn encode_xpub(xpub: &ExtendedPubKey) -> [u8; 74] {
    let mut buf = [0u8; 74];
    buf[0] = xpub.depth;
    buf[1..5].copy_from_slice(&xpub.parent_fingerprint[..]);
    let child: u32 = match xpub.child_number {
        ChildNumber::Normal { index } => index,
        ChildNumber::Hardened { index } => index | 0x80000000,
        _ => 0,
    };
    buf[5..9].copy_from_slice(&child.to_be_bytes());
    buf[9..41].copy_from_slice(&xpub.chain_code[..]);
    buf[41..74].copy_from_slice(&xpub.public_key.to_compressed());
    buf
}

fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    let n = bytes.len() as u64;
    if n <= 252 {
        out.push(n as u8);
    } else if n <= u16::MAX as u64 {
        out.push(253);
        out.extend_from_slice(&(n as u16).to_le_bytes());
    } else if n <= u32::MAX as u64 {
        out.push(254);
        out.extend_from_slice(&(n as u32).to_le_bytes());
    } else {
        out.push(255);
        out.extend_from_slice(&n.to_le_bytes());
    }
    out.extend_from_slice(bytes);
}

fn ec_private_key_der(secret: &[u8; 32], pubkey: &[u8; 33]) -> Result<Vec<u8>, WalletDatError> {
    // OpenSSL's secp256k1 ECPrivateKey encoding, the format Core writes in a
    // plaintext walletdescriptorkey record. The curve parameters are fixed.
    const PREFIX: &[u8] = b"\x30\x81\xd3\x02\x01\x01\x04\x20";
    const MIDDLE: &[u8] = b"\xa0\x81\x85\x30\x81\x82\x02\x01\x01\x30\x2c\x06\x07\x2a\x86\x48\xce\x3d\x01\x01\x02\x21\x00\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xfe\xff\xff\xfc\x2f\x30\x06\x04\x01\x00\x04\x01\x07\x04\x21\x02\x79\xbe\x66\x7e\xf9\xdc\xbb\xac\x55\xa0\x62\x95\xce\x87\x0b\x07\x02\x9b\xfc\xdb\x2d\xce\x28\xd9\x59\xf2\x81\x5b\x16\xf8\x17\x98\x02\x21\x00\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xff\xfe\xba\xae\xdc\xe6\xaf\x48\xa0\x3b\xbf\xd2\x5e\x8c\xd0\x36\x41\x41\x02\x01\x01\xa1\x24\x03\x22\x00";
    let mut der = Vec::with_capacity(214);
    der.extend_from_slice(PREFIX);
    der.extend_from_slice(secret);
    der.extend_from_slice(MIDDLE);
    der.extend_from_slice(pubkey);
    if der.len() != 214 {
        return Err(corrupt("private-key DER length"));
    }
    Ok(der)
}

fn network_application_id(network: dashcore::Network) -> i32 {
    let magic: [u8; 4] = match network {
        dashcore::Network::Mainnet => [0xbf, 0x0c, 0x6b, 0xbd],
        dashcore::Network::Testnet => [0xce, 0xe2, 0xca, 0xff],
        dashcore::Network::Devnet => [0xe2, 0xca, 0xff, 0xce],
        dashcore::Network::Regtest => [0xfc, 0xc1, 0xb7, 0xdc],
    };
    u32::from_be_bytes(magic) as i32
}

fn parse_hdchain(v: &mut Reader<'_>) -> Result<LegacyChain, WalletDatError> {
    let _version = v.i32().ok_or_else(|| corrupt("hdchain record"))?;
    let id = v.hash256().ok_or_else(|| corrupt("hdchain record"))?;
    let crypted = v.bool().ok_or_else(|| corrupt("hdchain record"))?;
    let seed = bounded(v, "hdchain seed")?;
    let mnemonic = bounded(v, "hdchain mnemonic")?;
    let mnemonic_passphrase = bounded(v, "hdchain mnemonic passphrase")?;
    let n = v.compact_size().ok_or_else(|| corrupt("hdchain record"))?;
    if n > 64 {
        return Err(corrupt("hdchain accounts"));
    }
    let mut accounts = BTreeMap::new();
    for _ in 0..n {
        let index = v.u32().ok_or_else(|| corrupt("hdchain record"))?;
        let external = v.u32().ok_or_else(|| corrupt("hdchain record"))?;
        let internal = v.u32().ok_or_else(|| corrupt("hdchain record"))?;
        if accounts.insert(index, (external, internal)).is_some() {
            return Err(corrupt("duplicate hdchain account"));
        }
    }
    Ok(LegacyChain {
        id,
        crypted,
        seed: Zeroizing::new(seed),
        mnemonic: Zeroizing::new(mnemonic),
        mnemonic_passphrase: Zeroizing::new(mnemonic_passphrase),
        accounts,
    })
}

fn bounded(v: &mut Reader<'_>, what: &str) -> Result<Vec<u8>, WalletDatError> {
    let bytes = v.bytes().ok_or_else(|| corrupt(format!("{what} record")))?;
    if bytes.len() > MAX_CHAIN_FIELD {
        return Err(corrupt(format!("{what} is too long")));
    }
    Ok(bytes.to_vec())
}

/// `CHDPubKey`: version, then `CExtPubKey` as a 74-byte blob (depth,
/// fingerprint, big-endian child, chain code, compressed pubkey), then the
/// chain id and the account and change indexes.
fn parse_hd_pubkey(v: &mut Reader<'_>) -> Result<HdChild, WalletDatError> {
    v.i32().ok_or_else(|| corrupt("hdpubkey record"))?;
    let ext = v.bytes().ok_or_else(|| corrupt("hdpubkey record"))?;
    if ext.len() != 74 {
        return Err(corrupt("hdpubkey record"));
    }
    let index = u32::from_be_bytes(
        ext[5..9]
            .try_into()
            .map_err(|_| corrupt("hdpubkey record"))?,
    );
    if index & 0x8000_0000 != 0 {
        return Err(corrupt("hdpubkey record"));
    }
    let mut pubkey = [0u8; 33];
    pubkey.copy_from_slice(&ext[41..74]);
    v.hash256().ok_or_else(|| corrupt("hdpubkey record"))?;
    let account = v.u32().ok_or_else(|| corrupt("hdpubkey record"))?;
    let change = v.u32().ok_or_else(|| corrupt("hdpubkey record"))?;
    if change > 1 {
        return Err(corrupt("hdpubkey record"));
    }
    Ok(HdChild {
        account,
        change,
        index,
        pubkey,
    })
}

fn plain_key_matches(pubkey: &[u8], der: &[u8]) -> bool {
    der_secret(der).is_some_and(|secret| pubkey_matches(&secret, pubkey))
}

#[cfg(test)]
mod bdb_fuzz {
    use super::read_bdb_bytes;

    proptest::proptest! {
        #![proptest_config(proptest::test_runner::Config { cases: 32, ..proptest::test_runner::Config::default() })]
        #[test]
        fn random_bytes_do_not_panic(data in proptest::collection::vec(proptest::prelude::any::<u8>(), 0..8192)) {
            let _ = read_bdb_bytes(&data);
        }
    }
}
