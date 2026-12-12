use std::str::FromStr;
use std::sync::Arc;

use dashcore::Address;
use dw_psbt::PartiallySignedTransaction as Psbt;
use dw_vault::{GrantKind, VaultError};
use key_wallet::bip32::{ChildNumber, DerivationPath, ExtendedPubKey};

use super::{PsbtFailure, check_held_inputs, ownership};
use crate::coins::own_funds_address_info;
use crate::multiwallet::watch_only_wallet_id;
use crate::{EngineError, HardwareError, NetworkSession, WalletId};

#[test]
fn trezor_final_rate_uses_the_actual_signature_length() {
    use dashcore::{Network, OutPoint, Transaction, TxIn, TxOut};
    use dpp::secp256k1::{Message, PublicKey, SecretKey};
    let secret = SecretKey::from_secret_bytes([42; 32]).unwrap();
    let public = dashcore::PublicKey::new(PublicKey::from_secret_key(&secret));
    let script = Address::p2pkh(&public, Network::Testnet).script_pubkey();
    let parent = Transaction {
        version: 2,
        lock_time: 0,
        input: vec![TxIn::default()],
        output: vec![TxOut {
            value: 3_000_000,
            script_pubkey: script.clone(),
        }],
        special_transaction_payload: None,
    };
    let mut tx = parent.clone();
    tx.input[0].previous_output = OutPoint::new(parent.txid(), 0);
    tx.output[0].value -= 1_920_000;
    let mut lengths = std::collections::BTreeSet::new();
    for lock_time in 0..64 {
        tx.lock_time = lock_time;
        let mut psbt = Psbt::from_unsigned_tx(tx.clone()).unwrap();
        psbt.inputs[0].non_witness_utxo = Some(parent.clone());
        check_fee(&psbt, &dw_psbt::analyze(&psbt, Network::Testnet)).unwrap();
        let hash = dashcore::sighash::SighashCache::new(&tx)
            .legacy_signature_hash(0, &script, 1)
            .unwrap();
        let signature = secret.sign_ecdsa(Message::from_digest(*hash.as_byte_array()));
        let mut signed = tx.clone();
        signed.input[0].script_sig = dashcore::blockdata::script::Builder::new()
            .push_slice(dashcore::ecdsa::Signature::sighash_all(signature).serialize())
            .push_key(&public)
            .into_script();
        let len = signed.input[0].script_sig.len();
        assert_eq!(super::check_final_fee(&psbt, &signed).is_ok(), len == 107);
        lengths.insert(len);
        if lengths.contains(&106) && lengths.contains(&107) {
            return;
        }
    }
    panic!("missing signature lengths: {lengths:?}");
}

pub(super) fn check_fee(psbt: &Psbt, analysis: &dw_psbt::Analysis) -> Result<(), EngineError> {
    let fee = analysis.fee.ok_or(PsbtFailure::FeeUnknown)?;
    if fee > super::super::MAX_TX_FEE {
        return Err(PsbtFailure::AbsurdFee { fee }.into());
    }
    let max_signed_size = analysis.estimated_size.saturating_add(psbt.inputs.len());
    super::check_fee_rate(fee.saturating_mul(1000) / max_signed_size.max(1) as u64)
}

