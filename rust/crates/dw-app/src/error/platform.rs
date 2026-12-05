//! The DashPay facade's error domains (DASHPAY §3.6, m4 §4). The strings are
//! the engine's `code()`s; `tests::codes_match_the_engine` holds them equal.

use dw_engine::platform::{
    AvatarError, ConnectError, ConnectFailure, ContactError, CreditsError, IdentityError,
    InvitationError, NameError, PlatformError, ProfileError, RegistrationError, ShieldedError,
};

use super::{AppError, EngineCode, ErrorData, codes};

codes! {
    PlatformCode {
        Unavailable = "platform.unavailable",
        Timeout = "platform.timeout",
        ProofInvalid = "platform.proof_invalid",
        TrustMismatch = "platform.trust_mismatch",
        ContextUnavailable = "platform.context_unavailable",
        SignerUnavailable = "platform.signer_unavailable",
        SeedMismatch = "platform.seed_mismatch",
        InsufficientCredits = "platform.insufficient_credits",
        GrantInvalid = "platform.grant_invalid",
        GrantExceeded = "platform.grant_exceeded",
        BroadcastUnknown = "platform.broadcast_unknown",
        WillBeSent = "platform.will_be_sent",
        Cancelled = "platform.cancelled",
        Restored = "platform.restored",
        NeedsGrant = "platform.needs_grant",
        LeaseRevoked = "platform.lease_revoked",
        LeaseExpired = "platform.lease_expired",
        FeatureOff = "platform.feature_off",
        NotImplemented = "platform.not_implemented",
        PriceChanged = "platform.price_changed",
        NotForSale = "platform.not_for_sale",
    }
}

codes! {
    IdentityCode {
        NotFound = "identity.not_found",
        KeysMissing = "identity.keys_missing",
    }
}

codes! {
    ProfileCode {
        TooLong = "profile.too_long",
        Empty = "profile.empty",
        Conflict = "profile.conflict",
        UnsupportedContract = "profile.unsupported_contract",
    }
}

codes! {
    RegistrationCode {
        InProgress = "registration.in_progress",
        FundingInsufficient = "registration.funding_insufficient",
        CoinsLocked = "registration.coins_locked",
        IslockTimeout = "registration.islock_timeout",
        Recoverable = "registration.recoverable",
        AlreadyHasUsername = "registration.already_has_username",
        Unsupported = "registration.unsupported",
        FundedElsewhere = "registration.funded_elsewhere",
        FundingCancelled = "registration.funding_cancelled",
        NotSynced = "registration.not_synced",
        FundingUnknownRecent = "registration.funding_unknown_recent",
        ShieldedNotReady = "registration.shielded_not_ready",
        QuoteChanged = "registration.quote_changed",
        Refunded = "registration.refunded",
        PaymentConsumed = "registration.payment_consumed",
    }
}

codes! {
    NameCode {
        Invalid = "name.invalid",
        Taken = "name.taken",
        ContestOpen = "name.contest_open",
        Locked = "name.locked",
        UnavailableForInvite = "name.unavailable_for_invite",
    }
}

codes! {
    ContactCode {
        Ineligible = "contact.ineligible",
        AlreadyContact = "contact.already_contact",
        RequestPending = "contact.request_pending",
        IsSelf = "contact.self",
        ChannelBroken = "contact.channel_broken",
        PaymentLocked = "contact.payment_locked",
        ScanExpired = "contact.scan_expired",
        ScanUnverified = "contact.scan_unverified",
        NoUsername = "contact.no_username",
        DetailsTooLong = "contact.details_too_long",
    }
}

codes! {
    InvitationCode {
        Invalid = "invitation.invalid",
        Claimed = "invitation.claimed",
        Expired = "invitation.expired",
        AlreadyHasIdentity = "invitation.already_has_identity",
    }
}

codes! {
    AvatarCode {
        TooLarge = "avatar.too_large",
        Unsupported = "avatar.unsupported",
        FetchFailed = "avatar.fetch_failed",
        HashMismatch = "avatar.hash_mismatch",
        UploadUnconfigured = "avatar.upload_unconfigured",
    }
}

