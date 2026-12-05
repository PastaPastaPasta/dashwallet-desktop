//! DashPay and Platform glue over platform-wallet (DASHPAY §3.1). The
//! library owns the protocol; this module supplies what it asks the host
//! for: signers over the vault, bring-up order, read models and flows.
//! [`DashPay`] is the facade the UI binding and `dwcli` call; its records
//! live in the domain files and are re-exported here one by one, so a `pub`
//! helper never becomes API by accident.

mod address_transitions;
pub(crate) mod app_connect;
mod app_connect_net;
mod app_connect_plan;
pub(crate) mod attribution;
mod avatar;
mod avatar_cache;
mod avatar_dhash;
mod avatar_fetch;
mod avatar_image;
mod balances;
mod banner;
mod bringup;
mod contact_names;
pub(crate) mod contact_payout;
mod contacts;
pub(crate) mod contacts_model;
pub(crate) mod contest_watch;
pub(crate) mod core_max;
mod credit_costs;
mod credit_transfer;
mod credits;
mod dashpay;
mod errors;
mod flows;
#[cfg(feature = "fuzzing")]
pub mod fuzzing;
mod identity;
mod identity_reads;
mod identity_writes;
mod input0;
mod invitation_check;
mod invitations;
pub(crate) mod journal;
pub mod keys_policy;
pub mod lease;
mod lock_inputs;
mod marketplace;
pub(crate) mod money_gate;
mod names;
mod names_check;
mod notifications;
pub(crate) mod payment_locks;
mod payments;
mod platform_addresses;
mod platform_fund;
pub(crate) mod platform_moves;
mod private_details;
mod profile;
mod profiles;
pub(crate) mod protocol;
pub(crate) mod provenance;
mod recovery;
mod registration;
pub(crate) mod registration_flow;
pub(crate) mod registration_ledger;
mod registration_platform;
mod registration_rows;
mod registration_shielded;
pub(crate) use registration_shielded::preserve_consumed_proofs;
mod requests;
pub(crate) mod restore_hold;
mod reverify;
pub(crate) mod runtime;
pub(crate) mod shield_drain;
mod shielded;
pub(crate) mod shielded_payout;
pub(crate) mod shielded_pool;
pub(crate) mod shielded_release;
pub(crate) mod shielded_restored;
mod shielded_unsent;
pub mod signers;
mod startup;
mod startup_status;
mod status;
mod topup;
pub(crate) mod trust;
mod unfinished;
pub(crate) mod unfinished_auto;
mod unfinished_funds;
pub(crate) mod unfinished_locks;
mod unfinished_remainder;
mod unfinished_shields;
mod users;
pub(crate) mod withdrawal;

