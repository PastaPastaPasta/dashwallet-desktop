//! The renderer's display settings (U-04 D2): `<data root>/settings.json`,
//! next to `window-state.json`. One file for the data root, not per network.
//! A missing or unreadable file reads as the defaults; a write replaces the
//! file atomically (a temporary file renamed over it). Nothing secret is
//! kept here.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use ts_rs::TS;

use crate::api::units::DisplayUnit;
use crate::dto::ThemeName;
use crate::error::{AppError, EngineCode};
use crate::updates::UpdateChannel;

fn lenient_channel<'de, D: serde::Deserializer<'de>>(d: D) -> Result<UpdateChannel, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(UpdateChannel::deserialize(value).unwrap_or_default())
}

/// The settings file's name in the data root.
pub const FILE: &str = "settings.json";

/// Decimal digits of Home's balances (UX-SPEC §5.2, QT-020).
pub const DIGITS: std::ops::RangeInclusive<u8> = 2..=8;

/// The longest auto-lock wait: 24 hours (IOS-015).
pub const MAX_AUTO_LOCK_SECS: u32 = 86_400;

/// The auto-lock waits a file may hold, in seconds.
const AUTO_LOCK_SECS: std::ops::RangeInclusive<u32> = 1..=MAX_AUTO_LOCK_SECS;

/// What Settings ▸ General and Security keep for the renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
pub struct UiSettings {
    /// The appearance; `null` follows the system. `--theme` wins over it.
    pub theme: Option<ThemeName>,
    /// The unit amounts are shown and typed in (QT-139).
    pub unit: DisplayUnit,
    /// Decimal digits of Home's balances, 2..=8.
    pub decimal_digits: u8,
    /// Discreet mode is on when the app starts (IOS-020).
    pub autohide_balance: bool,
    /// Seconds without input before the vault locks itself; `null`: never
    /// (IOS-015). 1..=86400.
    pub auto_lock_secs: Option<u32>,
    /// A new payment starts with "Subtract fee from amount" checked (QT-137).
    pub subtract_fee_by_default: bool,
    /// Settings ▸ General ▸ Show Masternodes (MG-00 D1, D2 as amended by
    /// MG-10 Q5): the Masternodes sidebar item and route. Auto shows it when
    /// the wallet holds masternode keys, a collateral-shaped coin, a tracked
    /// masternode or a proposal in progress. A file from before this setting
    /// reads `showMasternodes: true` as On and anything else as Auto.
    #[serde(deserialize_with = "MasternodesItem::lenient")]
    pub masternodes_item: MasternodesItem,
    /// The Masternodes page's open tab (MG-10 D1); a tab this build doesn't
    /// know opens the default.
    #[serde(deserialize_with = "MasternodesTab::lenient")]
    pub masternodes_tab: MasternodesTab,
    /// The 0.1 pre-release notice was dismissed: it is shown once, on the
    /// first run.
    pub pre_release_notice_dismissed: bool,
    /// The user interface language as a BCP 47 tag (`"en"`, `"pt-BR"`);
    /// `null` follows the system (MP-14). The renderer decides which tags it
    /// has a catalog for.
    pub language: Option<String>,
    /// Settings ▸ About ▸ Check for updates automatically (PK-03): off until
    /// the user turns it on; only a copy that can update itself checks.
    pub check_updates_automatically: bool,
    /// Settings ▸ About ▸ Get release candidates: the candidate update track,
    /// off (stable) until the user turns it on. A build that does not read
    /// the candidate feed stays on the stable track whatever this says; a
    /// value this build doesn't know reads as stable.
    #[serde(deserialize_with = "lenient_channel")]
    pub update_channel: UpdateChannel,
    /// Networks on which the user enabled experimental gift cards.
    pub gift_cards_networks: Vec<String>,
    /// Networks on which the user enabled experimental CTX gift cards.
    /// CTX spends wallet funds and therefore remains opt-in independently of
    /// the PiggyCards switch.
    pub ctx_gift_cards_networks: Vec<String>,
    /// Networks on which the user enabled experimental Bitrefill gift cards.
    /// Bitrefill spends wallet funds and remains opt-in independently.
    pub bitrefill_gift_cards_networks: Vec<String>,
}

impl Default for UiSettings {
    fn default() -> Self {
        UiSettings {
            theme: None,
            unit: DisplayUnit::Dash,
            decimal_digits: 2,
            autohide_balance: false,
            auto_lock_secs: None,
            subtract_fee_by_default: false,
            masternodes_item: MasternodesItem::Auto,
            masternodes_tab: MasternodesTab::MyMasternodes,
            pre_release_notice_dismissed: false,
            language: None,
            check_updates_automatically: false,
            update_channel: UpdateChannel::Stable,
            gift_cards_networks: Vec::new(),
            ctx_gift_cards_networks: Vec::new(),
            bitrefill_gift_cards_networks: Vec::new(),
        }
    }
}

/// The longest language tag a file may hold.
const MAX_LANGUAGE_LEN: usize = 35;

