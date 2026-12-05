//! The address-funds transitions a move signs (#793): dpp's own builder and
//! Platform's structure check, both at the one protocol version the move
//! was planned and pre-checked at, then the SDK's broadcast of those bytes.
//!
//! The SDK's own calls (`withdraw_address_funds_with_nonce`,
//! `transfer_address_funds_with_nonce`, `top_up_from_addresses_with_nonce`)
//! build and check at the SDK's live version, which a proved read can
//! raise between the move's pre-check and that call's check. Their check
//! runs after the signature, and its refusal reads exactly as a node's
//! (#471), so the move held with no way out. Here no version but the
//! planned one builds or checks, and the broadcast checks only the size.
//! A refusal by this check comes before any signature is released.

#![allow(
    clippy::result_large_err,
    reason = "the SDK's and dpp's own errors, mapped by every caller"
)]

use std::collections::{BTreeMap, BTreeSet};

use dash_sdk::Sdk;
use dash_sdk::dash_platform_queries::transition::validation::ensure_valid_state_transition_structure;
use dash_sdk::platform::transition::broadcast::BroadcastStateTransition;
use dash_sdk::query_types::{AddressInfo, AddressInfos};
use dpp::address_funds::{AddressFundsFeeStrategy, AddressWitness, PlatformAddress};
use dpp::identity::Identity;
use dpp::identity::accessors::IdentityGettersV0;
use dpp::identity::core_script::CoreScript;
use dpp::identity::signer::Signer;
use dpp::platform_value::BinaryData;
use dpp::state_transition::StateTransition;
use dpp::state_transition::address_credit_withdrawal_transition::AddressCreditWithdrawalTransition;
use dpp::state_transition::address_credit_withdrawal_transition::methods::AddressCreditWithdrawalTransitionMethodsV0;
use dpp::state_transition::address_funds_transfer_transition::AddressFundsTransferTransition;
use dpp::state_transition::address_funds_transfer_transition::methods::AddressFundsTransferTransitionMethodsV0;
use dpp::state_transition::identity_topup_from_addresses_transition::IdentityTopUpFromAddressesTransition;
use dpp::state_transition::identity_topup_from_addresses_transition::methods::IdentityTopUpFromAddressesTransitionMethodsV0;
use dpp::state_transition::proof_result::StateTransitionProofResult;
use dpp::version::PlatformVersion;
use dpp::withdrawal::Pooling;

use super::withdrawal::CORE_FEE_PER_BYTE;

