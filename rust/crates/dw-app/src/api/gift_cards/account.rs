use zeroize::Zeroizing;

use super::piggy::ACCESS_REFUSED;
use super::store::{AccessToken, Account, Change, PiggySession};
use super::{Context, GiftAccount, GiftSignup, GiftStoredAccount, fail};
use crate::error::AppError;

impl Context<'_> {
    pub async fn account_status(&self) -> Result<GiftAccount, AppError> {
        let book = self.store.read().await?;
        if let Some(pending) = &book.pending {
            return Ok(GiftAccount::CodeSent {
                email: pending.signup.email.clone(),
            });
        }
        let Some(account) = book.active_account() else {
            return Ok(GiftAccount::SignedOut);
        };
        let email = account.signup.email.clone();
        if book.auto_resume && self.resume(account, book.session.as_ref()).await.is_ok() {
            return Ok(GiftAccount::SignedIn { email });
        }
        Ok(GiftAccount::CanSignIn {
            email,
            auto_resume: false,
        })
    }

    pub async fn stored_accounts(&self) -> Result<Vec<GiftStoredAccount>, AppError> {
        let book = self.store.read().await?;
        let active = book.active.as_deref();
        Ok(book
            .accounts
            .iter()
            .map(|a| {
                let id = a.key();
                GiftStoredAccount {
                    active: active == Some(id.as_str()),
                    email: a.signup.email.clone(),
                    id,
                }
            })
            .collect())
    }

    pub async fn signup(
        &self,
        info: GiftSignup,
        terms_accepted: bool,
    ) -> Result<GiftAccount, AppError> {
        if !terms_accepted {
            return Err(fail("Accept the PiggyCards terms and conditions first."));
        }
        let info = info.checked()?;
        let book = self.store.read().await?;
        if book
            .session
            .as_ref()
            .and_then(|session| session.access.live())
            .is_some()
        {
            return Err(fail("Sign out of PiggyCards before changing accounts."));
        }
        let created = self.piggy.signup(&info).await?;
        if created.user_id.trim().is_empty() || created.user_id.len() > 128 {
            return Err(fail("PiggyCards did not return a user ID."));
        }
        let account = Account {
            signup: info,
            user_id: created.user_id,
            password: created.generated_password,
        };
        if account.password.is_some() {
            self.activate(account).await
        } else {
            self.store.write(&[Change::Pending(Some(&account))]).await?;
            Ok(GiftAccount::CodeSent {
                email: account.signup.email,
            })
        }
    }

    pub async fn verify_email(&self, code: Zeroizing<String>) -> Result<GiftAccount, AppError> {
        let mut pending = (self.store.read().await?.pending)
            .ok_or_else(|| fail("Request an email code first."))?;
        let code = code.trim();
        if !(4..=12).contains(&code.len()) || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err(fail("Enter the code from your PiggyCards email."));
        }
        pending.password = Some(self.piggy.verify(&pending.signup.email, code).await?);
        self.activate(pending).await
    }

    async fn activate(&self, account: Account) -> Result<GiftAccount, AppError> {
        self.store
            .write(&[
                Change::Account(&account),
                Change::Pending(None),
                Change::Active(Some(account.key())),
                Change::Session(None),
                Change::AutoResume(false),
            ])
            .await?;
        self.finish_sign_in(&account).await
    }

    async fn fetch_token(&self, account: &Account) -> Result<AccessToken, AppError> {
        let (access, expires_in) = self
            .piggy
            .login(&account.user_id, password(account)?)
            .await?;
        Ok(AccessToken::new(access, expires_in, 15))
    }

    async fn resume(
        &self,
        account: &Account,
        session: Option<&PiggySession>,
    ) -> Result<Zeroizing<String>, AppError> {
        if let Some(session) = session
            && let Some(access) = session.access.live()
        {
            self.cards
                .keep_token(self.store.scope(), account.key(), session.access.clone());
            return Ok(access);
        }
        let token = self.fetch_token(account).await?;
        let access = token.value.clone();
        let session = PiggySession {
            account: account.key(),
            access: token,
        };
        self.store.write(&[Change::Session(Some(&session))]).await?;
        self.cards
            .keep_token(self.store.scope(), account.key(), session.access);
        Ok(access)
    }

    /// Signs in to the active account, or to `account` (one of this
    /// wallet's stored accounts), which becomes the active one.
    pub async fn sign_in(&self, account: Option<String>) -> Result<GiftAccount, AppError> {
        let book = self.store.read().await?;
        let key = account
            .or(book.active.clone())
            .ok_or_else(|| fail("Set up a PiggyCards account first."))?;
        let account = book
            .account(&key)
            .ok_or_else(|| fail("Set up a PiggyCards account first."))?;
        self.finish_sign_in(account).await
    }

    async fn finish_sign_in(&self, account: &Account) -> Result<GiftAccount, AppError> {
        let key = account.key();
        let session = PiggySession {
            account: key.clone(),
            access: self.fetch_token(account).await?,
        };
        self.store
            .write(&[
                Change::Pending(None),
                Change::Active(Some(key.clone())),
                Change::AutoResume(true),
                Change::Session(Some(&session)),
            ])
            .await?;
        self.cards.forget_tokens(&self.store.scope());
        self.cards
            .keep_token(self.store.scope(), key, session.access);
        Ok(GiftAccount::SignedIn {
            email: account.signup.email.clone(),
        })
    }

    pub async fn sign_out(&self) -> Result<GiftAccount, AppError> {
        self.cards.forget_tokens(&self.store.scope());
        self.store
            .write(&[
                Change::Pending(None),
                Change::AutoResume(false),
                Change::Session(None),
            ])
            .await?;
        self.account_status().await
    }

    /// The active account and an access token for it.
    pub async fn active_session(&self) -> Result<(Account, Zeroizing<String>), AppError> {
        let book = self.store.read().await?;
        let account = book
            .active_account()
            .filter(|_| book.auto_resume)
            .ok_or_else(|| fail("Sign in to PiggyCards first."))?
            .clone();
        let access = self.resume(&account, book.session.as_ref()).await?;
        Ok((account, access))
    }

    pub async fn read_with_access<T, F, Fut>(&self, mut read: F) -> Result<T, AppError>
    where
        F: FnMut(Zeroizing<String>) -> Fut,
        Fut: std::future::Future<Output = Result<T, AppError>>,
    {
        let (account, access) = self.active_session().await?;
        let first = read(access).await;
        if !first
            .as_ref()
            .is_err_and(|error| error.message == ACCESS_REFUSED)
        {
            return first;
        }
        self.cards.forget_tokens(&self.store.scope());
        self.store.write(&[Change::Session(None)]).await?;
        let renewed = match self.resume(&account, None).await {
            Err(error) if error.message == ACCESS_REFUSED => {
                self.store.write(&[Change::AutoResume(false)]).await?;
                return Err(error);
            }
            result => result?,
        };
        let result = read(renewed).await;
        if result
            .as_ref()
            .is_err_and(|error| error.message == ACCESS_REFUSED)
        {
            self.cards.forget_tokens(&self.store.scope());
            self.store
                .write(&[Change::Session(None), Change::AutoResume(false)])
                .await?;
        }
        result
    }

    /// An access token for `account`, signing in again with its stored
    /// password when the last one expired or this process has none: an
    /// order of an account that is not the active one stays reachable. The
    /// account's sign-in state does not change.
    pub async fn access(&self, account: &Account) -> Result<Zeroizing<String>, AppError> {
        match self.cards.live_token(&self.store.scope(), &account.key()) {
            Some(access) => Ok(access),
            None => {
                let book = self.store.read().await?;
                if book.auto_resume && book.active.as_deref() == Some(account.key().as_str()) {
                    return self.resume(account, book.session.as_ref()).await;
                }
                let token = self.fetch_token(account).await?;
                let access = token.value.clone();
                self.cards
                    .keep_token(self.store.scope(), account.key(), token);
                Ok(access)
            }
        }
    }
}

fn password(account: &Account) -> Result<&str, AppError> {
    account
        .password
        .as_deref()
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| fail("Verify your PiggyCards email before signing in."))
}