codes! {
    CreditsCode {
        FundingInsufficient = "credits.funding_insufficient",
        BelowMinimum = "credits.below_minimum",
        CoinsLocked = "credits.coins_locked",
        TopUpPending = "credits.top_up_pending",
        WithdrawalOutOfRange = "credits.withdrawal_out_of_range",
        WithdrawalLanded = "credits.withdrawal_landed",
        MovePending = "credits.move_pending",
        RecipientInvalid = "credits.recipient_invalid",
        SendOutOfRange = "credits.send_out_of_range",
        QuoteChanged = "credits.quote_changed",
        FundPending = "credits.fund_pending",
        TooManyInputs = "credits.too_many_inputs",
        CoinsChanged = "credits.coins_changed",
        MixingActive = "credits.mixing_active",
        MoveRunning = "credits.move_running",
        PreflightRefused = "credits.preflight_refused",
        RulesUnsupported = "credits.rules_unsupported",
    }
}

codes! {
    ShieldedCode {
        NotActive = "shielded.not_active",
        NotSynced = "shielded.not_synced",
        InvalidAddress = "shielded.invalid_address",
        InsufficientFunds = "shielded.insufficient_funds",
        FundingInsufficient = "shielded.funding_insufficient",
        BelowMinimum = "shielded.below_minimum",
        CoinsLocked = "shielded.coins_locked",
        ShieldPending = "shielded.shield_pending",
        PoolTooSmall = "shielded.pool_too_small",
        TooManyInputs = "shielded.too_many_inputs",
        UnrecordedSpend = "shielded.unrecorded_spend",
        SpendRefused = "shielded.spend_refused",
        MixingActive = "shielded.mixing_active",
        NothingToMove = "shielded.nothing_to_move",
        CoinsUnconfirmed = "shielded.coins_unconfirmed",
        MoveRunning = "shielded.move_running",
        CoinsChanged = "shielded.coins_changed",
        StoreClosed = "shielded.store_closed",
    }
}

impl From<ShieldedError> for AppError {
    fn from(e: ShieldedError) -> Self {
        use ShieldedError as S;
        let message = e.to_string();
        let (code, data) = match e {
            S::NotActive {
                protocol_version,
                activation_version,
            } => (
                ShieldedCode::NotActive,
                Some(ErrorData::Protocol {
                    protocol_version,
                    activation_version,
                }),
            ),
            S::NotSynced { reason } => (
                ShieldedCode::NotSynced,
                Some(ErrorData::Reason {
                    reason: reason.as_str().into(),
                }),
            ),
            S::InvalidAddress { detail } => (
                ShieldedCode::InvalidAddress,
                Some(ErrorData::Reason { reason: detail }),
            ),
            S::InsufficientFunds { needed, available } => (
                ShieldedCode::InsufficientFunds,
                Some(ErrorData::Credits { needed, available }),
            ),
            S::FundingInsufficient { needed, available } => (
                ShieldedCode::FundingInsufficient,
                Some(ErrorData::Duffs {
                    needed: Some(needed),
                    available,
                }),
            ),
            S::BelowMinimum { min, max } => (
                ShieldedCode::BelowMinimum,
                Some(match max {
                    Some(m) => ErrorData::MaxMinimum {
                        min,
                        duffs: m.duffs,
                        left_duffs: m.left_duffs,
                        arriving_duffs: m.arriving_duffs,
                        arriving_clears: m.arriving_clears,
                        arriving_block: m.arriving_block,
                        other_arriving_duffs: m.other_arriving_duffs,
                    },
                    None => ErrorData::Number { value: min },
                }),
            ),
            S::CoinsLocked => (ShieldedCode::CoinsLocked, None),
            S::ShieldPending { txid } => {
                (ShieldedCode::ShieldPending, Some(ErrorData::Txid { txid }))
            }
            S::PoolTooSmall { notes, required } => (
                ShieldedCode::PoolTooSmall,
                Some(ErrorData::PoolNotes { notes, required }),
            ),
            S::TooManyInputs { inputs, .. } => (
                ShieldedCode::TooManyInputs,
                Some(ErrorData::Number { value: inputs }),
            ),
            S::UnrecordedSpend => (ShieldedCode::UnrecordedSpend, None),
            S::SpendRefused => (ShieldedCode::SpendRefused, None),
            S::MixingActive => (ShieldedCode::MixingActive, None),
            S::NothingToMove => (ShieldedCode::NothingToMove, None),
            S::CoinsUnconfirmed { coins } => (
                ShieldedCode::CoinsUnconfirmed,
                Some(ErrorData::Number { value: coins }),
            ),
            S::MoveRunning => (ShieldedCode::MoveRunning, None),
            S::CoinsChanged => (ShieldedCode::CoinsChanged, None),
            S::StoreClosed { reason } => (
                ShieldedCode::StoreClosed,
                Some(ErrorData::Reason {
                    reason: reason.as_str().into(),
                }),
            ),
            S::Platform(e) => return e.into(),
        };
        AppError {
            code: code.into(),
            message,
            data,
        }
    }
}