/// The language tags this app accepts: a deliberately narrower grammar than
/// BCP 47. A 2–3 letter language, then subtags of 1–8 letters or digits; a
/// single-character subtag (an extension or private-use singleton) must be
/// followed by a longer subtag. Private-use-only tags (`x-wallet`) and the
/// irregular grandfathered tags (`i-klingon`) are refused; this is a check
/// of shape, not of the registry.
fn is_language_tag(tag: &str) -> bool {
    if tag.len() > MAX_LANGUAGE_LEN {
        return false;
    }
    let mut parts = tag.split('-');
    let lang = parts.next().unwrap_or_default();
    if !(2..=3).contains(&lang.len()) || !lang.bytes().all(|b| b.is_ascii_alphabetic()) {
        return false;
    }
    let mut open_singleton = false;
    for p in parts {
        if !(1..=8).contains(&p.len()) || !p.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return false;
        }
        if p.len() == 1 && open_singleton {
            return false;
        }
        open_singleton = p.len() == 1;
    }
    !open_singleton
}

impl MasternodesItem {
    fn lenient<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(d)?;
        Ok(Self::deserialize(value).unwrap_or_default())
    }
}

/// When the Masternodes sidebar item shows (MG-00 D2, amended by MG-10 Q5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MasternodesItem {
    #[default]
    Auto,
    On,
    Off,
}

impl MasternodesTab {
    fn lenient<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(d)?;
        Ok(Self::deserialize(value).unwrap_or_default())
    }
}

/// A tab of the Masternodes page (MG-00 D3 order).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MasternodesTab {
    #[default]
    MyMasternodes,
    Governance,
    Names,
}

impl UiSettings {
    /// Refuses values the renderer must not store.
    pub fn check(&self) -> Result<(), AppError> {
        if !DIGITS.contains(&self.decimal_digits) {
            return Err(AppError::invalid_argument("decimal digits must be 2 to 8"));
        }
        if let Some(secs) = self.auto_lock_secs
            && !AUTO_LOCK_SECS.contains(&secs)
        {
            return Err(AppError::invalid_argument(
                "auto lock must be 1 s to 24 hours",
            ));
        }
        if self
            .language
            .as_deref()
            .is_some_and(|l| !is_language_tag(l))
        {
            return Err(AppError::invalid_argument("language must be a BCP 47 tag"));
        }
        Ok(())
    }

    /// A file edited by hand may hold anything: out-of-range values read as
    /// their defaults.
    fn sanitized(mut self) -> Self {
        let defaults = UiSettings::default();
        if !DIGITS.contains(&self.decimal_digits) {
            self.decimal_digits = defaults.decimal_digits;
        }
        if self
            .auto_lock_secs
            .is_some_and(|s| !AUTO_LOCK_SECS.contains(&s))
        {
            self.auto_lock_secs = defaults.auto_lock_secs;
        }
        if self
            .language
            .as_deref()
            .is_some_and(|l| !is_language_tag(l))
        {
            self.language = defaults.language;
        }
        self
    }
}

pub fn path(root: &Path) -> PathBuf {
    root.join(FILE)
}

/// The settings in `root`; the defaults when there is no readable file.
pub fn read(root: &Path) -> UiSettings {
    let Ok(text) = std::fs::read_to_string(path(root)) else {
        return UiSettings::default();
    };
    match from_file(&text) {
        Ok(s) => s.sanitized(),
        Err(e) => {
            eprintln!("dw-app: {FILE} is unreadable, using the defaults: {e}");
            UiSettings::default()
        }
    }
}

/// The file's settings. A `language` of the wrong type reads as `null`
/// (follow the system) rather than failing the whole file: the other
/// settings, auto-lock among them, stay as saved. The fields are split as
/// raw text, so a `language` of any shape or depth is set aside unparsed.
/// IPC writes deserialize `UiSettings` directly and stay strict.
fn from_file(text: &str) -> serde_json::Result<UiSettings> {
    let Ok(mut fields) = serde_json::from_str::<BTreeMap<String, &RawValue>>(text) else {
        return serde_json::from_str(text);
    };
    let language = fields
        .remove("language")
        .and_then(|raw| serde_json::from_str::<Option<String>>(raw.get()).ok())
        .flatten();
    let legacy_on = !fields.contains_key("masternodesItem")
        && fields
            .remove("showMasternodes")
            .is_some_and(|raw| raw.get() == "true");
    let mut settings: UiSettings = serde_json::from_str(&serde_json::to_string(&fields)?)?;
    settings.language = language;
    if legacy_on {
        settings.masternodes_item = MasternodesItem::On;
    }
    Ok(settings)
}

/// Checks and writes `settings` into `root`, replacing the file atomically.
pub fn write(root: &Path, settings: &UiSettings) -> Result<(), AppError> {
    settings.check()?;
    let io = |e: std::io::Error| AppError::new(EngineCode::Io, format!("cannot save {FILE}: {e}"));
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| AppError::new(EngineCode::Internal, e.to_string()))?;
    let tmp = root.join(format!("{FILE}.tmp"));
    std::fs::write(&tmp, json).map_err(io)?;
    std::fs::rename(&tmp, path(root)).map_err(io)
}