pub use app_connect::{
    ConnectBinding, ConnectChoice, ConnectDocumentType, ConnectDone, ConnectFailure, ConnectGroup,
    ConnectIdentity, ConnectLevel, ConnectQuote, ConnectScope, ConnectSheet, ConnectTerms,
    ConnectToken, ConnectTokenCharge, ConnectTokenCost, ConnectedApp, ConnectedAppKey,
    ConnectedApps, DisconnectDone, DisconnectQuote,
};
pub(crate) use avatar::{Locks, keyed_lock};
pub use bringup::CREATED_HERE_BUDGET;
pub use contacts::{
    ChannelState, ContactDetail, ContactQuery, ContactSection, ContactSectionPage, ContactSort,
    ContactSummary, ContactsPage, Eligibility, PrivateDetails, PublishState, Relation,
    RequestOutcome, ScannedCode, ScannedContact,
};
pub use credits::{
    CoreMax, CoreMaxArrivalBlock, CoreMaxShort, CostTable, CreditLevel, FundAmount, PendingTopUp,
    StuckTopUpFunding, TopUpFromPlatformOutcome, TopUpFromPlatformQuote, TopUpOutcome, TopUpQuote,
    TopUpState, WithdrawAmount, WithdrawOutcome, WithdrawQuote, WithdrawToPlatformOutcome,
    WithdrawToPlatformQuote, Withdrawal, WithdrawalStatus,
};
pub use dashpay::{BearerSecret, DashPay};
pub use errors::{
    AvatarError, ConnectError, ContactError, CreditsError, IdentityError, InvitationError,
    NameError, PlatformError, ProfileError, RegistrationError, ShieldedError,
};
pub use flows::{
    BudgetPurpose, BudgetView, DispatchResolution, DispatchResolved, DispatchState, FlowKind,
    GrantAction, GrantRequest, LeaseStateView, LeaseView, ParkReason, PendingDispatch, RevokeCause,
};
pub use identity::{
    FoundBy, FoundIdentity, IdentityDetail, IdentityKeyInfo, IdentityRefresh, IdentitySummary,
    KeyPurpose, KeyType, NamesCheck, SecurityLevel,
};
pub use invitations::{
    InvitationInvalidReason, InvitationStatus, StashedLink, StashedLinkKind, TakenLink,
};
pub use lease::{FlowOutcome, FlowReport, LeaseError, LockPhase, LockReport};
pub use marketplace::{MarketplaceHistoryEvent, MarketplaceHistoryKind, MarketplaceName};
pub use names::{
    ContestContender, ContestState, ContestStatus, NameAvailability, NameOutcome, UserHit,
    UsernameCheck, UsernameRule, UsernameRuleCheck, check_username,
};
pub use notifications::{DashPayEvent, EventKind, EventPage, MAX_NEWS};
pub use payments::{
    ActivityDirection, ActivityFilter, ActivityItem, ActivityPage, ContactPayOutcome,
    ContactPayQuote, Counterparty, LockResolution, PaymentLock, PaymentSource, PayoutState,
};
pub use platform_addresses::{
    MoveToCoreOutcome, MoveToCoreQuote, PendingPlatformFund, PlatformActivity,
    PlatformActivityKind, PlatformActivityState, PlatformAddressBalance, PlatformAddressRow,
    PlatformCancelQuote, PlatformFundOutcome, PlatformFundQuote, PlatformFundState,
    PlatformReceiveAddress, PlatformSendOutcome, PlatformSendQuote, PlatformShieldQuote,
    RecipientProblem,
};
pub use profile::{
    AvatarCandidate, AvatarChange, AvatarImage, AvatarSize, AvatarSource, CropRect, Profile,
    ProfileBaseline, ProfileEdit, ProfileField, ProfileLimits,
};
pub use registration::{
    FaucetLockKey, FinishReport, InitialProfile, PlatformRegistrationQuote, RegistrationFailure,
    RegistrationFunding, RegistrationInvitation, RegistrationPhase, RegistrationQuote,
    RegistrationRequest, RegistrationStatus, RegistrationWait, ShieldedCheck, ShieldedCheckState,
    ShieldedReadiness,
};
pub use shielded::{
    HeldSpend, MixedShieldQuote, PendingShield, SHIELDED_ACTIVATION_VERSION, ShieldOutcome,
    ShieldQuote, ShieldRepairCost, ShieldState, ShieldedAccount, ShieldedActivity,
    ShieldedActivityKind, ShieldedActivityStatus, ShieldedAddress, ShieldedDirection,
    ShieldedPendingReason, ShieldedRefusal, ShieldedScanProgress, ShieldedSpendOutcome,
    ShieldedSpendQuote, ShieldedSpendState, ShieldedStatus, ShieldedStoreClosed, ShieldedSyncInfo,
    ShieldedSyncWait, StuckShieldFunding, UnrecordedSpend, UnresolvedSpend,
    UnshieldToPlatformOutcome,
};
pub use signers::{
    CountingFundingSigner, VaultContactCrypto, VaultIdentitySigner, VaultPlatformAddressSigner,
    VaultScanKey,
};
pub use startup::{
    AddressSync, DashPayStatus, DashPaySyncStatus, NoIdentityReason, ProtocolCompatibility,
    QuorumSource, StartupStatus, SyncLoop, SyncLoopStatus, SyncPassReport,
};
pub use startup_status::{DashPayStartup, PlatformCadence, SpvState};
pub use status::PlatformStatus;
pub use unfinished::{
    LockFinish, LockKindId, LockOrigin, RecoverQuote, TransfersReport, UnfinishedLock,
    UnfinishedState, UnfinishedTransfers,
};