impl From<PlatformError> for AppError {
    fn from(e: PlatformError) -> Self {
        use PlatformError as P;
        let message = e.to_string();
        let (code, data): (super::ErrorCode, _) = match e {
            P::Unavailable => (PlatformCode::Unavailable.into(), None),
            P::SessionOff => (
                PlatformCode::Unavailable.into(),
                Some(ErrorData::Feature {
                    feature: "platform".into(),
                }),
            ),
            P::Timeout => (PlatformCode::Timeout.into(), None),
            P::ProofInvalid => (PlatformCode::ProofInvalid.into(), None),
            P::TrustMismatch => (PlatformCode::TrustMismatch.into(), None),
            P::ContextUnavailable => (PlatformCode::ContextUnavailable.into(), None),
            P::SignerUnavailable => (PlatformCode::SignerUnavailable.into(), None),
            P::SeedMismatch => (PlatformCode::SeedMismatch.into(), None),
            P::InsufficientCredits { needed, available } => (
                PlatformCode::InsufficientCredits.into(),
                Some(ErrorData::Credits { needed, available }),
            ),
            P::GrantInvalid => (PlatformCode::GrantInvalid.into(), None),
            P::GrantExceeded {
                purpose,
                needed,
                remaining,
            } => (
                PlatformCode::GrantExceeded.into(),
                Some(ErrorData::Budget {
                    purpose: purpose.into(),
                    needed,
                    remaining,
                }),
            ),
            // No artifact when the SDK named none: nothing to look up.
            P::BroadcastUnknown { artifact } => (
                PlatformCode::BroadcastUnknown.into(),
                (!artifact.is_empty()).then_some(ErrorData::Artifact { artifact }),
            ),
            P::WillBeSent { artifact } => (
                PlatformCode::WillBeSent.into(),
                Some(ErrorData::Artifact { artifact }),
            ),
            P::Cancelled => (PlatformCode::Cancelled.into(), None),
            P::Restored => (PlatformCode::Restored.into(), None),
            P::PriceChanged { .. } => (PlatformCode::PriceChanged.into(), None),
            P::NotForSale => (PlatformCode::NotForSale.into(), None),
            P::NeedsGrant { purpose } => (
                PlatformCode::NeedsGrant.into(),
                Some(ErrorData::NeedsGrant {
                    purpose: purpose.into(),
                }),
            ),
            P::LeaseRevoked { cause } => (
                PlatformCode::LeaseRevoked.into(),
                Some(ErrorData::Revoked {
                    cause: cause.into(),
                }),
            ),
            P::LeaseExpired => (PlatformCode::LeaseExpired.into(), None),
            P::FeatureOff { feature } => (
                PlatformCode::FeatureOff.into(),
                Some(ErrorData::Feature { feature }),
            ),
            P::NotImplemented { call } => (
                PlatformCode::NotImplemented.into(),
                Some(ErrorData::Call { call }),
            ),
            P::Identity(IdentityError::NotFound) => (IdentityCode::NotFound.into(), None),
            P::Identity(IdentityError::KeysMissing { purpose }) => (
                IdentityCode::KeysMissing.into(),
                Some(ErrorData::KeysMissing {
                    purpose: purpose.into(),
                }),
            ),
            P::Profile(ProfileError::TooLong { field, length, max }) => (
                ProfileCode::TooLong.into(),
                Some(ErrorData::ProfileTooLong {
                    field: field.into(),
                    length,
                    max,
                }),
            ),
            P::Profile(ProfileError::Empty) => (ProfileCode::Empty.into(), None),
            P::Profile(ProfileError::Conflict { current }) => (
                ProfileCode::Conflict.into(),
                Some(ErrorData::ProfileConflict {
                    current: current.map(|p| Box::new((*p).into())),
                }),
            ),
            P::Profile(ProfileError::UnsupportedContract) => {
                (ProfileCode::UnsupportedContract.into(), None)
            }
            P::InvalidArgument { .. } => (EngineCode::InvalidArgument.into(), None),
            P::NetworkNotOpen => (EngineCode::NetworkNotOpen.into(), None),
            P::WalletNotFound => (EngineCode::WalletNotFound.into(), None),
            P::RescanInterrupted => (EngineCode::RescanInterrupted.into(), None),
            P::Storage { .. } => (EngineCode::Storage.into(), None),
            P::Internal { .. } => (EngineCode::Internal.into(), None),
        };
        AppError {
            code,
            message,
            data,
        }
    }
}

