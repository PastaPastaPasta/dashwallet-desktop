import type { BitrefillAccount } from "./generated/BitrefillAccount";
import type { BitrefillMerchant } from "./generated/BitrefillMerchant";
import type { BitrefillMerchantDetails } from "./generated/BitrefillMerchantDetails";
import type { BitrefillOrder } from "./generated/BitrefillOrder";
import type { BitrefillOrderDetails } from "./generated/BitrefillOrderDetails";
import type { BitrefillPurchase } from "./generated/BitrefillPurchase";
import type { CtxAccount } from "./generated/CtxAccount";
import type { CtxMerchant } from "./generated/CtxMerchant";
import type { CtxOrder } from "./generated/CtxOrder";
import type { CtxOrderDetails } from "./generated/CtxOrderDetails";
import type { DexCatalog } from "./generated/DexCatalog";
import type { DexOrder } from "./generated/DexOrder";
import type { DexQuote } from "./generated/DexQuote";
import type { DexQuoteRequest } from "./generated/DexQuoteRequest";
import type { DexRecordSellInput } from "./generated/DexRecordSellInput";
import type { GiftAccount } from "./generated/GiftAccount";
import type { GiftBrand } from "./generated/GiftBrand";
import type { GiftBrandSummary } from "./generated/GiftBrandSummary";
import type { GiftCardProduct } from "./generated/GiftCardProduct";
import type { GiftOrder } from "./generated/GiftOrder";
import type { GiftOrderDetails } from "./generated/GiftOrderDetails";
import type { GiftSignup } from "./generated/GiftSignup";
import type { GiftStoredAccount } from "./generated/GiftStoredAccount";
import type { WalletConnectPairing } from "./generated/WalletConnectPairing";
import type { WalletConnectProposal } from "./generated/WalletConnectProposal";
import type { WalletConnectSession } from "./generated/WalletConnectSession";
import type { WalletConnectStatus } from "./generated/WalletConnectStatus";
// The renderer's view of the engine: dw-app's commands through the generated
// `generated/commands.ts` (`IpcBackend`, api/tauri.ts). Every call maps 1:1 to a dw-app
// command; the screens use this subset, the rest of the facade is in `generated/commands.ts`.
// `kind` says what answers the IPC: dw-app with the real engine, or the fixture backend
// (src/fixture, U-07), which mocks the IPC itself and exists only in fixture builds.

