//! Pending spend authorization comes from the pinned key-wallet verifier.

pub(crate) use dashcore::blockdata::constants::MAX_SCRIPT_SIZE;
pub(crate) use key_wallet::transaction_checking::verify_input_authorization;