impl From<RegistrationError> for AppError {
    fn from(e: RegistrationError) -> Self {
        use RegistrationError as R;
        let message = e.to_string();
        let (code, data) = match e {
            R::InProgress { draft } => (
                RegistrationCode::InProgress,
                Some(ErrorData::Draft { draft }),
            ),
            R::FundingInsufficient { needed, available } => (
                RegistrationCode::FundingInsufficient,
                Some(ErrorData::Duffs {
                    needed: Some(needed),
                    available,
                }),
            ),
            R::CoinsLocked => (RegistrationCode::CoinsLocked, None),
            R::IslockTimeout => (RegistrationCode::IslockTimeout, None),
            R::Recoverable { draft } => (
                RegistrationCode::Recoverable,
                Some(ErrorData::Draft { draft }),
            ),
            R::AlreadyHasUsername => (RegistrationCode::AlreadyHasUsername, None),
            R::Unsupported => (RegistrationCode::Unsupported, None),
            R::FundedElsewhere => (RegistrationCode::FundedElsewhere, None),
            R::FundingCancelled => (RegistrationCode::FundingCancelled, None),
            R::NotSynced => (RegistrationCode::NotSynced, None),
            R::FundingUnknownRecent { draft, wait_secs } => (
                RegistrationCode::FundingUnknownRecent,
                Some(ErrorData::DraftWait { draft, wait_secs }),
            ),
            R::ShieldedNotReady { reason, ready_at } => (
                RegistrationCode::ShieldedNotReady,
                Some(ErrorData::ShieldedNotReady {
                    reason: reason.into(),
                    ready_at,
                }),
            ),
            R::QuoteChanged => (RegistrationCode::QuoteChanged, None),
            R::Refunded => (RegistrationCode::Refunded, None),
            R::PaymentConsumed => (RegistrationCode::PaymentConsumed, None),
            R::Name(e) => return e.into(),
            R::Invitation(e) => return e.into(),
            R::Credits(e) => return e.into(),
            R::Platform(e) => return e.into(),
        };
        AppError {
            code: code.into(),
            message,
            data,
        }
    }
}

impl From<NameError> for AppError {
    fn from(e: NameError) -> Self {
        use NameError as N;
        let message = e.to_string();
        let (code, data) = match e {
            N::Invalid { rules } => (
                NameCode::Invalid,
                Some(ErrorData::UsernameRules {
                    rules: rules.into_iter().map(Into::into).collect(),
                }),
            ),
            N::Taken => (NameCode::Taken, None),
            N::ContestOpen => (NameCode::ContestOpen, None),
            N::Locked => (NameCode::Locked, None),
            N::UnavailableForInvite => (NameCode::UnavailableForInvite, None),
            N::Platform(e) => return e.into(),
        };
        AppError {
            code: code.into(),
            message,
            data,
        }
    }
}