import type { AppError, AppEvent, ErrorCode } from "./generated/commands";
import { ERROR_CODES } from "./generated/commands";
import type { AuthGrant } from "./generated/AuthGrant";
import type { CsvUnitName } from "./generated/CsvUnitName";
import type { HistoryFilterRequest } from "./generated/HistoryFilterRequest";
import type { HistorySortName } from "./generated/HistorySortName";
import type { MoveToCoreOutcome } from "./generated/MoveToCoreOutcome";
import type { PlatformShieldOutcome } from "./generated/PlatformShieldOutcome";
import type { PlatformShieldQuote } from "./generated/PlatformShieldQuote";
import type { MoveToCoreQuote } from "./generated/MoveToCoreQuote";
import type { PlatformReceiveAddress } from "./generated/PlatformReceiveAddress";
import type { PendingPlatformFund } from "./generated/PendingPlatformFund";
import type { PlatformFundOutcome } from "./generated/PlatformFundOutcome";
import type { FundAmount } from "./generated/FundAmount";
import type { PlatformFundQuote } from "./generated/PlatformFundQuote";
import type { PlatformCancelQuote } from "./generated/PlatformCancelQuote";
import type { PlatformSendOutcome } from "./generated/PlatformSendOutcome";
import type { PlatformSendQuote } from "./generated/PlatformSendQuote";
import type { QuickUnlockPolicy } from "./generated/QuickUnlockPolicy";
import type { ChosenNetwork } from "./generated/ChosenNetwork";
import type { NetworkChoiceView } from "./generated/NetworkChoiceView";
import type { NetworkSwitch } from "./generated/NetworkSwitch";
import type { PlatformActivity } from "./generated/PlatformActivity";
import type { PlatformAddressBalance } from "./generated/PlatformAddressBalance";
import type { PlatformAddressRow } from "./generated/PlatformAddressRow";
import type { LockFinish } from "./generated/LockFinish";
import type { LockKind } from "./generated/LockKind";
import type { RecoverQuote } from "./generated/RecoverQuote";
import type { ShieldedActivity } from "./generated/ShieldedActivity";
import type { ShieldedAddress } from "./generated/ShieldedAddress";
import type { ShieldedSpendOutcome } from "./generated/ShieldedSpendOutcome";
import type { ShieldedSpendQuote } from "./generated/ShieldedSpendQuote";
import type { ShieldedStatus } from "./generated/ShieldedStatus";
import type { ShieldedSyncInfo } from "./generated/ShieldedSyncInfo";
import type { ShieldOutcome } from "./generated/ShieldOutcome";
import type { ShieldQuote } from "./generated/ShieldQuote";
import type { UnfinishedTransfers } from "./generated/UnfinishedTransfers";
import type { UpdateStatus } from "./generated/UpdateStatus";
import type { Balances } from "./generated/Balances";
import type { CurrencyRate } from "./generated/CurrencyRate";
import type { RatesSettings } from "./generated/RatesSettings";
import type { RatesView } from "./generated/RatesView";
import type { DisplayUnit } from "./generated/DisplayUnit";
import type { ContactList } from "./generated/ContactList";
import type { ContactPayArgs } from "./generated/ContactPayArgs";
import type { ContactPayOutcomeInfo } from "./generated/ContactPayOutcomeInfo";
import type { ContactPayQuoteInfo } from "./generated/ContactPayQuoteInfo";
import type { ContactQueryArgs } from "./generated/ContactQueryArgs";
import type { CredentialSpec } from "./generated/CredentialSpec";
import type { DashPayStatus } from "./generated/DashPayStatus";
import type { DashPaySyncStatus } from "./generated/DashPaySyncStatus";
import type { QuorumSource } from "./generated/QuorumSource";
import type { EligibilityName } from "./generated/EligibilityName";
import type { ScannedContactInfo } from "./generated/ScannedContactInfo";
import type { ScreenScanMode } from "./generated/ScreenScanMode";
import type { IdentitySummary } from "./generated/IdentitySummary";
import type { LinkRoute } from "./generated/LinkRoute";
import type { StashedLinkInfo } from "./generated/StashedLinkInfo";
import type { InvitationStatus } from "./generated/InvitationStatus";
import type { ConnectChoice } from "./generated/ConnectChoice";
import type { ConnectDone } from "./generated/ConnectDone";
import type { ConnectQuote } from "./generated/ConnectQuote";
import type { ConnectSheet } from "./generated/ConnectSheet";
import type { ConnectedApps } from "./generated/ConnectedApps";
import type { DisconnectDone } from "./generated/DisconnectDone";
import type { DisconnectQuote } from "./generated/DisconnectQuote";
import type { ShellEvent } from "./generated/ShellEvent";
import type { ShellSync } from "./generated/ShellSync";
import type { DispatchStateName } from "./generated/DispatchStateName";
import type { GrantPurposeSpec } from "./generated/GrantPurposeSpec";
import type { HistoryRequest } from "./generated/HistoryRequest";
import type { HistoryRows } from "./generated/HistoryRows";
import type { ImportOptions } from "./generated/ImportOptions";
import type { Lease } from "./generated/Lease";
import type { LockOutcome } from "./generated/LockOutcome";
import type { LockStatus } from "./generated/LockStatus";
import type { MnemonicCheck } from "./generated/MnemonicCheck";
import type { NetworkInfo } from "./generated/NetworkInfo";
import type { OpenedNetwork } from "./generated/OpenedNetwork";
import type { RestoreStatus } from "./generated/RestoreStatus";
import type { RevealedMnemonic } from "./generated/RevealedMnemonic";
import type { SyncStatus } from "./generated/SyncStatus";
import type { TxDetails } from "./generated/TxDetails";
import type { TxNoticeRow } from "./generated/TxNoticeRow";
import type { DroppedNoticeRow } from "./generated/DroppedNoticeRow";
import type { VaultRecovery } from "./generated/VaultRecovery";
import type { WalletSummary } from "./generated/WalletSummary";
import type { AddressClass } from "./generated/AddressClass";
import type { AddressInfo } from "./generated/AddressInfo";
import type { BroadcastOutcome } from "./generated/BroadcastOutcome";
import type { ChangePolicy } from "./generated/ChangePolicy";
import type { CoinJoinLimits } from "./generated/CoinJoinLimits";
import type { CoinJoinSettings } from "./generated/CoinJoinSettings";
import type { CoinJoinStatus } from "./generated/CoinJoinStatus";
import type { MixedCoinsDestination } from "./generated/MixedCoinsDestination";
import type { MixedCoinsSweepPlan } from "./generated/MixedCoinsSweepPlan";
import type { MixedCoinsConsolidationPlan } from "./generated/MixedCoinsConsolidationPlan";
import type { MixedShieldQuote } from "./generated/MixedShieldQuote";
import type { StuckShieldFunding } from "./generated/StuckShieldFunding";
import type { MixedCoinsResend } from "./generated/MixedCoinsResend";
import type { MixedCoinsSweepResult } from "./generated/MixedCoinsSweepResult";
import type { CoinSelectionSummary } from "./generated/CoinSelectionSummary";
import type { CoinSource } from "./generated/CoinSource";
import type { FeeMode } from "./generated/FeeMode";
import type { FeePolicy } from "./generated/FeePolicy";
import type { OutPoint } from "./generated/OutPoint";
import type { PreparedTxHandle } from "./generated/PreparedTxHandle";
import type { QrMatrix } from "./generated/QrMatrix";
import type { ReceiveRequest } from "./generated/ReceiveRequest";
import type { Recipient } from "./generated/Recipient";
import type { TxDetailExtrasInfo } from "./generated/TxDetailExtrasInfo";
import type { TxEstimate } from "./generated/TxEstimate";
import type { Utxo } from "./generated/Utxo";
import type { UtxoFilter } from "./generated/UtxoFilter";
import type { FilePurpose } from "./generated/FilePurpose";
import type { OpenedFile } from "./generated/OpenedFile";
import type { AddressBookEntry } from "./generated/AddressBookEntry";
import type { AddressPurposeName } from "./generated/AddressPurposeName";
import type { ConsoleCommand } from "./generated/ConsoleCommand";
import type { ConsoleOutput } from "./generated/ConsoleOutput";
import type { NodeSummary } from "./generated/NodeSummary";
import type { NodeWarning } from "./generated/NodeWarning";
import type { PeerSummary } from "./generated/PeerSummary";
import type { PsbtAnalysis } from "./generated/PsbtAnalysis";
import type { RegistrationQuote } from "./generated/RegistrationQuote";
import type { RegistrationRequest } from "./generated/RegistrationRequest";
import type { RegistrationStatus } from "./generated/RegistrationStatus";
import type { UsernameCheck } from "./generated/UsernameCheck";
import type { NameAvailability } from "./generated/NameAvailability";
import type { FinishReport } from "./generated/FinishReport";
import type { NameOutcome } from "./generated/NameOutcome";
import type { GovernanceClock } from "./generated/GovernanceClock";
import type { GovernanceInfo } from "./generated/GovernanceInfo";
import type { GovernanceSyncState } from "./generated/GovernanceSyncState";
import type { MyProposal } from "./generated/MyProposal";
import type { ProposalDetail } from "./generated/ProposalDetail";
import type { ProposalDraft } from "./generated/ProposalDraft";
import type { ProposalPreview } from "./generated/ProposalPreview";
import type { ProposalQuery } from "./generated/ProposalQuery";
import type { ProposalRow } from "./generated/ProposalRow";
import type { SuperblockDate } from "./generated/SuperblockDate";
import type { VoteCast } from "./generated/VoteCast";
import type { ContestedNames } from "./generated/ContestedNames";
import type { NameChoice } from "./generated/NameChoice";
import type { NameVoteCast } from "./generated/NameVoteCast";
import type { VoteOutcomeName } from "./generated/VoteOutcomeName";
import type { VotingMasternode } from "./generated/VotingMasternode";
import type { AttachedKeyRoleName } from "./generated/AttachedKeyRoleName";
import type { EvonodeCredits } from "./generated/EvonodeCredits";
import type { KeyCheckName } from "./generated/KeyCheckName";
import type { ListedMasternode } from "./generated/ListedMasternode";
import type { MasternodeDetail } from "./generated/MasternodeDetail";
import type { MasternodeKeyInfo } from "./generated/MasternodeKeyInfo";
import type { MasternodeKeyRoleName } from "./generated/MasternodeKeyRoleName";
import type { MasternodeListState } from "./generated/MasternodeListState";
import type { MasternodeOverview } from "./generated/MasternodeOverview";
import type { MasternodePayout } from "./generated/MasternodePayout";
import type { RevealedMasternodeKey } from "./generated/RevealedMasternodeKey";
import type { DissolvePreview } from "./generated/DissolvePreview";
import type { DissolveRequest } from "./generated/DissolveRequest";
import type { JoinSharedRequest } from "./generated/JoinSharedRequest";
import type { KeyChangeRequest } from "./generated/KeyChangeRequest";
import type { MaintenanceSent } from "./generated/MaintenanceSent";
import type { StandbyVariantName } from "./generated/StandbyVariantName";
import type { SharedCapability } from "./generated/SharedCapability";
import type { SharedImport } from "./generated/SharedImport";
import type { SharedMessage } from "./generated/SharedMessage";
import type { SharedOutcome } from "./generated/SharedOutcome";
import type { SharedSession } from "./generated/SharedSession";
import type { SharedShares } from "./generated/SharedShares";
import type { Standby } from "./generated/Standby";
import type { UnreadableSession } from "./generated/UnreadableSession";
import type { StartSharedRequest } from "./generated/StartSharedRequest";
import type { MnRegistrationPreview } from "./generated/MnRegistrationPreview";
import type { MnRegistrationRequest } from "./generated/MnRegistrationRequest";
import type { MasternodeTypeName } from "./generated/MasternodeTypeName";
import type { ProTxKeys } from "./generated/ProTxKeys";
import type { UntrackOutcome } from "./generated/UntrackOutcome";
import type { ProTxOperation } from "./generated/ProTxOperation";
import type { UpdateRegistrarPreview } from "./generated/UpdateRegistrarPreview";
import type { UpdateRegistrarRequest } from "./generated/UpdateRegistrarRequest";
import type { RescanStart } from "./generated/RescanStart";
import type { RescanStatus } from "./generated/RescanStatus";
import type { WalletHistoryGap } from "./generated/WalletHistoryGap";
import type { VerifyMessageResult } from "./generated/VerifyMessageResult";
import type { AccountXpub } from "./generated/AccountXpub";
import type { BackupFileHeader } from "./generated/BackupFileHeader";
import type { BackupPolicyInfo } from "./generated/BackupPolicyInfo";
import type { BackupSummary } from "./generated/BackupSummary";
import type { AutomaticBackupFailure } from "./generated/AutomaticBackupFailure";
import type { CoreExportFormatName } from "./generated/CoreExportFormatName";
import type { CoreExportReport } from "./generated/CoreExportReport";
import type { CoreImportReport } from "./generated/CoreImportReport";
import type { CoreMnemonicCheck } from "./generated/CoreMnemonicCheck";
import type { KeyMaterialInput } from "./generated/KeyMaterialInput";
import type { UiSettings } from "./generated/UiSettings";
import type { WalletFileInfo } from "./generated/WalletFileInfo";
import type { WalletLoadStatus } from "./generated/WalletLoadStatus";
import type { WatchOnlyOptions } from "./generated/WatchOnlyOptions";
import type { UserHit } from "./generated/UserHit";
import type { ActivityFilterName } from "./generated/ActivityFilterName";
import type { ContactActivityPage } from "./generated/ContactActivityPage";
import type { ContactRecipient } from "./generated/ContactRecipient";
import type { ContactSummaryInfo } from "./generated/ContactSummaryInfo";
import type { FlowKindName } from "./generated/FlowKindName";
import type { PaymentSourceName } from "./generated/PaymentSourceName";
import type { LockResolutionName } from "./generated/LockResolutionName";
import type { ContactDetailInfo } from "./generated/ContactDetailInfo";
import type { ContactRequestOutcome } from "./generated/ContactRequestOutcome";
import type { CostTable } from "./generated/CostTable";
import type { ContestStatus } from "./generated/ContestStatus";
import type { AvatarSizeName } from "./generated/AvatarSizeName";
import type { AvatarThumbnail } from "./generated/AvatarThumbnail";
import type { AvatarCandidateInfo } from "./generated/AvatarCandidateInfo";
import type { AvatarSourceArgs } from "./generated/AvatarSourceArgs";
import type { DashPayProfileLimits } from "./generated/DashPayProfileLimits";
import type { ProfileEditArgs } from "./generated/ProfileEditArgs";
import type { PendingTopUp } from "./generated/PendingTopUp";
import type { StuckTopUpFunding } from "./generated/StuckTopUpFunding";
import type { TopUpOutcome } from "./generated/TopUpOutcome";
import type { TopUpQuote } from "./generated/TopUpQuote";
import type { WithdrawAmount } from "./generated/WithdrawAmount";
import type { Withdrawal } from "./generated/Withdrawal";
import type { WithdrawOutcome } from "./generated/WithdrawOutcome";
import type { WithdrawQuote } from "./generated/WithdrawQuote";
import type { TopUpFromPlatformOutcome } from "./generated/TopUpFromPlatformOutcome";
import type { TopUpFromPlatformQuote } from "./generated/TopUpFromPlatformQuote";
import type { WithdrawToPlatformOutcome } from "./generated/WithdrawToPlatformOutcome";
import type { WithdrawToPlatformQuote } from "./generated/WithdrawToPlatformQuote";
import type { DashPayEventPage } from "./generated/DashPayEventPage";
import type { GrantAction } from "./generated/GrantAction";
import type { GrantRequest } from "./generated/GrantRequest";
import type { PrivateContactDetails } from "./generated/PrivateContactDetails";
import type { PublishStateName } from "./generated/PublishStateName";
import type { FoundIdentity } from "./generated/FoundIdentity";
import type { IdentityDetail } from "./generated/IdentityDetail";
import type { IdentityRefresh } from "./generated/IdentityRefresh";
import type { ProjectLinkName } from "./generated/ProjectLinkName";
import type { ProtocolCompatibility } from "./generated/ProtocolCompatibility";
import type { RecentNotice } from "./generated/RecentNotice";
import type { MarketplaceName } from "./generated/MarketplaceName";
import type { MarketplaceHistoryEvent } from "./generated/MarketplaceHistoryEvent";
import type { TokenBalance } from "./generated/TokenBalance";
import type { TokenHistory } from "./generated/TokenHistory";
import type { TokenInfo } from "./generated/TokenInfo";