/// What a move's transition spends its inputs on.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Spend<'a> {
    /// An address funds transfer to one output.
    Transfer(PlatformAddress, u64),
    /// An address credit withdrawal to `script`, no change output.
    Withdrawal(&'a CoreScript),
    /// An identity top-up from addresses, the fee from input 0.
    TopUp(&'a Identity),
}

/// The witnesses of a check before signing: one per input, never a
/// signature. Platform's structure check counts them and never reads them.
#[derive(Debug)]
pub(crate) struct Placeholder;

#[async_trait::async_trait]
impl Signer<PlatformAddress> for Placeholder {
    async fn sign(&self, _: &PlatformAddress, _: &[u8]) -> Result<BinaryData, dpp::ProtocolError> {
        Ok(BinaryData::new(vec![0; 65]))
    }

    async fn sign_create_witness(
        &self,
        _: &PlatformAddress,
        _: &[u8],
    ) -> Result<AddressWitness, dpp::ProtocolError> {
        Ok(AddressWitness::P2pkh {
            signature: BinaryData::new(vec![0; 65]),
        })
    }

    fn can_sign_with(&self, _: &PlatformAddress) -> bool {
        true
    }
}

/// dpp's transition of `spend` from `inputs` at `version`, witnessed by
/// `signer`, no fee increase: the SDK's own construction.
pub(crate) async fn build<S: Signer<PlatformAddress>>(
    spend: Spend<'_>,
    inputs: BTreeMap<PlatformAddress, (u32, u64)>,
    fee_strategy: AddressFundsFeeStrategy,
    signer: &S,
    version: &PlatformVersion,
) -> Result<StateTransition, dpp::ProtocolError> {
    match spend {
        Spend::Transfer(to, credits) => {
            AddressFundsTransferTransition::try_from_inputs_with_signer(
                inputs,
                [(to, credits)].into(),
                fee_strategy,
                signer,
                0,
                version,
            )
            .await
        }
        Spend::Withdrawal(script) => {
            AddressCreditWithdrawalTransition::try_from_inputs_with_signer(
                inputs,
                None,
                fee_strategy,
                CORE_FEE_PER_BYTE,
                Pooling::Never,
                script.clone(),
                signer,
                0,
                version,
            )
            .await
        }
        Spend::TopUp(identity) => {
            IdentityTopUpFromAddressesTransition::try_from_inputs_with_signer(
                identity, inputs, signer, 0, version, None,
            )
            .await
        }
    }
}

/// Platform's structure check of `transition` at `version`.
pub(crate) fn check(
    transition: &StateTransition,
    version: &PlatformVersion,
) -> Result<(), dash_sdk::dash_platform_queries::Error> {
    ensure_valid_state_transition_structure(transition, version)
}

/// `spend` built and checked at `version`, then signed by `signer` at that
/// version and broadcast: Platform's proved answer and its block height.
/// Refused by the check, nothing is signed.
async fn send<S: Signer<PlatformAddress>>(
    sdk: &Sdk,
    spend: Spend<'_>,
    inputs: BTreeMap<PlatformAddress, (u32, u64)>,
    fee_strategy: AddressFundsFeeStrategy,
    signer: &S,
    version: &PlatformVersion,
) -> Result<(StateTransitionProofResult, u64), dash_sdk::Error> {
    let unsigned = build(
        spend,
        inputs.clone(),
        fee_strategy.clone(),
        &Placeholder,
        version,
    )
    .await?;
    check(&unsigned, version)?;
    let signed = build(spend, inputs, fee_strategy, signer, version).await?;
    if matches!(spend, Spend::Withdrawal(_)) {
        super::shielded::move_progress::advance(crate::MoveStage::PlatformSubmission);
    }
    let (result, metadata) = signed
        .broadcast_and_wait_for_affected_state_with_metadata::<StateTransitionProofResult>(
            sdk, None,
        )
        .await?;
    Ok((result, metadata.height))
}

/// The proved address infos of `expected`, exactly those (the SDK's
/// `collect_address_infos_from_proof`).
fn infos(
    proved: BTreeMap<PlatformAddress, Option<(u32, u64)>>,
    expected: &BTreeSet<PlatformAddress>,
) -> Result<AddressInfos, dash_sdk::Error> {
    if !proved.keys().eq(expected.iter()) {
        return Err(dash_sdk::Error::InvalidProvedResponse(
            "the proof returned other addresses".into(),
        ));
    }
    Ok((proved.into_iter())
        .map(|(address, info)| {
            let info = info.map(|(nonce, balance)| AddressInfo {
                address,
                nonce,
                balance,
            });
            (address, info)
        })
        .collect())
}

/// A withdrawal (module doc): the inputs' proved infos and the height.
pub(crate) async fn withdraw<S: Signer<PlatformAddress>>(
    sdk: &Sdk,
    inputs: BTreeMap<PlatformAddress, (u32, u64)>,
    script: &CoreScript,
    fee_strategy: AddressFundsFeeStrategy,
    signer: &S,
    version: &PlatformVersion,
) -> Result<(AddressInfos, u64), dash_sdk::Error> {
    let expected = inputs.keys().copied().collect();
    let spend = Spend::Withdrawal(script);
    match send(sdk, spend, inputs, fee_strategy, signer, version).await? {
        (StateTransitionProofResult::VerifiedAddressInfos(proved), height) => {
            Ok((infos(proved, &expected)?, height))
        }
        (other, _) => Err(unexpected("an address withdrawal", &other)),
    }
}

/// A transfer to one output (module doc): the inputs' and the output's
/// proved infos and the height.
pub(crate) async fn transfer<S: Signer<PlatformAddress>>(
    sdk: &Sdk,
    inputs: BTreeMap<PlatformAddress, (u32, u64)>,
    (to, credits): (PlatformAddress, u64),
    fee_strategy: AddressFundsFeeStrategy,
    signer: &S,
    version: &PlatformVersion,
) -> Result<(AddressInfos, u64), dash_sdk::Error> {
    let mut expected: BTreeSet<_> = inputs.keys().copied().collect();
    expected.insert(to);
    let spend = Spend::Transfer(to, credits);
    match send(sdk, spend, inputs, fee_strategy, signer, version).await? {
        (StateTransitionProofResult::VerifiedAddressInfos(proved), height) => {
            Ok((infos(proved, &expected)?, height))
        }
        (other, _) => Err(unexpected("an address transfer", &other)),
    }
}

/// A top-up of `identity` (module doc): the identity's proved balance.
pub(crate) async fn top_up<S: Signer<PlatformAddress>>(
    sdk: &Sdk,
    identity: &Identity,
    inputs: BTreeMap<PlatformAddress, (u32, u64)>,
    signer: &S,
    version: &PlatformVersion,
) -> Result<u64, dash_sdk::Error> {
    // dpp's construction fixes the fee on input 0.
    let strategy = vec![dpp::address_funds::AddressFundsFeeStrategyStep::DeductFromInput(0)];
    match send(
        sdk,
        Spend::TopUp(identity),
        inputs,
        strategy,
        signer,
        version,
    )
    .await?
    {
        (StateTransitionProofResult::VerifiedIdentityWithAddressInfos(proved, _), _)
            if proved.id == identity.id() =>
        {
            proved.balance.ok_or_else(|| {
                dash_sdk::Error::InvalidProvedResponse(
                    "the identity proof carries no balance".into(),
                )
            })
        }
        (other, _) => Err(unexpected("an identity top-up", &other)),
    }
}

/// dpp's shield of `credits` to the Orchard address `to` from the claims
/// `inputs` (input 0 also claiming the flat fee, which it pays), its
/// bundle proved and its witnesses placeholders, then Platform's structure
/// check at `version`. Nothing is signed: [`shield`] signs this very
/// bundle. No outgoing viewing key of the wallet's encrypts the note, so
/// the account's scan sees it as received.
pub(crate) async fn prove_shield(
    to: [u8; 43],
    credits: u64,
    inputs: BTreeMap<PlatformAddress, (u32, u64)>,
    version: &PlatformVersion,
) -> Result<StateTransition, dash_sdk::dash_platform_queries::Error> {
    use dash_sdk::dash_platform_queries::Error;
    use dpp::address_funds::OrchardAddress;
    use dpp::shielded::builder::build_shield_transition;
    use platform_wallet::wallet::shielded::CachedOrchardProver;
    let recipient = OrchardAddress::from_raw_bytes(&to).map_err(Error::Protocol)?;
    let strategy = vec![dpp::address_funds::AddressFundsFeeStrategyStep::DeductFromInput(0)];
    let cached = CachedOrchardProver::new();
    let prover = &cached;
    let proved = build_shield_transition(
        &recipient,
        credits,
        inputs,
        strategy,
        &Placeholder,
        0,
        &prover,
        [0; 36],
        None,
        version,
    )
    .await
    .map_err(Error::Protocol)?;
    check(&proved, version)?;
    Ok(proved)
}

/// The shield [`prove_shield`] built, its inputs signed by `signer` over
/// that same bundle at `version` (dpp's own witness construction), then
/// broadcast. Platform's answer is a snapshot of the inputs, not evidence
/// that this shield executed.
pub(crate) async fn shield<S: Signer<PlatformAddress>>(
    sdk: &Sdk,
    proved: StateTransition,
    signer: &S,
    version: &PlatformVersion,
) -> Result<(), dash_sdk::Error> {
    use dpp::state_transition::shield_transition::ShieldTransition;
    use dpp::state_transition::shield_transition::methods::ShieldTransitionMethodsV0;
    let StateTransition::Shield(ShieldTransition::V0(v0)) = proved else {
        return Err(dash_sdk::Error::Generic("not a shield".into()));
    };
    let signed = ShieldTransition::try_from_bundle_with_signer(
        v0.inputs,
        v0.actions,
        v0.amount,
        v0.anchor,
        v0.proof,
        v0.binding_signature,
        v0.fee_strategy,
        signer,
        v0.user_fee_increase,
        version,
    )
    .await?;
    signed
        .broadcast_and_wait_for_affected_state_with_metadata::<StateTransitionProofResult>(
            sdk, None,
        )
        .await?;
    Ok(())
}

fn unexpected(what: &str, result: &StateTransitionProofResult) -> dash_sdk::Error {
    dash_sdk::Error::InvalidProvedResponse(format!(
        "the proof of {what} was expected, not {result:?}"
    ))
}

#[cfg(test)]
#[path = "address_transitions_tests.rs"]
mod tests;