impl NetworkSession {
    pub async fn trezor_account(self: &Arc<Self>) -> Result<(String, String), EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            this.pending_trezor.lock().unwrap().take();
            let network = this.network.core_network();
            let epoch = this.vault.epoch();
            let (key, address) = this
                .hardware_request(epoch, move |cancelled| dw_hw::pair(network, cancelled))
                .await?;
            *this.pending_trezor.lock().unwrap() = Some((key, std::time::Instant::now()));
            Ok((key.to_string(), address.to_string()))
        })
        .await
    }

    async fn hardware_request<Value: Send + 'static>(
        self: &Arc<Self>,
        epoch: u64,
        action: impl FnOnce(&dyn Fn() -> bool) -> Result<Value, HardwareError> + Send + 'static,
    ) -> Result<Value, EngineError> {
        let this = Arc::clone(self);
        let result = tokio::task::spawn_blocking(move || {
            action(&|| this.gate.is_closed() || this.vault.epoch() != epoch)
        })
        .await?;
        if self.vault.epoch() != epoch || self.gate.is_closed() {
            return Err(VaultError::Locked.into());
        }
        Ok(result?)
    }

    pub(super) async fn hardware_key(&self, id: WalletId) -> Result<ExtendedPubKey, EngineError> {
        self.refuse_while_restored()?;
        self.device_account_key(id).await
    }

    pub(crate) async fn device_account_key(
        &self,
        id: WalletId,
    ) -> Result<ExtendedPubKey, EngineError> {
        self.require_wallet(&id)?;
        if self.vault.has_wallet_secret(&id.0) {
            return Err(HardwareError::Unsupported.into());
        }
        let manager = self.manager()?;
        let wallets = manager.wallet_manager_arc();
        let wallets = wallets.read().await;
        let key = wallets
            .get_wallet(&id.0)
            .and_then(|wallet| wallet.accounts.standard_bip44_accounts.get(&0))
            .ok_or(HardwareError::Unsupported)?
            .account_xpub;
        let network = self.network.core_network();
        if key.network != network || watch_only_wallet_id(&key, network) != id {
            return Err(HardwareError::Mismatch.into());
        }
        Ok(key)
    }

    async fn hardware_address(
        &self,
        id: WalletId,
        text: String,
    ) -> Result<(Address, DerivationPath), EngineError> {
        let address = Address::from_str(&text)
            .ok()
            .and_then(|parsed| parsed.require_network(self.network.core_network()).ok())
            .ok_or_else(|| EngineError::InvalidAddress(text.clone()))?;
        let wallet = self.wallet(&id).await?;
        let state = crate::wallet_read::info_of(&wallet).await?;
        let path = own_funds_address_info(&state.core_wallet, &address)
            .ok_or(EngineError::AddressNotMine(text))?
            .path;
        Ok((address, path))
    }

    pub async fn trezor_verify_address(
        self: &Arc<Self>,
        id: WalletId,
        address: String,
    ) -> Result<(), EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            let epoch = this.vault.epoch();
            let key = this.device_account_key(id).await?;
            let (address, path) = this.hardware_address(id, address).await?;
            this.hardware_request(epoch, move |cancelled| {
                dw_hw::verify_address(&key, &path, &address, cancelled)
            })
            .await?;
            this.require_wallet(&id)?;
            Ok(())
        })
        .await
    }

    pub async fn trezor_sign_message(
        self: &Arc<Self>,
        id: WalletId,
        address: String,
        message: Vec<u8>,
        grant_id: String,
    ) -> Result<String, EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            let key = this.hardware_key(id).await?;
            let epoch = this.vault.epoch();
            this.vault
                .check_grant(&grant_id, GrantKind::SignMessage, Some(&id.0))?;
            dw_hw::validate_message(&message)?;
            let (address, path) = this.hardware_address(id, address).await?;
            this.vault
                .redeem_grant(&grant_id, GrantKind::SignMessage, Some(&id.0))?;
            let signature = this
                .hardware_request(epoch, move |cancelled| {
                    dw_hw::sign_message(&key, &path, &address, &message, cancelled)
                })
                .await?;
            this.require_wallet(&id)?;
            Ok(signature)
        })
        .await
    }

    pub(super) async fn hardware_coins(
        &self,
        id: WalletId,
        psbt: &Psbt,
    ) -> Result<(), EngineError> {
        let wallet = self.wallet(&id).await?;
        let fence = self.coin_fence(id).await?;
        self.replay_guard(id, 0).await?;
        let snapshot = self.coin_snapshot(&fence, &wallet).await?;
        let state = crate::wallet_read::info_of(&wallet).await?;
        let excluded = self.hub.recovery_exclusions(id, &state.core_wallet);
        let unresolved = self.leases.unresolved_lock_inputs(id);
        check_held_inputs(&psbt.unsigned_tx, &snapshot, &excluded, &unresolved)?;
        for (index, input) in psbt.unsigned_tx.input.iter().enumerate() {
            let spent = dw_psbt::spent_output(psbt, index).ok_or(PsbtFailure::FeeUnknown)?;
            if !snapshot.coins.iter().any(|coin| {
                coin.send_account
                    && coin.utxo.outpoint == input.previous_output
                    && coin.utxo.value() == spent.value
                    && coin.utxo.address.script_pubkey() == spent.script_pubkey
                    && coin.utxo.is_spendable(snapshot.height)
            }) {
                return Err(
                    super::super::SendFailure::OutpointUnavailable(input.previous_output).into(),
                );
            }
        }
        Ok(())
    }

    pub async fn trezor_sign_psbt(
        self: &Arc<Self>,
        id: WalletId,
        psbt: Psbt,
        grant_id: String,
    ) -> Result<Psbt, EngineError> {
        self.sign_device_payment(id, psbt, grant_id, dw_hw::sign)
            .await
    }

    pub(in crate::send) async fn sign_device_payment(
        self: &Arc<Self>,
        id: WalletId,
        psbt: Psbt,
        grant_id: String,
        sign: impl FnOnce(
            &ExtendedPubKey,
            Psbt,
            &dw_psbt::KeyPaths,
            Option<(usize, DerivationPath)>,
            &dyn Fn() -> bool,
        ) -> Result<Psbt, HardwareError>
        + Send
        + 'static,
    ) -> Result<Psbt, EngineError> {
        let this = Arc::clone(self);
        self.on_runtime(async move {
            let _op = this.enter().await?;
            let key = this.hardware_key(id).await?;
            let epoch = this.vault.epoch();
            this.vault
                .check_grant(&grant_id, GrantKind::Spend, Some(&id.0))?;
            dw_hw::validate_shape(&psbt)?;
            check_fee(&psbt, &dw_psbt::analyze(&psbt, key.network))?;
            let wallet = this.wallet(&id).await?;
            let (owned, change) = {
                let state = crate::wallet_read::info_of(&wallet).await?;
                let info = &state.core_wallet;
                let change =
                    psbt.unsigned_tx
                        .output
                        .iter()
                        .enumerate()
                        .find_map(|(index, output)| {
                            let address =
                                Address::from_script(&output.script_pubkey, key.network).ok()?;
                            let path = own_funds_address_info(info, &address)?.path;
                            matches!(path.as_ref().get(3), Some(ChildNumber::Normal { index: 1 }))
                                .then_some((index, path))
                        });
                (ownership(info, &psbt, key.network), change)
            };
            dw_hw::validate_payment(&key, &psbt, &owned.paths, change.clone())?;
            let outflow = owned.outflow(&psbt).ok_or(PsbtFailure::FeeUnknown)?;
            this.hardware_coins(id, &psbt).await?;
            let max_duffs = this
                .vault
                .redeem_grant(&grant_id, GrantKind::Spend, Some(&id.0))?
                .max_duffs()
                .unwrap_or(0);
            if outflow > max_duffs {
                return Err(PsbtFailure::GrantExceeded { max_duffs }.into());
            }
            let signed = this
                .hardware_request(epoch, move |cancelled| {
                    sign(&key, psbt, &owned.paths, change, cancelled)
                })
                .await?;
            let tx = dw_psbt::extract(&signed).map_err(PsbtFailure::from)?;
            super::check_final_fee(&signed, &tx)?;
            this.hardware_coins(id, &signed).await?;
            if this.vault.epoch() != epoch {
                return Err(VaultError::Locked.into());
            }
            Ok(signed)
        })
        .await
    }
}