export interface Backend {
  readonly kind: "tauri" | "fixture";
  /** Opens the launch network (or returns it when it is already the active one). */
  openNetwork(): Promise<OpenedNetwork>;
  /** The active network, `null` before `openNetwork`; its `restored` is read again from it (storeOpen.ts). */
  activeNetwork(): Promise<NetworkInfo | null>;
  listWallets(): Promise<WalletSummary[]>;
  lockStatus(): Promise<LockStatus>;
  /** The engine's latest notices, oldest first: those sent before the renderer listened too. */
  recentNotices(): Promise<RecentNotice[]>;
  unlock(passphrase: string): Promise<LockStatus>;
  /** dash-qt "Unlock for mixing only" (QT-112). */
  unlockMixingOnly(passphrase: string): Promise<LockStatus>;
  /** Locks the vault; the report says what the lock did to running flows (E0-13 D3). */
  lock(): Promise<LockOutcome>;
  /** The network's last lock report since its session opened, whatever locked it. */
  lastLockReport(): Promise<LockOutcome | null>;
  leases(): Promise<Lease[]>;
  // Onboarding, recovery and the recovery phrase (U-02). Every argument and result that holds a
  // phrase or a passphrase is secret: never cached, logged or kept past its step.
  /** Creates the vault, unlocked; `null` keeps its key in the OS secret store (unencrypted). */
  createVault(passphrase: string | null): Promise<LockStatus>;
  /** A fresh English phrase; nothing is stored. */
  generateMnemonic(wordCount: number): Promise<string>;
  checkMnemonic(phrase: string): Promise<MnemonicCheck>;
  /** Adds the wallet of a phrase; returns its id. */
  importWallet(mnemonic: string, bip39Passphrase: string | null, options: ImportOptions): Promise<string>;
  /** `walletId` is `null` only for `changeCredential` (vault.rs). */
  authorize(purpose: GrantPurposeSpec, walletId: string | null, credential: CredentialSpec): Promise<AuthGrant>;
  /** A grant for the quoted Platform send `operation` alone (its planned debit); `platformSend`
   * refuses any other grant for it. */
  authorizePlatformSend(walletId: string, operation: string, credential: CredentialSpec): Promise<AuthGrant>;
  /** One credential check for several grants, all or none (E0-04: "Accept and pay"). */
  authorizeSet(purposes: GrantPurposeSpec[], walletId: string | null, credential: CredentialSpec): Promise<AuthGrant[]>;
  /** Redeems grants into a flow's lease; returns the lease id a write or a prepare takes. `source`:
   * the payment's, for `acceptAndPay` (`null` is `core`) and `contactPayFromBalance`; else `null`. */
  beginFlow(walletId: string, flow: FlowKindName, grants: string[], source: PaymentSourceName | null): Promise<string>;
  /** Ends a lease (idempotent). */
  endFlow(lease: string): Promise<null>;
  /** Drops a grant before it expires (unknown ids are ignored). */
  revokeGrant(grantId: string): Promise<null>;
  revealMnemonic(walletId: string, grantId: string): Promise<RevealedMnemonic>;
  /** Forgot passphrase (IOS-014): replaces the vault with one holding only `walletId`'s secrets. */
  recoverWithMnemonic(walletId: string, mnemonic: string, bip39Passphrase: string, newPassphrase: string): Promise<VaultRecovery>;
  dispatchStatus(walletId: string, artifact: string): Promise<DispatchStateName | null>;
  balance(walletId: string): Promise<Balances | null>;
  // Lanes E1 and E2's commands; the optional reads answer `null` against a dw-app without them (api/pending.ts).
  /** The network choice (`get_network_choice`, contract §8). */
  networkChoice(): Promise<NetworkChoiceView | null>;
  /** Moves the window to `network` and saves the choice (`switch_network`); a pinned window only
   * saves it. On success the page boots again (network/switch.ts). */
  switchNetwork(network: ChosenNetwork): Promise<NetworkSwitch>;
  /** Where the wallet's shielded account stands (`shielded_status`, contract §2.13). */
  shieldedStatus(walletId: string): Promise<ShieldedStatus | null>;
  /** Where the wallet's Shielded sync stands, read with no read of the note store, so it answers
   * while a pass runs (`shielded_sync_info`): the status bar, Sync progress and Receive. */
  shieldedSyncInfo(walletId: string): Promise<ShieldedSyncInfo | null>;
  /** The account's receive address, for Receive and its QR. */
  shieldedReceiveAddress(walletId: string): Promise<ShieldedAddress>;
  /** Core → Shielded: what `duffs` cost and buy. */
  shieldQuote(walletId: string, amount: FundAmount): Promise<ShieldQuote>;
  shieldFromCore(walletId: string, amount: FundAmount, grant: string, progressId?: number): Promise<ShieldOutcome>;
  /** Applies a pending lock. */
  resumeShield(walletId: string, txid: string, grant: string): Promise<ShieldOutcome>;
  /** The Core → Shielded locks Platform is not known to have applied; `null` while dw-app has no such command. */
  unfinishedTransfers(walletId: string): Promise<UnfinishedTransfers | null>;
  /** Finishes the unfinished transfer of `kind` at `txid`:`vout` under a `platformOp` grant. */
  finishTransfer(walletId: string, kind: LockKind, txid: string, vout: number, grant: string): Promise<LockFinish>;
  /** What a recover of the partly used transfer to Shielded at `txid`:`vout` would move, read from Platform now. */
  recoverTransferQuote(walletId: string, txid: string, vout: number): Promise<RecoverQuote>;
  /** Recovers what is left on it to the wallet's own Platform address, under a grant of exactly the quote's credits. */
  recoverTransfer(walletId: string, txid: string, vout: number, grant: string): Promise<LockFinish>;
  /** Shielded → Shielded; `credits` is a decimal string. */
  shieldedSendQuote(walletId: string, to: string, credits: string): Promise<ShieldedSpendQuote>;
  /** `confirmUnrecorded`: the user confirmed sending from a wallet with a lost-record spend (DEC-1057);
   * without it the engine refuses with `shielded.unrecorded_spend`. */
  shieldedSend(walletId: string, to: string, credits: string, memo: string | null, grant: string, confirmUnrecorded: boolean): Promise<ShieldedSpendOutcome>;
  /** Shielded → Core; `to` null: the wallet's next receive address. */
  unshieldQuote(walletId: string, credits: string, to: string | null): Promise<ShieldedSpendQuote>;
  unshieldToCore(walletId: string, credits: string, to: string | null, grant: string, confirmUnrecorded: boolean, progressId?: number): Promise<ShieldedSpendOutcome>;
  /** Shielded → one of the wallet's own Platform addresses; `to` null: its receive address. Off on
   * mainnet (`platform.feature_off`). */
  unshieldToPlatformQuote(walletId: string, credits: string, to: string | null): Promise<ShieldedSpendQuote>;
  unshieldToPlatform(walletId: string, credits: string, to: string | null, grant: string, confirmUnrecorded: boolean, progressId?: number): Promise<ShieldedSpendOutcome>;
  /** The account's activity, pending first (`offset`, `limit` ≤ 500). */
  shieldedHistory(walletId: string, offset: number, limit: number): Promise<ShieldedActivity[] | null>;
  /** The wallet's Platform addresses (`platform_addresses`, contract §2.12). */
  platformAddresses(walletId: string): Promise<PlatformAddressBalance | null>;
  /** Their activity, the newest first (`platform_activity`). */
  platformActivity(walletId: string): Promise<PlatformActivity[] | null>;
  /** What "Move to Dash wallet" takes and pays out (`platform_move_to_core_quote`). */
  platformMoveToCoreQuote(walletId: string, amount: WithdrawAmount): Promise<MoveToCoreQuote>;
  /** Moves the Platform addresses' credits to `to`, one of the wallet's own receive addresses (the
   * quote's), under `grant`; `exitOf` is the quote's, the held record this move is the exit of. */
  platformMoveToCore(walletId: string, amount: WithdrawAmount, to: string, exitOf: string | null, grant: string, progressId?: number): Promise<MoveToCoreOutcome>;
  /** C-routes C1a: what moving `amount` of the Platform addresses' credits into Shielded in one step takes; `all` keeps the fee reserve on the first input. */
  platformShieldQuote(walletId: string, amount: WithdrawAmount): Promise<PlatformShieldQuote>;
  /** Moves `amount` of the Platform addresses' credits into the wallet's own shielded account under the quote's `platformOp` grant. */
  platformShield(walletId: string, amount: WithdrawAmount, grant: string): Promise<PlatformShieldOutcome>;
  /** Reads the Platform addresses from the network now (`platform_addresses_sync`). */
  platformAddressesSync(walletId: string): Promise<PlatformAddressBalance>;
  /** The payment account's lowest unused Platform address (`platform_receive_address`), bech32m. */
  platformReceiveAddress(walletId: string): Promise<PlatformReceiveAddress>;
  /** What sending `amount` to the Platform address `to` takes (`platform_send_quote`); `retryOf`: the
   * send this retries ("Retry this payment"), else `null`. */
  platformSendQuote(walletId: string, to: string, amount: WithdrawAmount, retryOf: string | null): Promise<PlatformSendQuote>;
  /** Sends the quoted `operation` (single use) from the Platform addresses under a fresh `platformOp` `grant` (`platform_send`). */
  platformSend(walletId: string, operation: string, grant: string): Promise<PlatformSendOutcome>;
  /** What cancelling the held move or contact payment `of` takes (`platform_cancel_quote`): its inputs,
   * at its nonces and amount, to one of the wallet's own Platform addresses. */
  platformCancelQuote(walletId: string, of: string): Promise<PlatformCancelQuote>;
  /** Cancels the held move or contact payment `of` to `to` (the quote's own Platform address) under a
   * `platformOp` `grant` (`platform_cancel`); only one of the two goes through. */
  platformCancel(walletId: string, of: string, to: string, grant: string): Promise<PlatformSendOutcome>;
  /** What "Add from Dash wallet" of `duffs` costs and adds (`platform_fund_quote`). */
  platformFundQuote(walletId: string, amount: FundAmount): Promise<PlatformFundQuote>;
  /** Locks `duffs` of the Dash wallet and funds the wallet's Platform receive address under `grant` (`platform_fund`). */
  platformFund(walletId: string, amount: FundAmount, grant: string, progressId?: number): Promise<PlatformFundOutcome>;
  /** The locks not yet applied (`pending_platform_funds`); `null` while dw-app has no such command. */
  pendingPlatformFunds(walletId: string): Promise<PendingPlatformFund[] | null>;
  /** Applies a pending lock (`resume_platform_fund`). */
  resumePlatformFund(walletId: string, txid: string, grant: string, progressId?: number): Promise<PlatformFundOutcome>;
  syncStatus(): Promise<SyncStatus>;
  /** Height up to which this wallet's compact filters were scanned; `null` when it has no scan state. */
  walletScanHeight(walletId: string): Promise<number | null>;
  historyPage(walletId: string, request: HistoryRequest): Promise<HistoryRows>;
  /** dash-qt's CSV of the history `filter` and `sort` select (every field quoted, `\n` ends);
   * `typeNames` empty: dash-qt's English type names. */
  exportHistoryCsv(walletId: string, filter: HistoryFilterRequest, sort: HistorySortName, unit: CsvUnitName, typeNames: string[], utcOffsetSecs: number): Promise<string>;
  /** Notification rows for the transactions a `newTransactions` event names (unknown txids are skipped). */
  txNotices(walletId: string, txids: string[]): Promise<TxNoticeRow[]>;
  /** The notices of payments DashPay Desktop dropped because the Dash they used came from a transaction
   * that was never valid: once their coins are back, until dismissed. */
  droppedNotices(walletId: string): Promise<DroppedNoticeRow[]>;
  dismissDroppedNotices(walletId: string, txids: string[]): Promise<null>;
  txDetail(walletId: string, txid: string): Promise<TxDetails>;
  /** Which actions the detail sheet offers (Abandon, Resend). */
  txDetailExtras(walletId: string, txid: string): Promise<TxDetailExtrasInfo>;
  /** Sets (or, with `null`, clears) a transaction's label. */
  setTxLabel(walletId: string, txid: string, label: string | null): Promise<null>;
  abandonTransaction(walletId: string, txid: string): Promise<null>;
  resendTransaction(walletId: string, txid: string): Promise<null>;
  /** Opens this transaction on Insight in the system browser. The app picks the network. */
  openTxInExplorer(txid: string): Promise<null>;
  /** Opens the GitHub releases page in the system browser. */
  openReleasesPage(): Promise<null>;
  /** Opens a project page from Settings ▸ About; the URL is fixed in Rust. */
  openProjectLink(link: ProjectLinkName): Promise<null>;
  /** The network's observed Platform protocol version and the version this build supports. */
  protocolCompatibility(): Promise<ProtocolCompatibility>;
  // Receive (U-03 D11).
  currentReceiveAddress(walletId: string): Promise<AddressInfo>;
  nextReceiveAddress(walletId: string, label: string | null): Promise<AddressInfo>;
  createReceiveRequest(walletId: string, amount: number | null, label: string | null, message: string | null, includeUsername: boolean | null): Promise<ReceiveRequest>;
  receiveRequests(walletId: string): Promise<ReceiveRequest[]>;
  deleteReceiveRequest(walletId: string, requestId: number): Promise<null>;
  /** The wallet's DashPay username for the Receive QR (DP3-03); `null` without one. */
  receiveUsername(walletId: string): Promise<string | null>;
  /** "Include my username in payment requests" (DP3-03b); off, the username above is `null`
   * and requests carry none. */
  usernameInRequests(walletId: string): Promise<boolean>;
  setUsernameInRequests(walletId: string, on: boolean): Promise<null>;
  /** dash-qt's payment URI, with `user=` last when `user` is set (DP3-03, IOS-055). */
  buildPaymentUri(address: string, amount: number | null, label: string | null, message: string | null, user: string | null): Promise<string>;
  qrMatrix(text: string): Promise<QrMatrix>;
  // Send (U-03 D2, E0-13 D8): a draft and its prepared transactions are handles.
  classifyAddress(network: string, text: string): Promise<AddressClass>;
  /** dw-units' parser for an amount the user typed in `unit`; `null` when it is not one. */
  parseAmount(text: string, unit: DisplayUnit): Promise<number | null>;
  newTxDraft(walletId: string): Promise<number>;
  closeDraft(draft: number): Promise<boolean>;
  draftSetRecipients(draft: number, recipients: Recipient[]): Promise<null>;
  /** A DashPay contact as the only recipient (DP3-01): its address is reserved at prepare. */
  draftSetContactRecipient(draft: number, recipient: ContactRecipient): Promise<null>;
  draftSetSource(draft: number, source: CoinSource): Promise<null>;
  draftSetFee(draft: number, fee: FeeMode): Promise<null>;
  draftSetChange(draft: number, change: ChangePolicy): Promise<null>;
  draftEstimate(draft: number): Promise<TxEstimate>;
  draftPrepare(draft: number, grantId: string): Promise<PreparedTxHandle>;
  giftCardAccount(walletId: string): Promise<GiftAccount>;
  giftCardAccounts(walletId: string): Promise<GiftStoredAccount[]>;
  giftCardSignup(walletId: string, info: GiftSignup, termsAccepted: boolean): Promise<GiftAccount>;
  giftCardOpenTerms(): Promise<null>;
  giftCardVerifyEmail(walletId: string, code: string): Promise<GiftAccount>;
  giftCardSignIn(walletId: string, account: string | null): Promise<GiftAccount>;
  giftCardSignOut(walletId: string): Promise<GiftAccount>;
  giftCardBrands(walletId: string): Promise<GiftBrand[]>;
  giftCardCatalog(walletId: string): Promise<GiftBrandSummary[]>;
  giftCardLogo(walletId: string, brand: string): Promise<string | null>;
  giftCardProducts(walletId: string, brand: string): Promise<GiftCardProduct[]>;
  giftCardOrders(walletId: string): Promise<GiftOrder[]>;
  giftCardCreateOrder(walletId: string, brand: string, productId: number, cents: number): Promise<GiftOrder>;
  giftCardDeleteOrder(walletId: string, orderId: string): Promise<null>;
  giftCardDetails(walletId: string, orderId: string): Promise<GiftOrderDetails>;
  giftCardResend(walletId: string, orderId: string): Promise<null>;
  giftCardOpenClaim(walletId: string, orderId: string, card: number, host: string): Promise<null>;
  giftCardDraft(walletId: string, orderId: string): Promise<number>;
  giftCardBroadcast(orderId: string, draft: number, prepared: number): Promise<BroadcastOutcome>;
  ctxGiftCardLogin(email: string): Promise<null>;
  ctxGiftCardVerify(walletId: string, email: string, code: string): Promise<CtxAccount>;
  ctxGiftCardAccount(walletId: string): Promise<CtxAccount>;
  ctxGiftCardSignIn(walletId: string): Promise<CtxAccount>;
  ctxGiftCardSignOut(walletId: string): Promise<CtxAccount>;
  ctxGiftCardMerchants(): Promise<CtxMerchant[]>;
  ctxGiftCardLogo(merchantId: string): Promise<string | null>;
  ctxGiftCardMerchant(walletId: string, merchantId: string): Promise<CtxMerchant>;
  ctxGiftCardOpenClaim(walletId: string, orderId: string, host: string): Promise<null>;
  ctxGiftCardPurchase(walletId: string, merchantId: string, cents: number): Promise<CtxOrder>;
  ctxGiftCardDeleteOrder(walletId: string, orderId: string): Promise<null>;
  ctxGiftCardDetails(walletId: string, orderId: string): Promise<CtxOrderDetails>;
  ctxGiftCardOrders(walletId: string): Promise<CtxOrder[]>;
  ctxGiftCardDraft(walletId: string, orderId: string): Promise<number>;
  ctxGiftCardBroadcast(orderId: string, draft: number, prepared: number): Promise<BroadcastOutcome>;
  bitrefillGiftCardAccount(walletId: string): Promise<BitrefillAccount>;
  bitrefillGiftCardResume(walletId: string): Promise<BitrefillAccount>;
  bitrefillGiftCardSignIn(walletId: string): Promise<BitrefillAccount>;
  bitrefillGiftCardCancelSignIn(walletId: string): Promise<null>;
  bitrefillGiftCardSignOut(walletId: string): Promise<BitrefillAccount>;
  bitrefillGiftCardMerchants(walletId: string, country: string): Promise<BitrefillMerchant[]>;
  bitrefillGiftCardLogo(merchantId: string): Promise<string | null>;
  bitrefillGiftCardMerchant(walletId: string, merchantId: string, currency: string): Promise<BitrefillMerchantDetails>;
  bitrefillGiftCardPurchase(walletId: string, purchase: BitrefillPurchase): Promise<BitrefillOrder>;
  bitrefillGiftCardOrders(walletId: string): Promise<BitrefillOrder[]>;
  bitrefillGiftCardDetails(walletId: string, orderId: string): Promise<BitrefillOrderDetails>;
  bitrefillGiftCardDeleteOrder(walletId: string, orderId: string): Promise<null>;
  bitrefillGiftCardOpenClaim(walletId: string, orderId: string, card: number, host: string): Promise<null>;
  bitrefillGiftCardDraft(walletId: string, orderId: string): Promise<number>;
  bitrefillGiftCardBroadcast(orderId: string, draft: number, prepared: number): Promise<BroadcastOutcome>;
  dexAssets(walletId: string): Promise<DexCatalog>;
  dexQuote(walletId: string, request: DexQuoteRequest): Promise<DexQuote>;
  dexOrders(walletId: string): Promise<DexOrder[]>;
  dexRefreshOrder(walletId: string, orderId: string): Promise<DexOrder>;
  dexPrepareSellDraft(walletId: string, depositAddress: string, amountDuffs: number, memo: string | null, expiresAt: number): Promise<number>;
  /** Broadcasts a Sell deposit draft: at most one transaction per reviewed quote. */
  dexSellBroadcast(draft: number, prepared: number): Promise<BroadcastOutcome>;
  dexRecordSellOrder(walletId: string, input: DexRecordSellInput): Promise<DexOrder>;
  dexOpenExplorer(url: string): Promise<null>;
  draftBroadcast(draft: number, prepared: number): Promise<BroadcastOutcome>;
  draftAbandon(draft: number, prepared: number): Promise<null>;
  maxSpendable(walletId: string, source: CoinSource, fee: FeeMode): Promise<number>;
  feePolicy(): Promise<FeePolicy>;
  utxos(walletId: string, filter: UtxoFilter): Promise<Utxo[]>;
  coinSelectionSummary(walletId: string, outpoints: OutPoint[], payAmounts: number[], fee: FeeMode): Promise<CoinSelectionSummary>;
  /** "Ask for my passphrase for every payment". Off is the post-unlock signing window. */
  paymentAuthentication(): Promise<boolean>;
  /** The spend limit and whether the post-unlock signing window is open. */
  quickUnlockPolicy(): Promise<QuickUnlockPolicy>;
  /** Sets the spend limit the signing window and quick unlock share. Needs a `changeCredential` grant. */
  setQuickUnlockSpendLimit(grantId: string, spendLimitDuffs: number): Promise<QuickUnlockPolicy>;
  // Settings (U-04). Passphrases and key material are secret, as in onboarding.
  /** The display settings in the data root (U-04 D2); the defaults when there is no file. */
  uiSettings(): Promise<UiSettings>;
  /** Saves them; dw-app also sets the window's theme unless `--theme` was given (D3). */
  setUiSettings(settings: UiSettings): Promise<UiSettings>;
  // Updates (PK-03): each step on the user's request; `updateStatus` fetches nothing.
  updateStatus(): Promise<UpdateStatus>;
  /** Reads the stable feed once. */
  checkForUpdate(): Promise<UpdateStatus>;
  /** Downloads, verifies and installs `version`, the one on offer. On Windows the app closes. */
  installUpdate(version: string): Promise<UpdateStatus>;
  /** Quits through the normal exit path and starts the installed update. */
  restartToUpdate(): Promise<null>;
  /** Quits through the normal exit path (`quit_app`), from a screen shown instead of the wallet. */
  quitApp(): Promise<null>;
  /** Quits through the normal exit path and starts again (`restart_app`): the open runs anew. */
  restartApp(): Promise<null>;
  // The restore of the wallet data from before the upgrade (DTO contract v3), for the window's network.
  // Each runs before the network opens; none restores in this process.
  /** Whether a verified snapshot is there to restore (`restore_available`); `null` when dw-app has no such command. */
  restoreAvailable(): Promise<boolean | null>;
  /** Asks for the restore at the next start (`request_restore`); a restart runs it. */
  requestRestore(): Promise<null>;
  /** The foreign screen's Keep the current files (`keep_current_files`); the open is then tried again. */
  keepCurrentFiles(): Promise<unknown>;
  /** The couldn't-start screen's Cancel restore (`cancel_restore`): drops the request; the open is then tried again. */
  cancelRestore(): Promise<null>;
  /** What RESTORED still waits for (`restore_status`); `null` while it isn't set. */
  restoreStatus(): Promise<RestoreStatus | null>;
  /** Try again (`restore_retry`): the engine checks what RESTORED waits for again now. */
  restoreRetry(): Promise<null>;
  /** Finish without Dash Platform (`finish_without_platform`): closes the network unless busy
   * (`app.network_busy`, nothing changed) and opens it without Platform for this session. If that open
   * fails it opens as usual: `app.network_switch_failed` with `rolledBack`. Nothing unless Platform's
   * first check is what RESTORED waits for. */
  finishWithoutPlatform(): Promise<OpenedNetwork>;
  /** A damaged store's Set up from recovery phrase (`recover_in_fresh_folder`): the window's network moves to a
   * new folder, the refused one left as it is; a restart then opens it. */
  recoverInFreshFolder(network?: ChosenNetwork | null): Promise<null>;
  /** Opens the page of the release on offer, on this repository. */
  openUpdateNotes(): Promise<null>;
  // Prices (MP-01, rates-engine): the app's, not a network's. A `rates` event makes them stale.
  ratesStatus(): Promise<RatesView>;
  ratesCurrencies(): Promise<CurrencyRate[]>;
  setRatesSettings(settings: RatesSettings): Promise<RatesView>;
  /** "Update now": `rates.off` while no request may be made, `rates.throttled` within 30 s. */
  refreshRates(): Promise<RatesView>;
  /** Encrypts an unencrypted vault with a `changeCredential` grant; the vault ends locked. */
  encryptVault(newPassphrase: string, grantId: string): Promise<LockStatus>;
  changePassphrase(oldPassphrase: string, newPassphrase: string): Promise<LockStatus>;
  setPaymentAuthentication(on: boolean, grantId: string): Promise<null>;
  /** Deletes the vault and every secret in it (IOS-109); the wallets must be removed first. */
  destroyVault(credential: CredentialSpec): Promise<LockStatus>;
  /** Every registered wallet, open or closed (QT-101). */
  walletLoadStates(): Promise<WalletLoadStatus[]>;
  loadWallet(walletId: string): Promise<null>;
  unloadWallet(walletId: string): Promise<null>;
  setLoadOnStartup(walletId: string, loadOnStartup: boolean): Promise<null>;
  renameWallet(walletId: string, name: string): Promise<null>;
  /** Deletes a wallet and its data with a `wipe` grant (IOS-110). */
  removeWallet(walletId: string, grantId: string): Promise<null>;
  importWatchOnly(xpub: string, options: WatchOnlyOptions): Promise<string>;
  accountXpub(walletId: string, account: number): Promise<AccountXpub>;
  backupWallet(walletId: string, destPath: string, backupPassphrase: string | null): Promise<BackupSummary>;
  /** Restores the wallets of a `.dwbackup`; returns their ids. */
  restoreBackup(path: string, passphrase: string | null): Promise<string[]>;
  automaticBackups(walletId: string | null): Promise<BackupSummary[]>;
  /** Wallets whose latest automatic backup failed, and when. */
  automaticBackupFailures(): Promise<AutomaticBackupFailure[]>;
  backupDirectory(): Promise<string>;
  /** Shows the automatic-backup folder in the system file manager. */
  openBackupDirectory(): Promise<null>;
  backupPolicy(): Promise<BackupPolicyInfo>;
  setBackupPolicy(keep: number): Promise<BackupPolicyInfo>;
  readBackupHeader(path: string): Promise<BackupFileHeader>;
  /** What a file is, from its content (QT-106, QT-107). */
  inspectWalletFile(path: string): Promise<WalletFileInfo>;
  importDumpWallet(path: string, options: ImportOptions): Promise<CoreImportReport>;
  importWalletDat(path: string, walletPassphrase: string | null, options: ImportOptions): Promise<CoreImportReport>;
  importKeyMaterial(material: KeyMaterialInput, options: ImportOptions): Promise<CoreImportReport>;
  coreMnemonicCompatibility(walletId: string): Promise<CoreMnemonicCheck>;
  /** Writes the wallet's keys for Dash Core with a `revealSecret` grant (QT-109). */
  exportForCore(walletId: string, format: CoreExportFormatName, destPath: string, grantId: string): Promise<CoreExportReport>;
  /** Whether the wallet's own unconfirmed change is spendable (QT-065). */
  spendUnconfirmedChange(): Promise<boolean>;
  setSpendUnconfirmedChange(on: boolean): Promise<null>;
  /** Hides received coins at or under this many duffs; `null`: off (QT-138). */
  dustProtection(): Promise<number | null>;
  setDustProtection(threshold: number | null): Promise<null>;
  nodeInfo(): Promise<NodeSummary>;
  // CoinJoin (U-06): the network's options, and mixing per wallet.
  coinjoinLimits(): Promise<CoinJoinLimits>;
  coinjoinSettings(): Promise<CoinJoinSettings>;
  /** Applies them live and stores them for the network; `enabled: false` stops every wallet. */
  setCoinjoinSettings(settings: CoinJoinSettings): Promise<null>;
  /** Mix an amount's target for `walletId`; `coinjoin.mixing_active` while another wallet mixes. */
  setMixingTarget(walletId: string, targetAmountDash: number): Promise<null>;
  coinjoinStatus(walletId: string): Promise<CoinJoinStatus>;
  startMixing(walletId: string): Promise<null>;
  stopMixing(walletId: string): Promise<null>;
  /** "Move mixed coins" (IOS-057): the CoinJoin account's chunks and mixed split; refused while mixing. */
  mixedCoinsSweepPlan(walletId: string, destination: MixedCoinsDestination): Promise<MixedCoinsSweepPlan>;
  /** Runs the confirmed plan (`quoteId`); `coinjoin.plan_changed` when its coins changed. */
  moveMixedCoins(walletId: string, destination: MixedCoinsDestination, quoteId: string, grantId: string): Promise<MixedCoinsSweepResult>;
  /** Quotes a fee-bearing self-payment for inputs held from a coordinator. */
  returnFromMixingPlan(walletId: string): Promise<MixedCoinsSweepPlan>;
  /** Runs the user-approved Return to Core self-payment. */
  returnFromMixing(walletId: string, quoteId: string, grantId: string): Promise<MixedCoinsSweepResult>;
  /** "Try again" on a chunk of unknown outcome: its recorded bytes again, never a new signature. */
  resendMixedCoins(walletId: string, txid: string | null): Promise<MixedCoinsResend[]>;
  /** The consolidation round before a move to Shielded of more coins than one lock takes (50). */
  mixedCoinsConsolidationPlan(walletId: string): Promise<MixedCoinsConsolidationPlan>;
  /** Runs the confirmed round (`quoteId`): each transaction pays a fresh address of the CoinJoin account. */
  consolidateMixedCoins(walletId: string, quoteId: string, grantId: string): Promise<MixedCoinsSweepResult>;
  /** "Move mixed coins" to Shielded: every coin of the CoinJoin account in one asset lock. */
  shieldMixedQuote(walletId: string): Promise<MixedShieldQuote>;
  /** Runs it under a `spend` grant of the quote's `totalDuffs`; pending and finished as any shield. */
  shieldMixedCoins(walletId: string, grant: string): Promise<ShieldOutcome>;
  /** The moves into Shielded whose payment may have been sent, each with Repair's price
   * (`resolveStuckFunding` with its `step` settles it). */
  stuckShieldFundings(walletId: string): Promise<StuckShieldFunding[]>;
  dashpayStatus(walletId: string): Promise<DashPayStatus>;
  identities(walletId: string): Promise<IdentitySummary[]>;
  dashpayUnreadCount(walletId: string, identity: string): Promise<number>;
  dashpayContacts(walletId: string, identity: string, query: ContactQueryArgs): Promise<ContactList>;
  /** Contacts waiting for an unlock to finish their crypto (DP2-07 D8). */
  dashpayPendingSetupCount(walletId: string): Promise<number>;
  /** Asks for a DashPay pass now, in the background (Contacts opened). */
  dashpaySyncSoon(): Promise<null>;
  /** Tools ▸ Information's DashPay card (DP6-03): the bring-up, the last pass, the loops, the quorum source. */
  dashpaySyncStatus(walletId: string): Promise<DashPaySyncStatus>;
  /** Where Platform proofs get their quorum keys, without a wallet (DP6-03). */
  quorumSource(): Promise<QuorumSource>;
  /** The developer toggle: quorum keys from the trusted service only (DP6-03 D5). */
  trustedQuorumsOnly(): Promise<boolean>;
  /** DPNS usernames starting with `prefix` (DP2-03). */
  searchUsers(walletId: string, prefix: string, limit: number): Promise<UserHit[]>;
  // Username marketplace (browse).
  /** DPNS names with sale state, ordered by normalized label. Empty prefix browses alphabetically. */
  searchMarketplaceNames(walletId: string, prefix: string, limit: number, startAfter: string | null): Promise<MarketplaceName[]>;
  /** The marketplace state of a single DPNS name. */
  marketplaceNameState(walletId: string, name: string): Promise<MarketplaceName | null>;
  /** The trade history of a DPNS name. */
  marketplaceNameHistory(walletId: string, name: string): Promise<MarketplaceHistoryEvent[]>;
  // Username marketplace (write).
  /** List a DPNS name for sale at `price` credits (decimal string). */
  marketplaceSetPrice(walletId: string, identity: string, name: string, price: string, grant: string): Promise<MarketplaceName>;
  /** Remove a DPNS name from sale. */
  marketplaceDelist(walletId: string, identity: string, name: string, grant: string): Promise<MarketplaceName>;
  /** Purchase a DPNS name at `expectedPrice` credits (decimal string). */
  marketplacePurchase(walletId: string, identity: string, name: string, expectedPrice: string, grant: string): Promise<MarketplaceName>;
  /** Transfer a DPNS name to another identity. */
  marketplaceTransfer(walletId: string, identity: string, name: string, recipient: string, grant: string): Promise<MarketplaceName>;
  // Platform tokens (read-only): the wallet's list with proved balances, and a token's transfers.
  /** Each token on the wallet's list with `identity`'s proved balance (`null` when unproved). */
  tokenBalances(walletId: string, identity: string): Promise<TokenBalance[]>;
  /** `identity`'s transfers of `token`, newest first. */
  tokenHistory(walletId: string, identity: string, token: string): Promise<TokenHistory>;
  /** Adds a token by id once Platform proves it exists. */
  tokenAdd(walletId: string, token: string): Promise<TokenInfo>;
  /** Removes a token the user added. */
  tokenRemove(walletId: string, token: string): Promise<null>;
  // The contact pane and the bell (DP2-09).
  dashpayContact(walletId: string, identity: string, contact: string): Promise<ContactDetailInfo | null>;
  contactActivity(walletId: string, identity: string, contact: string, cursor: string | null, filter: ActivityFilterName): Promise<ContactActivityPage>;
  // Pay ▸ To a contact (DP3-06).
  /** The frequent strip (DP3-02): most paid, then most paying, in the last 90 days. */
  frequentContacts(walletId: string, identity: string, limit: number): Promise<ContactSummaryInfo[]>;
  /** Looks for the locked payment's outcome; `sent` and `notSent` clear the lock (DP3-01). */
  resolveContactPaymentLock(walletId: string, identity: string, contact: string): Promise<LockResolutionName>;
  /** What paying `credits` from the Shielded or Platform balance takes and pays (C-funding D-C5). */
  contactPayQuote(walletId: string, identity: string, contact: string, credits: string, source: PaymentSourceName): Promise<ContactPayQuoteInfo>;
  /** Pays from that balance under a `platformOp` grant the quote sized. */
  contactPay(walletId: string, identity: string, contact: string, payment: ContactPayArgs, grant: string): Promise<ContactPayOutcomeInfo>;
  /** The caps of the `platformOp` grant a DashPay write needs. */
  grantRequest(walletId: string, identity: string, action: GrantAction): Promise<GrantRequest>;
  creditsCostTable(walletId: string): Promise<CostTable>;
  // Add Contact (DP2-08).
  dashpayEligibility(walletId: string, identity: string, contact: string): Promise<EligibilityName>;
  /** `scan` is `dashpayVerifyScanned`'s claim id when the request answers an auto-accept code. */
  dashpaySendRequest(walletId: string, identity: string, to: string, scan: string | null, grant: string): Promise<ContactRequestOutcome>;
  dashpayMyUserLink(walletId: string, identity: string): Promise<string>;
  /** `text` may carry a bearer key: never in a query key, the store or a log. */
  dashpayVerifyScanned(walletId: string, text: string): Promise<ScannedContactInfo>;
  screenScanMode(): Promise<ScreenScanMode>;
  /** The QR texts of an image the open dialog chose; `null` when cancelled. */
  scanQrFile(): Promise<string[] | null>;
  /** The QR texts of an image (base64). */
  scanQrImage(data: string): Promise<string[]>;
  /** The QR texts of a screen region the user picks; `null` when cancelled. */
  scanQrScreen(): Promise<string[] | null>;
  cancelScreenScan(): Promise<null>;
  dashpayAcceptRequest(walletId: string, identity: string, from: string, grant: string): Promise<ContactRequestOutcome>;
  dashpayIgnoreContact(walletId: string, identity: string, contact: string): Promise<null>;
  dashpayUnignoreContact(walletId: string, identity: string, contact: string): Promise<null>;
  dashpaySetPrivateDetails(walletId: string, identity: string, contact: string, details: PrivateContactDetails, grant: string | null): Promise<PublishStateName>;
  dashpayEnableKeys(walletId: string, identity: string, grant: string): Promise<null>;
  dashpayEvents(walletId: string, identity: string, cursor: number | null, limit: number): Promise<DashPayEventPage>;
  dashpayMarkRead(walletId: string, identity: string, upTo: number): Promise<null>;
  /** The queued deep links, routed for `network` (U-01). */
  takeLinks(network: string): Promise<LinkRoute[]>;
  /** Where `text` leads (File ▸ Open URI…). */
  routeLink(network: string, text: string): Promise<LinkRoute>;
  /** The link stash (DP5-01): what waits, without its text; open one (a payment or contact
   * link once, `null` when gone); dismiss one. */
  stashedLinks(): Promise<StashedLinkInfo[]>;
  openStashedLink(linkId: string): Promise<LinkRoute | null>;
  dismissStashedLink(linkId: string): Promise<null>;
  /** DP5-02: an invitation's status by its stash id; Join's paste stashes one (DP5-03 D14). */
  invitationStatus(linkId: string): Promise<InvitationStatus>;
  stashInvitation(link: string): Promise<string>;
  /** "Sign in to an app" (App Connect): every call names the request by its inbox id; the request
   * and its return link stay in dw-app, which opens the return link itself. */
  appConnectSheet(walletId: string, linkId: string): Promise<ConnectSheet>;
  appConnectQuote(walletId: string, linkId: string, choice: ConnectChoice): Promise<ConnectQuote>;
  appConnectApprove(walletId: string, linkId: string, choice: ConnectChoice, grant: string): Promise<ConnectDone>;
  appConnectRetrySend(walletId: string, linkId: string): Promise<ConnectDone>;
  appConnectDeny(linkId: string): Promise<null>;
  appConnectReturn(linkId: string): Promise<null>;
  appConnectDismiss(linkId: string): Promise<null>;
  appConnectList(walletId: string, identity: string): Promise<ConnectedApps>;
  appConnectDisconnectQuote(walletId: string, identity: string, request: string): Promise<DisconnectQuote>;
  appConnectDisconnect(walletId: string, identity: string, request: string, grant: string): Promise<DisconnectDone>;
  /** What the native menus and the tray mirror. */
  shellSync(sync: ShellSync): Promise<null>;
  // Tools (U-05); `nodeInfo` above.
  warnings(): Promise<NodeWarning[]>;
  consoleCommands(): Promise<ConsoleCommand[]>;
  /** The line with sensitive arguments replaced by `(…)`; `console.parse_error` when it does not parse. */
  consoleRedact(line: string): Promise<string>;
  consoleExecute(walletId: string | null, line: string, grantId: string | null): Promise<ConsoleOutput>;
  peers(): Promise<PeerSummary[]>;
  /** Drops every connection and dials again. */
  rotatePeers(): Promise<null>;
  rescan(from: RescanStart): Promise<null>;
  rescanProgress(): Promise<RescanStatus | null>;
  cancelRescan(): Promise<boolean>;
  stopSpv(): Promise<null>;
  startSpv(): Promise<null>;
  /** Deletes the headers and filters; SPV must be stopped (`spv_running`). */
  resetChainData(): Promise<null>;
  /** Open wallets whose history starts before the stored block data; `null`: none, or no data yet. */
  historyGap(): Promise<WalletHistoryGap | null>;
  setBirthHeight(walletId: string, height: number): Promise<null>;
  /** Abandons the unconfirmed transactions that aren't InstantSend-locked (`null`: every wallet) and
   * schedules a rescan; returns how many. */
  dropUnconfirmed(walletId: string | null): Promise<number>;
  registrations(walletId: string): Promise<RegistrationStatus[]>;
  /** The costs of registering `request` (DP1-02); local for a non-contested name. */
  registrationQuote(walletId: string, request: RegistrationRequest): Promise<RegistrationQuote>;
  registrationResumeGrant(walletId: string, draft: string): Promise<GrantRequest>;
  resolveStuckFunding(walletId: string, step: string, grant: string): Promise<BroadcastOutcome>;
  // The registration wizard (DP1-09).
  /** The label's rule checklist; offline, needs no wallet. */
  checkUsername(label: string): Promise<UsernameCheck>;
  /** The label's checklist verdict, then the network's. */
  nameAvailability(walletId: string, label: string): Promise<NameAvailability>;
  /** Starts a registration under `grant`; the draft id. Progress is `registrations`. */
  startRegistration(walletId: string, request: RegistrationRequest, grant: string): Promise<string>;
  /** `startRegistration` past the earlier registrations `past` whose funding is unknown, once the
   * user confirmed the wedge copy (m4 §2.2 "In progress"). */
  startRegistrationPastUnknownFunding(walletId: string, request: RegistrationRequest, grant: string, past: string[]): Promise<string>;
  /** `grant` is needed exactly when the row waits `unlock` or `authorize`. */
  resumeRegistration(walletId: string, draft: string, grant: string | null): Promise<null>;
  discardRegistration(walletId: string, draft: string): Promise<null>;
  /** Tools ▸ Repair "Finish transfers". */
  finishAssetLocks(walletId: string, grant: string): Promise<FinishReport>;
  /** A name for `identity`, paid from its credits. */
  registerName(walletId: string, identity: string, label: string, grant: string): Promise<NameOutcome>;
  // My Profile and the top-up (DP1-10).
  /** Asks Platform for the identity's balance; the answer arrives as `Platform{Identities}`. */
  identityRefreshBalance(walletId: string, identity: string): Promise<string | null>;
  // Settings ▸ Advanced ▸ Identities (DP6-01).
  identityDetail(walletId: string, identity: string): Promise<IdentityDetail>;
  /** Keys and revision from Platform, then the balance; the detail after. */
  identityRefresh(walletId: string, identity: string): Promise<IdentityDetail>;
  identityRefreshAll(walletId: string): Promise<IdentityRefresh[]>;
  /** Any identity by id or username, read-only; `null` when Platform has none. */
  identityFind(walletId: string, query: string): Promise<FoundIdentity | null>;
  setMainIdentity(walletId: string, identity: string): Promise<null>;
  setMainName(walletId: string, identity: string, label: string | null): Promise<null>;
  /** Same-seed discovery under an `identityScan` grant; how many identities it found. */
  discoverIdentities(walletId: string, grant: string): Promise<number>;
  contestStatus(walletId: string, identity: string, label: string): Promise<ContestStatus>;
  /** Any identity's avatar thumbnail, verified against its profile (DP4-02); `null` without one or while
   * "Load contact pictures" is off; `avatar.hash_mismatch` and the fetch errors show initials. */
  dashpayAvatar(walletId: string, identity: string, size: AvatarSizeName): Promise<AvatarThumbnail | null>;
  // Edit Profile and the pictures toggle (DP4-03).
  dashpayProfileLimits(walletId: string): Promise<DashPayProfileLimits>;
  /** Publishes the whole profile under a `platformOp` grant; nothing to change uses no grant. */
  dashpayUpdateProfile(walletId: string, identity: string, edit: ProfileEditArgs, grant: string): Promise<null>;
  /** A file, URL or Gravatar as an engine-re-encoded candidate (DP4-02); a URL is fetched now. */
  dashpayPrepareAvatar(walletId: string, source: AvatarSourceArgs): Promise<AvatarCandidateInfo>;
  dashpayAvatarUploadAvailable(walletId: string): Promise<boolean>;
  /** Uploads a `file` candidate; the URL it is published under. */
  dashpayUploadAvatar(walletId: string, candidate: string): Promise<string>;
  /** "Load contact pictures" for the window's network (DP4-02 D17). */
  loadContactPictures(): Promise<boolean>;
  setLoadContactPictures(on: boolean): Promise<null>;
  creditsTopUpQuote(walletId: string, identity: string, duffs: number): Promise<TopUpQuote>;
  creditsTopUp(walletId: string, identity: string, duffs: number, grant: string): Promise<TopUpOutcome>;
  creditsPendingTopUps(walletId: string): Promise<PendingTopUp[]>;
  /** Top-up fundings whose outcome is unknown: Tools ▸ Repair resolves them. */
  creditsStuckTopUpFundings(walletId: string): Promise<StuckTopUpFunding[]>;
  creditsResumeTopUp(walletId: string, txid: string, grant: string): Promise<TopUpOutcome>;
  creditsResolveTopUp(walletId: string, txid: string): Promise<null>;
  /** DP6-02: what a withdrawal takes and pays out; `all` keeps the network's fee in reserve. */
  creditsWithdrawQuote(walletId: string, identity: string, amount: WithdrawAmount): Promise<WithdrawQuote>;
  /** Withdraws to a Dash address under the quote's `platformOp` grant. */
  creditsWithdraw(walletId: string, identity: string, to: string, amount: WithdrawAmount, grant: string): Promise<WithdrawOutcome>;
  /** C-routes D-C6: moving credits to the wallet's own Platform address; `all` keeps the fee in reserve. */
  creditsWithdrawToPlatformQuote(walletId: string, identity: string, amount: WithdrawAmount): Promise<WithdrawToPlatformQuote>;
  /** Moves credits to `to`, one of the wallet's own Platform addresses, under the quote's `platformOp` grant. */
  creditsWithdrawToPlatform(walletId: string, identity: string, to: string, amount: WithdrawAmount, grant: string): Promise<WithdrawToPlatformOutcome>;
  /** C-routes D-C3: what a top-up of `identity` from the Platform addresses gives, its fee and grant; `all` keeps the fee band on the first input. */
  creditsTopUpFromPlatformQuote(walletId: string, identity: string, amount: WithdrawAmount): Promise<TopUpFromPlatformQuote>;
  /** Tops up `identity` from the Platform addresses under the quote's `platformOp` grant. */
  creditsTopUpFromPlatform(walletId: string, identity: string, amount: WithdrawAmount, feeInput: PlatformAddressRow | null, grant: string): Promise<TopUpFromPlatformOutcome>;
  /** The identity's withdrawals on Platform, newest first. */
  creditsWithdrawals(walletId: string, identity: string): Promise<Withdrawal[]>;
  addressBook(walletId: string, purpose: AddressPurposeName | null): Promise<AddressBookEntry[]>;
  saveAddressBookEntry(walletId: string, address: string, label: string, purpose: AddressPurposeName, replace: boolean): Promise<AddressBookEntry>;
  deleteAddressBookEntry(walletId: string, address: string): Promise<null>;
  signMessage(walletId: string, address: string, message: string, grantId: string): Promise<string>;
  verifyMessage(address: string, signature: string, message: string): Promise<VerifyMessageResult>;
  analyzePsbt(walletId: string | null, psbt: string): Promise<PsbtAnalysis>;
  signPsbt(walletId: string, psbt: string, grantId: string): Promise<string>;
  broadcastPsbt(psbt: string): Promise<string>;
  /** dash-qt "Create Unsigned": the draft as a base64 PSBT; signs and reserves nothing. */
  draftCreateUnsigned(draft: number): Promise<string>;
  lockOutpoints(walletId: string, outpoints: OutPoint[]): Promise<null>;
  unlockOutpoints(walletId: string, outpoints: OutPoint[]): Promise<null>;
  // Files from the OS's dialogs (U-05 D2; screens go through app/files.ts).
  openFile(purpose: FilePurpose): Promise<OpenedFile | null>;
  saveFileAs(purpose: FilePurpose, suggestedName: string, data: string): Promise<string | null>;
  chooseFilePath(purpose: FilePurpose, save: boolean, suggestedName: string | null): Promise<string | null>;
  // Governance (MG-09 over BL-232's binding; mg-engine §2). Reads answer `governance.not_synced`
  // until a run reached `synced`; the clock, the info and the sync state need only the tip.
  governanceSyncEnabled(): Promise<boolean>;
  governanceSetSyncEnabled(enabled: boolean): Promise<null>;
  governanceSyncState(): Promise<GovernanceSyncState>;
  governanceResync(): Promise<null>;
  governanceClock(): Promise<GovernanceClock>;
  governanceInfo(): Promise<GovernanceInfo>;
  /** The next `count` superblocks (at most 24), for the proposal form. */
  governanceUpcomingSuperblocks(count: number): Promise<SuperblockDate[]>;
  governanceProposals(query: ProposalQuery): Promise<ProposalRow[]>;
  governanceProposal(hash: string): Promise<ProposalDetail>;
  /** The masternodes whose voting key the wallet's keychain derives, with their votes seen on `proposal`. */
  governanceVotingMasternodes(walletId: string, proposal: string): Promise<VotingMasternode[]>;
  /** One vote per masternode under one `governance` grant; one result each, in order. */
  governanceVote(walletId: string, proposal: string, outcome: VoteOutcomeName, masternodes: string[], grant: string): Promise<VoteCast[]>;
  governancePreviewProposal(walletId: string, draft: ProposalDraft): Promise<ProposalPreview>;
  /** Pays the 1 DASH fee under a `spend` grant and saves the proposal; it submits on its own. */
  governanceCreateProposal(walletId: string, draft: ProposalDraft, grant: string): Promise<MyProposal>;
  governanceMyProposals(walletId: string): Promise<MyProposal[]>;
  /** [Submit] (MG-06 D24). */
  governanceSubmitProposal(walletId: string, hash: string): Promise<MyProposal>;
  // Contested DPNS names (MG-11 over MG-07): need the SPV masternode list and Platform, not
  // governance sync.
  /** The open contests, the wallet's masternodes that can vote on names, and the vote limit. */
  governanceContestedNames(walletId: string): Promise<ContestedNames>;
  /** One name vote per masternode under one `governance` grant; one result each, in order. */
  governanceVoteName(walletId: string, label: string, choice: NameChoice, masternodes: string[], grant: string): Promise<NameVoteCast[]>;
  // My masternodes (MG-10 S1 over mn-engine §2.1–§2.2 and the keychain, m3-engine §2.5).
  mnListState(): Promise<MasternodeListState>;
  mnList(walletId: string): Promise<MasternodeOverview>;
  mnMasternode(walletId: string, proTxHash: string): Promise<MasternodeDetail>;
  /** Newest first; with `since` (Unix seconds), only those at or after it. */
  mnPayouts(walletId: string, proTxHash: string, since: number | null): Promise<MasternodePayout[]>;
  /** By ProTx hash or `ip[:port]`; refuses anything else. */
  mnFind(query: string): Promise<ListedMasternode[]>;
  mnEvonodeCredits(proTxHash: string): Promise<EvonodeCredits>;
  mnTrack(proTxHash: string, label: string | null): Promise<ListedMasternode>;
  mnUntrack(proTxHash: string): Promise<UntrackOutcome>;
  mnSetLabel(proTxHash: string, label: string | null): Promise<null>;
  /** Needs an unlocked vault; the key is never echoed. */
  mnAttachKey(proTxHash: string, role: AttachedKeyRoleName, key: string): Promise<KeyCheckName>;
  mnDetachKey(proTxHash: string, role: AttachedKeyRoleName): Promise<boolean>;
  mnKeys(walletId: string, role: MasternodeKeyRoleName, start: number, count: number): Promise<MasternodeKeyInfo[]>;
  /** Consumes a `revealSecret` grant; the result is secret and never cached. */
  mnRevealKey(walletId: string, role: MasternodeKeyRoleName, index: number, grant: string): Promise<RevealedMasternodeKey>;
  // Registration (MG-10 S2 over mn-engine §2.3).
  /** The keychain keys a registration of `kind` would use; public data only. */
  mnRegistrationKeys(walletId: string, kind: MasternodeTypeName): Promise<ProTxKeys>;
  /** Checks and plans; locks, issues and signs nothing. */
  mnPreviewRegistration(walletId: string, request: MnRegistrationRequest): Promise<MnRegistrationPreview>;
  /** FundNew or ExistingUtxo, under a `masternodeOp` grant. */
  mnRegister(walletId: string, request: MnRegistrationRequest, grant: string): Promise<ProTxOperation>;
  /** External: saves `needs_signature` with the message to sign. No grant. */
  mnPrepareExternalRegistration(walletId: string, request: MnRegistrationRequest): Promise<ProTxOperation>;
  mnRefreshExternalRegistration(walletId: string, operation: string): Promise<ProTxOperation>;
  mnSubmitExternalRegistration(walletId: string, operation: string, signature: string, grant: string): Promise<ProTxOperation>;
  mnReleaseCollateral(walletId: string, proTxHash: string): Promise<null>;
  mnLockCollateral(walletId: string, proTxHash: string): Promise<null>;
  /** Plans a ProUpRegTx (owner-signed: voting key, operator public key, payout); signs nothing (MG-10 S3). */
  mnPreviewUpdateRegistrar(walletId: string, request: UpdateRegistrarRequest): Promise<UpdateRegistrarPreview>;
  /** Signs with the owner key and sends, under a `masternodeOp` grant covering the preview's `totalDebit`. */
  mnUpdateRegistrar(walletId: string, request: UpdateRegistrarRequest, grant: string): Promise<ProTxOperation>;
  /** The wallet's ProTx operations, states derived on this read. */
  mnOperations(walletId: string): Promise<ProTxOperation[]>;
  /** Sends a signed operation that didn't go out again, under a `masternodeOp` grant covering its `debit`. */
  mnResendOperation(walletId: string, operation: string, grant: string): Promise<ProTxOperation>;
  /** Deletes an operation that was never handed to the network. */
  mnDiscardOperation(walletId: string, operation: string): Promise<null>;
  // Shared masternodes (MG-10b S5 over mn-engine §2.4): sessions up to approval.
  mnSharedCapability(walletId: string): Promise<SharedCapability>;
  mnSharedSessions(walletId: string): Promise<SharedSession[]>;
  /** Sessions whose stored record no longer reads; Discard frees one while `discardable`. */
  mnSharedUnreadable(walletId: string): Promise<UnreadableSession[]>;
  mnSharedSession(walletId: string, session: string): Promise<SharedSession>;
  /** A shared masternode's shares from history, with or without its session (MG-10 S6). */
  mnSharedShares(walletId: string, proTxHash: string): Promise<SharedShares>;
  /** Stored standbys, described; their signed bytes stay in Rust. */
  mnSharedStandby(walletId: string, proTxHash: string): Promise<Standby[]>;
  /** Reserves the coordinator's share and the fee; signs nothing. */
  mnSharedStart(walletId: string, request: StartSharedRequest): Promise<SharedOutcome>;
  mnSharedSetFee(walletId: string, session: string, fee: number): Promise<SharedOutcome>;
  /** Reserves exactly the share; signs nothing. */
  mnSharedJoin(walletId: string, session: string, request: JoinSharedRequest): Promise<SharedOutcome>;
  mnSharedMessage(walletId: string, session: string): Promise<SharedMessage>;
  /** Consumes a `masternodeOp` grant of 0. */
  mnSharedLock(walletId: string, session: string, revision: number, grant: string): Promise<SharedOutcome>;
  mnSharedUnlock(walletId: string, session: string): Promise<SharedOutcome>;
  /** Consumes a `masternodeOp` grant of 0. */
  mnSharedApprove(walletId: string, session: string, consentHash: string, grant: string): Promise<SharedOutcome>;
  /** Only while `discardable`; releases the reserved coins. */
  mnSharedDiscard(walletId: string, session: string): Promise<null>;
  /** Only while `abandonCharge` is set: spends every reserved coin back to the wallet under a
   * `masternodeOp` grant of that charge. */
  mnSharedAbandon(walletId: string, session: string, grant: string): Promise<SharedSession>;
  /** Only while `resendAbandonCharge` is set: the latest spend back's saved bytes again, under a
   * `masternodeOp` grant of that charge. */
  mnSharedResendAbandon(walletId: string, session: string, grant: string): Promise<SharedSession>;
  /** The same for a session this wallet can no longer read. */
  mnSharedAbandonUnreadable(walletId: string, session: string, grant: string): Promise<UnreadableSession>;
  /** Refused on mainnet (`app.shared_send_off`) before the engine. Grant: `masternodeOp{session.debit}`. */
  mnSharedSign(walletId: string, session: string, grant: string): Promise<SharedOutcome>;
  mnSharedSend(walletId: string, session: string, grant: string): Promise<SharedOutcome>;
  mnSharedImport(walletId: string, text: string, target: string | null): Promise<SharedImport>;
  /** The open dialog runs in dw-app; the file's text never reaches the renderer. `null` on cancel. */
  mnSharedImportFile(walletId: string, target: string | null): Promise<SharedImport[] | null>;
  // Shared masternode maintenance (MG-10 S6). Sends refuse on mainnet (`app.shared_send_off`).
  /** What a dissolution alone would build; signs nothing. */
  mnSharedPreviewDissolve(walletId: string, request: DissolveRequest): Promise<DissolvePreview>;
  /** A `masternodeOp` grant covering the preview's `totalDebit`. */
  mnSharedDissolve(walletId: string, request: DissolveRequest, grant: string): Promise<ProTxOperation>;
  /** A `masternodeOp` grant covering each own share's penalty and fee; sends nothing. */
  mnSharedCreateStandby(walletId: string, proTxHash: string, fee: number, grant: string): Promise<Standby[]>;
  /** The save dialog runs in dw-app and writes the file; only its name comes back. `null` on cancel. */
  mnSharedExportStandby(walletId: string, proTxHash: string, share: number, fee: number, grant: string): Promise<string | null>;
  mnSharedSendStandby(walletId: string, proTxHash: string, share: number, fee: number, variant: StandbyVariantName, grant: string): Promise<ProTxOperation>;
  /** A `masternodeOp` grant covering the fee. */
  mnSharedStartDissolveTogether(walletId: string, request: DissolveRequest, grant: string): Promise<SharedOutcome>;
  /** A `masternodeOp` grant of 0; reserves the fee coins. */
  mnSharedStartKeyChange(walletId: string, request: KeyChangeRequest, grant: string): Promise<SharedOutcome>;
  mnSharedApproveMaintenance(walletId: string, session: string, grant: string, acceptActorFee: boolean): Promise<SharedOutcome>;
  /** A dissolution together only (`app.shared_send_unsupported` for a key change). */
  mnSharedSendMaintenance(walletId: string, session: string, grant: string): Promise<MaintenanceSent>;
  walletconnectStatus(): Promise<WalletConnectStatus>;
  walletconnectPair(uri: string): Promise<WalletConnectPairing>;
  walletconnectProposals(): Promise<WalletConnectProposal[]>;
  walletconnectApproveProposal(proposalHandle: string, walletId: string): Promise<WalletConnectSession>;
  walletconnectRejectProposal(proposalHandle: string): Promise<null>;
  walletconnectSessions(): Promise<WalletConnectSession[]>;
  walletconnectDisconnect(topic: string): Promise<null>;
  walletconnectResetSavedSessions(): Promise<null>;
  walletconnectRetrySave(): Promise<null>;
  /** Subscribes to engine events; returns the unsubscribe function. */
  onEvent(listener: (event: AppEvent) => void): Promise<() => void>;
  /** Subscribes to the shell's events (menus, tray, deep links). */
  onShellEvent(listener: (event: ShellEvent) => void): Promise<() => void>;
  /** The clock and locale the screens format dates with (fixed in fixtures). */
  now(): Date;
  /** The display locale: names, prices and dates. */
  readonly locale: string | undefined;
  /** The system's own locale, for its region (the first local currency); never the UI language. */
  readonly regionLocale: string | undefined;
}

const KNOWN_CODES: ReadonlySet<string> = new Set(ERROR_CODES);

/** Every command rejects with an `AppError` (dw-app's error union). */
export function isAppError(e: unknown): e is AppError {
  return (
    typeof e === "object" &&
    e !== null &&
    typeof (e as { code?: unknown }).code === "string" &&
    KNOWN_CODES.has((e as { code: string }).code) &&
    typeof (e as { message?: unknown }).message === "string"
  );
}

/** True when `e` is an `AppError` with `code`. */
export function hasCode(e: unknown, code: ErrorCode): e is AppError {
  return isAppError(e) && e.code === code;
}

/** Seconds the vault asks to wait before the next attempt (`vault.throttled`,
 * `vault.wrong_passphrase`); 0 when it asks for none. */
export function retryAfterSecs(e: unknown): number {
  if (!isAppError(e)) return 0;
  if (e.data?.kind === "retryAfter") return e.data.secs;
  if (e.data?.kind === "wrongPassphrase") return e.data.retryAfterSecs ?? 0;
  return 0;
}

/** Display text for anything a backend call or a query may throw. */
export function errorMessage(e: unknown): string {
  return isAppError(e) || e instanceof Error ? e.message : String(e);
}
