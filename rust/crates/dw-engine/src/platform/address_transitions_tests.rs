//! Tests of address_transitions.rs (#793) on a mock SDK, which answers no
//! broadcast: what matters is what the call built, checked and signed
//! before the broadcast.

use std::sync::atomic::{AtomicUsize, Ordering};

use dash_sdk::SdkBuilder;
use dpp::address_funds::AddressFundsFeeStrategyStep;
use dpp::consensus::ConsensusError;
use dpp::prelude::Identifier;

use super::super::platform_moves::tests::no_fee_steps;
use super::*;

/// [`Placeholder`]'s witnesses, counted: a signature released.
#[derive(Debug, Default)]
struct Counting(AtomicUsize);

#[async_trait::async_trait]
impl Signer<PlatformAddress> for Counting {
    async fn sign(&self, a: &PlatformAddress, d: &[u8]) -> Result<BinaryData, dpp::ProtocolError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Placeholder.sign(a, d).await
    }

    async fn sign_create_witness(
        &self,
        a: &PlatformAddress,
        d: &[u8],
    ) -> Result<AddressWitness, dpp::ProtocolError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Placeholder.sign_create_witness(a, d).await
    }

    fn can_sign_with(&self, _: &PlatformAddress) -> bool {
        true
    }
}

/// Platform's structure refusal, as the SDK's check returns it.
fn structure_refused(e: &dash_sdk::Error) -> bool {
    matches!(
        e,
        dash_sdk::Error::Protocol(dpp::ProtocolError::ConsensusError(c))
            if matches!(**c, ConsensusError::BasicError(_))
    )
}

/// Each kind's call, signed by `signer`, at `version` on `sdk`: its error.
async fn calls(sdk: &Sdk, version: &PlatformVersion) -> Vec<(dash_sdk::Error, usize)> {
    let inputs = BTreeMap::from([(PlatformAddress::P2pkh([1; 20]), (1, 2_000_000_000))]);
    let strategy = vec![AddressFundsFeeStrategyStep::DeductFromInput(0)];
    let script = CoreScript::new_p2pkh([2; 20]);
    let to = (PlatformAddress::P2pkh([3; 20]), 2_000_000_000);
    let identity = Identity::create_basic_identity(Identifier::from([4; 32]), version).unwrap();
    let mut errors = Vec::new();
    let s = Counting::default();
    let e = withdraw(sdk, inputs.clone(), &script, strategy.clone(), &s, version).await;
    errors.push((e.unwrap_err(), s.0.load(Ordering::SeqCst)));
    let s = Counting::default();
    let e = transfer(sdk, inputs.clone(), to, strategy, &s, version).await;
    errors.push((e.unwrap_err(), s.0.load(Ordering::SeqCst)));
    let s = Counting::default();
    let e = top_up(sdk, &identity, inputs, &s, version).await;
    errors.push((e.unwrap_err(), s.0.load(Ordering::SeqCst)));
    errors
}

/// #793 on Platform's own rise from protocol version 13 to 14, whose
/// address withdrawal structure rule adds the Core fee to the minimum: a
/// withdrawal of exactly the v13 minimum passes at 13 and is refused at 14.
/// Planned and pre-checked at 13 while the SDK has risen to 14, it is built
/// and checked at 13, signed and handed to the broadcast, never refused
/// after its signature by a check at the SDK's version, which reads as a
/// node's refusal and held the move with no way out. Fail-first: building
/// and checking at `sdk.version()`, as the SDK's own call does, refuses it
/// after signing.
#[tokio::test]
async fn a_version_rise_in_the_sdk_refuses_nothing_it_signed() {
    let planned = PlatformVersion::get(13).unwrap();
    let risen = PlatformVersion::get(14).unwrap();
    let amount = planned.system_limits.min_withdrawal_amount;
    let inputs = BTreeMap::from([(PlatformAddress::P2pkh([1; 20]), (1, amount))]);
    let strategy = vec![AddressFundsFeeStrategyStep::DeductFromInput(0)];
    let script = CoreScript::new_p2pkh([2; 20]);
    let spend = Spend::Withdrawal(&script);
    let unsigned = build(
        spend,
        inputs.clone(),
        strategy.clone(),
        &Placeholder,
        planned,
    )
    .await
    .unwrap();
    assert!(check(&unsigned, planned).is_ok());
    assert!(
        check(&unsigned, risen).is_err(),
        "the rise refuses this plan"
    );
    let sdk = SdkBuilder::new_mock().with_version(risen).build().unwrap();
    let s = Counting::default();
    let e = (withdraw(&sdk, inputs, &script, strategy, &s, planned).await).unwrap_err();
    assert!(!structure_refused(&e), "{e:?}");
    let signed = s.0.load(Ordering::SeqCst);
    assert_eq!(signed, 1, "signed and handed to the broadcast: {e:?}");
}

/// #793: refused by the check at the version it was handed, a call signs
/// nothing, so the move it belongs to fails alone and nothing it signed
/// can land.
#[tokio::test]
async fn a_refusal_at_the_planned_version_signs_nothing() {
    let sdk = SdkBuilder::new_mock().build().unwrap();
    for (e, signed) in calls(&sdk, no_fee_steps()).await {
        assert!(structure_refused(&e), "{e:?}");
        assert_eq!(signed, 0, "{e:?}");
    }
}
