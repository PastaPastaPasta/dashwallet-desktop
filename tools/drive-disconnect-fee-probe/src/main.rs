//! Meters Drive's real charge for disabling App Connect session keys at the
//! pinned platform revision, for comparison with Desktop's Disconnect fee bound
//! (`disconnect_fee_bound_covers_drives_metered_disable_charge` in dw-engine).
//!
//! Not part of the Rust workspace. Run it with `cargo run --release` from this
//! directory, keep `rev` equal to the platform pin in `rust/Cargo.toml`, and copy
//! the printed charges into that test after a repin.
use drive::dpp::block::block_info::BlockInfo;
use drive::dpp::contract_group::{ContractGroupRegistration, generate_contract_group_id};
use drive::dpp::data_contract::accessors::v0::DataContractV0Getters;
use drive::dpp::data_contract::config::v0::DataContractConfigGettersV0;
use drive::dpp::identifier::Identifier;
use drive::dpp::identity::accessors::IdentityGettersV0;
use drive::dpp::identity::accessors::IdentitySettersV0;
use drive::dpp::identity::contract_bounds::ContractBounds;
use drive::dpp::identity::identity_public_key::accessors::v0::IdentityPublicKeyGettersV0;
use drive::dpp::identity::identity_public_key::v0::IdentityPublicKeyV0;
use drive::dpp::identity::identity_public_key::v1::IdentityPublicKeyV1;
use drive::dpp::identity::{Identity, IdentityPublicKey, KeyID, KeyType, Purpose, SecurityLevel};
use drive::dpp::platform_value::BinaryData;
use drive::dpp::serialization::PlatformSerializableWithPlatformVersion;
use drive::dpp::system_data_contracts::{SystemDataContract, load_system_data_contract};
use drive::dpp::version::PlatformVersion;
use drive::drive::Drive;
use drive::util::storage_flags::StorageFlags;
use drive::util::test_helpers::setup::setup_drive_with_initial_state_structure;
use std::collections::BTreeSet;

fn session_key(
    id: KeyID,
    level: SecurityLevel,
    bounds: ContractBounds,
    seed: u8,
) -> IdentityPublicKey {
    let v0 = IdentityPublicKeyV0 {
        id,
        purpose: Purpose::AUTHENTICATION,
        security_level: level,
        contract_bounds: Some(bounds),
        key_type: KeyType::ECDSA_HASH160,
        read_only: false,
        data: BinaryData::new(vec![seed; 20]),
        disabled_at: None,
    };
    IdentityPublicKey::V1(IdentityPublicKeyV1::from_v0_with_limits(
        v0,
        Some(5_000_000_000),
        Some(4_102_444_800_000),
    ))
}

fn populate(drive: &Drive, n: u64, pv: &PlatformVersion) {
    for i in 0..n {
        let identity = Identity::random_identity(3, Some(10_000 + i), pv).unwrap();
        drive
            .add_new_identity(identity, false, &BlockInfo::default(), true, None, pv)
            .unwrap();
    }
}

fn measure(
    drive: &Drive,
    keys: Vec<IdentityPublicKey>,
    seed: u64,
    pv: &PlatformVersion,
) -> (u64, u64) {
    let mut identity = Identity::random_identity(2, Some(seed), pv).unwrap();
    let ids: Vec<KeyID> = keys.iter().map(|k| k.id()).collect();
    for k in keys {
        identity.add_public_key(k);
    }
    identity.set_balance(1_000_000_000_000);
    drive
        .add_new_identity(
            identity.clone(),
            false,
            &BlockInfo::default(),
            true,
            None,
            pv,
        )
        .unwrap();
    let fee = drive
        .disable_identity_keys(
            identity.id().to_buffer(),
            ids,
            1_000,
            &BlockInfo::default(),
            true,
            None,
            pv,
        )
        .unwrap();
    (fee.processing_fee, fee.storage_fee)
}

fn main() {
    let pv = PlatformVersion::latest();
    let limits = &pv.system_limits;
    println!("protocol_version={}", pv.protocol_version);
    println!(
        "limits: max_state_transition_size={} max_contract_group_admins={} name_len={} desc_len={}",
        limits.max_state_transition_size,
        limits.max_contract_group_admins,
        limits.max_contract_group_name_length,
        limits.max_contract_group_description_length
    );
    for populated in [0u64, 3_000, 30_000] {
        let drive = setup_drive_with_initial_state_structure(None);
        populate(&drive, populated, pv);

        let dashpay = load_system_data_contract(SystemDataContract::Dashpay, pv).unwrap();
        drive
            .apply_contract(
                &dashpay,
                BlockInfo::default(),
                true,
                StorageFlags::optional_default_as_cow(),
                None,
                pv,
            )
            .unwrap();
        let dashpay_bytes = dashpay
            .serialize_to_bytes_with_platform_version(pv)
            .unwrap()
            .len();
        let dashpay_readonly = dashpay.config().readonly();

        let owner = Identifier::from([7u8; 32]);
        let group_id = generate_contract_group_id(&owner, 1);
        let admins: BTreeSet<Identifier> = (0..limits.max_contract_group_admins)
            .map(|i| {
                let mut b = [0u8; 32];
                b[0..2].copy_from_slice(&i.to_be_bytes());
                b[31] = 0xaa;
                Identifier::from(b)
            })
            .collect();
        let name: String = std::iter::repeat('\u{1F600}')
            .take(limits.max_contract_group_name_length as usize)
            .collect();
        let description: String = std::iter::repeat('\u{1F600}')
            .take(limits.max_contract_group_description_length as usize)
            .collect();
        let info = (
            owner,
            ContractGroupRegistration {
                admins,
                name: Some(name),
                description: Some(description),
            },
        )
            .into();
        drive
            .insert_contract_group(group_id, &info, &BlockInfo::default(), true, None, pv)
            .unwrap();

        let profile = ContractBounds::SingleContractDocumentType {
            id: dashpay.id(),
            document_type_name: "profile".into(),
        };
        let group = ContractBounds::ContractGroup { id: group_id };
        let one_contract = measure(
            &drive,
            vec![session_key(5, SecurityLevel::HIGH, profile.clone(), 1)],
            1,
            pv,
        );
        let one_group = measure(
            &drive,
            vec![session_key(5, SecurityLevel::HIGH, group.clone(), 2)],
            2,
            pv,
        );
        let mixed = measure(
            &drive,
            vec![
                session_key(5, SecurityLevel::HIGH, profile.clone(), 3),
                session_key(6, SecurityLevel::CRITICAL, group.clone(), 4),
            ],
            3,
            pv,
        );
        let ten: Vec<_> = (0..10u32)
            .map(|i| {
                let b = if i % 2 == 0 {
                    profile.clone()
                } else {
                    group.clone()
                };
                session_key(5 + i, SecurityLevel::HIGH, b, 10 + i as u8)
            })
            .collect();
        let ten = measure(&drive, ten, 4, pv);
        println!(
            "populated={populated} dashpay_bytes={dashpay_bytes} dashpay_readonly={dashpay_readonly}"
        );
        println!(
            "populated={populated} one_contract processing={} storage={}",
            one_contract.0, one_contract.1
        );
        println!(
            "populated={populated} one_group processing={} storage={}",
            one_group.0, one_group.1
        );
        println!(
            "populated={populated} contract+group processing={} storage={}",
            mixed.0, mixed.1
        );
        println!(
            "populated={populated} ten_mixed processing={} storage={}",
            ten.0, ten.1
        );
    }
}