impl From<ContactError> for AppError {
    fn from(e: ContactError) -> Self {
        use ContactError as C;
        let message = e.to_string();
        let (code, data) = match e {
            C::Ineligible { reason } => (
                ContactCode::Ineligible,
                Some(ErrorData::Ineligible {
                    reason: reason.into(),
                }),
            ),
            C::AlreadyContact => (ContactCode::AlreadyContact, None),
            C::RequestPending => (ContactCode::RequestPending, None),
            C::IsSelf => (ContactCode::IsSelf, None),
            C::ChannelBroken => (ContactCode::ChannelBroken, None),
            C::PaymentLocked { txid } => {
                (ContactCode::PaymentLocked, Some(ErrorData::Txid { txid }))
            }
            C::ScanExpired => (ContactCode::ScanExpired, None),
            C::ScanUnverified => (ContactCode::ScanUnverified, None),
            C::NoUsername => (ContactCode::NoUsername, None),
            C::DetailsTooLong { bytes, max } => (
                ContactCode::DetailsTooLong,
                Some(ErrorData::Size { bytes, max }),
            ),
            C::Shielded(e) => return e.into(),
            C::Credits(e) => return (*e).into(),
            C::Platform(e) => return e.into(),
        };
        AppError {
            code: code.into(),
            message,
            data,
        }
    }
}

impl From<InvitationError> for AppError {
    fn from(e: InvitationError) -> Self {
        use InvitationError as I;
        let message = e.to_string();
        let code = match e {
            I::Invalid => InvitationCode::Invalid,
            I::Claimed => InvitationCode::Claimed,
            I::Expired => InvitationCode::Expired,
            I::AlreadyHasIdentity => InvitationCode::AlreadyHasIdentity,
            I::Platform(e) => return e.into(),
        };
        AppError::new(code, message)
    }
}

codes! {
    ConnectCode {
        Network = "connect.network",
        Unsupported = "connect.unsupported",
        Invalid = "connect.invalid",
        Stale = "connect.stale",
        Protocol = "connect.protocol",
        NoIdentity = "connect.no_identity",
        Hint = "connect.hint",
        Owner = "connect.owner",
        Answered = "connect.answered",
        Credits = "connect.credits",
        PlanChanged = "connect.plan_changed",
        SendFailed = "connect.send_failed",
        Failed = "connect.failed",
    }
}

/// Why an approved App Connect login stopped (`connect.failed`), from the
/// engine's fixed list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum ConnectFailureName {
    KeyConflict,
    NotConfirmed,
    NoResponseKey,
    NothingToSend,
    ScopeChanged,
    UnverifiedKey,
    FeeTooHigh,
    DisconnectConflict,
    PendingFeeTooHigh,
    PendingWrite,
}

/// The network an App Connect request is for (`connect.network`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum ConnectNetworkName {
    Mainnet,
    Testnet,
    Devnet,
}

impl From<dw_uri::connect::NetworkSel> for ConnectNetworkName {
    fn from(n: dw_uri::connect::NetworkSel) -> Self {
        match n {
            dw_uri::connect::NetworkSel::Mainnet => Self::Mainnet,
            dw_uri::connect::NetworkSel::Testnet => Self::Testnet,
            dw_uri::connect::NetworkSel::Devnet => Self::Devnet,
        }
    }
}

impl From<ConnectFailure> for ConnectFailureName {
    fn from(f: ConnectFailure) -> Self {
        match f {
            ConnectFailure::KeyConflict => Self::KeyConflict,
            ConnectFailure::NotConfirmed => Self::NotConfirmed,
            ConnectFailure::NoResponseKey => Self::NoResponseKey,
            ConnectFailure::NothingToSend => Self::NothingToSend,
            ConnectFailure::ScopeChanged => Self::ScopeChanged,
            ConnectFailure::UnverifiedKey => Self::UnverifiedKey,
            ConnectFailure::FeeTooHigh => Self::FeeTooHigh,
            ConnectFailure::DisconnectConflict => Self::DisconnectConflict,
            ConnectFailure::PendingFeeTooHigh => Self::PendingFeeTooHigh,
            ConnectFailure::PendingWrite => Self::PendingWrite,
        }
    }
}

impl From<ConnectError> for AppError {
    fn from(e: ConnectError) -> Self {
        use ConnectError as C;
        let message = e.code().to_owned();
        let (code, data) = match e {
            C::Network => (ConnectCode::Network, None),
            C::Unsupported => (ConnectCode::Unsupported, None),
            C::Invalid => (ConnectCode::Invalid, None),
            C::Stale => (ConnectCode::Stale, None),
            C::Protocol => (ConnectCode::Protocol, None),
            C::NoIdentity => (ConnectCode::NoIdentity, None),
            C::Hint => (ConnectCode::Hint, None),
            C::Owner => (ConnectCode::Owner, None),
            C::Answered => (ConnectCode::Answered, None),
            C::Credits { needed, available } => (
                ConnectCode::Credits,
                Some(ErrorData::Credits { needed, available }),
            ),
            C::PlanChanged => (ConnectCode::PlanChanged, None),
            C::SendFailed => (ConnectCode::SendFailed, None),
            C::Failed { failure } => (
                ConnectCode::Failed,
                Some(ErrorData::ConnectFailure {
                    failure: failure.into(),
                }),
            ),
            C::Platform(e) => return e.into(),
        };
        AppError {
            code: code.into(),
            message,
            data,
        }
    }
}

impl From<AvatarError> for AppError {
    fn from(e: AvatarError) -> Self {
        use AvatarError as A;
        let message = e.to_string();
        let code = match e {
            A::TooLarge => AvatarCode::TooLarge,
            A::Unsupported => AvatarCode::Unsupported,
            A::FetchFailed => AvatarCode::FetchFailed,
            A::HashMismatch => AvatarCode::HashMismatch,
            A::UploadUnconfigured => AvatarCode::UploadUnconfigured,
            A::Platform(e) => return e.into(),
        };
        AppError::new(code, message)
    }
}

impl From<CreditsError> for AppError {
    fn from(e: CreditsError) -> Self {
        use CreditsError as C;
        let message = e.to_string();
        let (code, data) = match e {
            C::FundingInsufficient { needed, available } => (
                CreditsCode::FundingInsufficient,
                Some(ErrorData::Duffs {
                    needed: Some(needed),
                    available,
                }),
            ),
            C::BelowMinimum { min, max } => (
                CreditsCode::BelowMinimum,
                Some(match max {
                    Some(m) => ErrorData::MaxMinimum {
                        min,
                        duffs: m.duffs,
                        left_duffs: m.left_duffs,
                        arriving_duffs: m.arriving_duffs,
                        arriving_clears: m.arriving_clears,
                        arriving_block: m.arriving_block,
                        other_arriving_duffs: m.other_arriving_duffs,
                    },
                    None => ErrorData::Limit { duffs: min },
                }),
            ),
            C::CoinsLocked => (CreditsCode::CoinsLocked, None),
            C::TopUpPending { txid } => (CreditsCode::TopUpPending, Some(ErrorData::Txid { txid })),
            C::WithdrawalOutOfRange { min, max } => (
                CreditsCode::WithdrawalOutOfRange,
                Some(ErrorData::CreditRange { min, max }),
            ),
            C::WithdrawalLanded { artifact } => (
                CreditsCode::WithdrawalLanded,
                Some(ErrorData::Artifact { artifact }),
            ),
            C::MovePending { id } => (
                CreditsCode::MovePending,
                Some(ErrorData::Artifact { artifact: id }),
            ),
            C::RecipientInvalid { reason } => (
                CreditsCode::RecipientInvalid,
                Some(ErrorData::Reason {
                    reason: reason.as_str().into(),
                }),
            ),
            C::SendOutOfRange { min } => (
                CreditsCode::SendOutOfRange,
                Some(ErrorData::CreditMinimum { min }),
            ),
            C::QuoteChanged => (CreditsCode::QuoteChanged, None),
            C::FundPending { txid } => (CreditsCode::FundPending, Some(ErrorData::Txid { txid })),
            C::TooManyInputs { inputs, .. } => (
                CreditsCode::TooManyInputs,
                Some(ErrorData::Number { value: inputs }),
            ),
            C::CoinsChanged => (CreditsCode::CoinsChanged, None),
            C::MixingActive => (CreditsCode::MixingActive, None),
            C::MoveRunning => (CreditsCode::MoveRunning, None),
            C::PreflightRefused => (CreditsCode::PreflightRefused, None),
            C::RulesUnsupported => (CreditsCode::RulesUnsupported, None),
            C::Shielded(e) => return e.into(),
            C::Platform(e) => return e.into(),
        };
        AppError {
            code: code.into(),
            message,
            data,
        }
    }
}
