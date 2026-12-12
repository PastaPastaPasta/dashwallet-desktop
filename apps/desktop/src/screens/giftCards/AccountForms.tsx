import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isAppError } from "../../api/backend";
import type { BitrefillAccount, CtxAccount, GiftAccount, GiftStoredAccount } from "../../api/generated/types";
import { useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { SelectMenu } from "../../components/SelectMenu";
import { useT } from "../../i18n";
import { FormField } from "../pay/form";

const US_STATE_CHOICES = "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY"
  .split(" ")
  .map((state) => ({ value: state, label: state }));

/** Providers the user explicitly signed out of during this app session, so auto-resume respects sign-out. */

function problem(error: unknown, fallback: string): string {
  return isAppError(error) ? error.message : fallback;
}

export function PiggyAccountPanel({
  walletId,
  status,
  stored,
  compact = false,
  onSignedIn,
}: {
  walletId: string;
  status: GiftAccount;
  stored: readonly GiftStoredAccount[];
  compact?: boolean;
  onSignedIn?: () => void;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const accountKey = ["giftCards", walletId, "account"] as const;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [another, setAnother] = useState(false);
  const [terms, setTerms] = useState(false);
  const [usState, setUsState] = useState("");
  const [missingState, setMissingState] = useState(false);
  const working = useRef(false);

  async function run(action: () => Promise<GiftAccount>, explicitSignOut = false) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      if (explicitSignOut) {
        client.removeQueries({ queryKey: ["giftCards", walletId, "detail"] });
        client.removeQueries({ queryKey: ["giftCards", walletId, "orders"] });
      }
      client.setQueryData(accountKey, next);
      setAnother(false);
      setTerms(false);
      void client.invalidateQueries({ queryKey: ["giftCards", walletId, "accounts"] });
      if (next.kind === "signedIn") {
        void client.invalidateQueries({ queryKey: ["giftCards", walletId] });
        onSignedIn?.();
      }
    } catch (e) {
      setError(problem(e, t("giftCards.providerError")));
      void client.invalidateQueries({ queryKey: accountKey });
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  const wrapperClass = compact ? "gift-inline-auth form-stack" : "card-l1 gift-panel form-stack";

  return (
    <div className={wrapperClass} data-testid="piggy-account-panel">
      {error && <p className="form-problem" role="alert">{error}</p>}
      {status.kind === "signedIn" ? (
        <div className="gift-account-head">
          <div className="form-head">
            <h3>{t("giftCards.piggyName")}</h3>
            <p className="field-hint">{t("giftCards.account", { email: status.email })}</p>
          </div>
          <DashButton variant="tintedGray" size="small" disabled={busy} onClick={() => void run(() => b.giftCardSignOut(walletId), true)}>
            {t("giftCards.signOut")}
          </DashButton>
        </div>
      ) : status.kind === "codeSent" ? (
        <form
          key="code"
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            const code = new FormData(e.currentTarget).get("code");
            if (typeof code === "string") void run(() => b.giftCardVerifyEmail(walletId, code));
          }}
        >
          <h3>{compact ? t("giftCards.signInToComplete", { provider: t("giftCards.piggyName") }) : t("giftCards.piggyName")}</h3>
          <p className="field-hint">{t("giftCards.codeSent", { email: status.email })}</p>
          <FormField label={t("giftCards.emailCode")}>
            {(p) => <input {...p} name="code" required inputMode="numeric" pattern="[0-9]{4,12}" maxLength={12} autoComplete="one-time-code" />}
          </FormField>
          <div className="gift-actions">
            <DashButton type="submit" variant="filledBlue" disabled={busy}>{t("giftCards.verify")}</DashButton>
            <DashButton variant="tintedGray" disabled={busy} onClick={() => void run(() => b.giftCardSignOut(walletId), true)}>
              {t("giftCards.changeEmail")}
            </DashButton>
          </div>
        </form>
      ) : status.kind === "canSignIn" && !another ? (
        <>
          <div className="gift-account-head">
            <div className="form-head">
              <h3>{compact ? t("giftCards.signInToComplete", { provider: t("giftCards.piggyName") }) : t("giftCards.piggyName")}</h3>
              <p className="field-hint">{status.email}</p>
            </div>
          </div>
          <div className="gift-actions">
            <DashButton variant="filledBlue" disabled={busy} onClick={() => void run(() => b.giftCardSignIn(walletId, null))}>
              {t("giftCards.signIn")}
            </DashButton>
            <DashButton variant="tintedGray" disabled={busy} onClick={() => { setError(null); setAnother(true); }}>
              {t("giftCards.anotherAccount")}
            </DashButton>
          </div>
        </>
      ) : (
        <form
          key="signup"
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            // The state is a menu, not a field the form's own check reaches.
            const form = e.currentTarget;
            // Drawn before focus moves, so the menu is read out with its error.
            flushSync(() => setMissingState(!usState));
            if (!usState) return void form.querySelector<HTMLElement>('[data-testid="gift-state"]')?.focus();
            const fields = new FormData(e.currentTarget);
            const read = (name: string) => fields.get(name)?.toString() ?? "";
            void run(() =>
              b.giftCardSignup(
                walletId,
                { firstName: read("firstName"), lastName: read("lastName"), email: read("email"), state: read("state") },
                terms,
              ),
            );
          }}
        >
          <h3>{compact ? t("giftCards.signInToComplete", { provider: t("giftCards.piggyName") }) : t("giftCards.provider")}</h3>
          {stored.filter((a) => !a.active).length > 0 && (
            <div className="gift-stored">
              <span className="field-hint">{t("giftCards.storedAccounts")}</span>
              {stored
                .filter((a) => !a.active)
                .map((a) => (
                  <DashButton
                    key={a.id}
                    variant="tintedGray"
                    size="small"
                    disabled={busy}
                    onClick={() => void run(() => b.giftCardSignIn(walletId, a.id))}
                  >
                    {t("giftCards.signInAs", { email: a.email })}
                  </DashButton>
                ))}
            </div>
          )}
          <p className="field-hint">{t("giftCards.disclosure")}</p>
          <div className="gift-fields-grid">
            <FormField label={t("giftCards.firstName")}>
              {(p) => <input {...p} name="firstName" required maxLength={80} autoComplete="given-name" />}
            </FormField>
            <FormField label={t("giftCards.lastName")}>
              {(p) => <input {...p} name="lastName" required maxLength={80} autoComplete="family-name" />}
            </FormField>
            <FormField label={t("giftCards.email")}>
              {(p) => <input {...p} name="email" type="email" required maxLength={254} autoComplete="email" />}
            </FormField>
            <FormField label={t("giftCards.state")} error={missingState ? t("giftCards.chooseState") : null}>
              {(p) => (
                <>
                  <SelectMenu
                    id={p.id}
                    label={t("giftCards.state")}
                    value={usState}
                    options={US_STATE_CHOICES}
                    onChange={(state) => {
                      setUsState(state);
                      setMissingState(false);
                    }}
                    placeholder={t("giftCards.chooseState")}
                    testId="gift-state"
                    describedBy={p["aria-describedby"]}
                    invalid={missingState}
                  />
                  <input type="hidden" name="state" value={usState} />
                </>
              )}
            </FormField>
          </div>
          <div className="gift-terms">
            <DashButton
              variant="plainBlue"
              size="small"
              disabled={busy}
              onClick={() => {
                void b.giftCardOpenTerms().catch((e: unknown) => setError(problem(e, t("giftCards.providerError"))));
              }}
            >
              {t("giftCards.readTerms")}
            </DashButton>
            <label>
              <input type="checkbox" checked={terms} onChange={(e) => setTerms(e.currentTarget.checked)} />
              {t("giftCards.acceptTerms")}
            </label>
          </div>
          <div className="gift-actions">
            <DashButton type="submit" variant="filledBlue" disabled={busy || !terms}>{t("giftCards.sendCode")}</DashButton>
          </div>
        </form>
      )}
    </div>
  );
}

export function CtxAccountPanel({
  walletId,
  status,
  compact = false,
  onSignedIn,
}: {
  walletId: string;
  status: CtxAccount;
  compact?: boolean;
  onSignedIn?: () => void;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const accountKey = ["ctxGiftCards", walletId, "account"] as const;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loginEmail, setLoginEmail] = useState("");
  const working = useRef(false);

  async function run(action: () => Promise<CtxAccount>, explicitSignOut = false) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      if (explicitSignOut) {
        client.removeQueries({ queryKey: ["ctxGiftCards", walletId, "detail"] });
        client.removeQueries({ queryKey: ["ctxGiftCards", walletId, "orders"] });
      }
      client.setQueryData(accountKey, next);
      if (next.kind === "signedIn") {
        setLoginEmail("");
        void client.invalidateQueries({ queryKey: ["ctxGiftCards", walletId] });
        onSignedIn?.();
      }
    } catch (e) {
      setError(problem(e, t("giftCards.ctx.providerError")));
      void client.invalidateQueries({ queryKey: accountKey });
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  const wrapperClass = compact ? "gift-inline-auth form-stack" : "card-l1 gift-panel form-stack";

  return (
    <div className={wrapperClass} data-testid="ctx-account-panel">
      {error && <p className="form-problem" role="alert">{error}</p>}
      {status.kind === "signedIn" ? (
        <div className="gift-account-head">
          <div className="form-head">
            <h3>{t("giftCards.ctxName")}</h3>
            <p className="field-hint">{t("giftCards.ctx.account", { email: status.email })}</p>
          </div>
          <DashButton variant="tintedGray" size="small" disabled={busy} onClick={() => void run(() => b.ctxGiftCardSignOut(walletId), true)}>
            {t("giftCards.ctx.signOut")}
          </DashButton>
        </div>
      ) : status.kind === "canSignIn" ? (
        <>
          <div className="gift-account-head">
            <div className="form-head">
              <h3>{t("giftCards.ctxName")}</h3>
              <p className="field-hint">{status.email}</p>
            </div>
          </div>
          <div className="gift-actions">
            <DashButton variant="filledBlue" disabled={busy} onClick={() => void run(() => b.ctxGiftCardSignIn(walletId))}>
              {t("giftCards.ctx.signIn")}
            </DashButton>
            <DashButton variant="tintedGray" disabled={busy} onClick={() => void run(() => b.ctxGiftCardSignOut(walletId), true)}>
              {t("giftCards.anotherAccount")}
            </DashButton>
          </div>
        </>
      ) : loginEmail ? (
        <form
          key="code"
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            const code = new FormData(e.currentTarget).get("code");
            if (typeof code === "string") void run(() => b.ctxGiftCardVerify(walletId, loginEmail, code));
          }}
        >
          <h3>{compact ? t("giftCards.signInToComplete", { provider: t("giftCards.ctxName") }) : t("giftCards.ctxName")}</h3>
          <p className="field-hint">{t("giftCards.ctx.codeSent", { email: loginEmail })}</p>
          <FormField label={t("giftCards.ctx.emailCode")}>
            {(p) => <input {...p} name="code" required inputMode="numeric" pattern="[0-9]{4,12}" maxLength={12} autoComplete="one-time-code" />}
          </FormField>
          <div className="gift-actions">
            <DashButton type="submit" variant="filledBlue" disabled={busy}>{t("giftCards.ctx.verify")}</DashButton>
            <DashButton variant="tintedGray" disabled={busy} onClick={() => { setLoginEmail(""); setError(null); }}>
              {t("giftCards.changeEmail")}
            </DashButton>
          </div>
        </form>
      ) : (
        <form
          key="email"
          className="form-stack"
          onSubmit={async (e) => {
            e.preventDefault();
            const email = new FormData(e.currentTarget).get("email")?.toString().trim() ?? "";
            if (!email || working.current) return;
            working.current = true;
            setBusy(true);
            setError(null);
            try {
              await b.ctxGiftCardLogin(email);
              setLoginEmail(email);
            } catch (err) {
              setError(problem(err, t("giftCards.ctx.providerError")));
            } finally {
              working.current = false;
              setBusy(false);
            }
          }}
        >
          <h3>{compact ? t("giftCards.signInToComplete", { provider: t("giftCards.ctxName") }) : t("giftCards.ctxName")}</h3>
          <p className="field-hint">{compact ? t("giftCards.signInPrompt", { provider: t("giftCards.ctxName") }) : t("giftCards.ctxSignInHint")}</p>
          <FormField label={t("giftCards.ctx.email")}>
            {(p) => <input {...p} name="email" type="email" required maxLength={254} autoComplete="email" />}
          </FormField>
          <div className="gift-actions">
            <DashButton type="submit" variant="filledBlue" disabled={busy}>{t("giftCards.ctx.sendCode")}</DashButton>
          </div>
        </form>
      )}
    </div>
  );
}

export function useBitrefillAuth(walletId: string, onSignedIn?: () => void) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const accountKey = ["bitrefillGiftCards", walletId, "account"] as const;
  const [signingIn, setSigningIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);
  const signingInRef = useRef(false);
  const cancelledRef = useRef(false);

  useEffect(
    () => () => {
      if (signingInRef.current) {
        cancelledRef.current = true;
        void b.bitrefillGiftCardCancelSignIn(walletId).catch(() => undefined);
      }
    },
    [b, walletId],
  );

  const startSignIn = async () => {
    if (working.current) return;
    working.current = true;
    signingInRef.current = true;
    cancelledRef.current = false;
    setSigningIn(true);
    setBusy(true);
    setError(null);
    try {
      const next = await b.bitrefillGiftCardSignIn(walletId);
      client.setQueryData(accountKey, next);
      void client.invalidateQueries({ queryKey: ["bitrefillGiftCards", walletId] });
      if (next.kind === "signedIn") onSignedIn?.();
    } catch (e) {
      if (!cancelledRef.current) {
        setError(problem(e, t("giftCards.bitrefill.providerError")));
      }
      void client.invalidateQueries({ queryKey: accountKey });
    } finally {
      working.current = false;
      signingInRef.current = false;
      cancelledRef.current = false;
      setSigningIn(false);
      setBusy(false);
    }
  };

  const cancelSignIn = () => {
    cancelledRef.current = true;
    void b.bitrefillGiftCardCancelSignIn(walletId).catch(() => undefined);
  };

  const signOut = async () => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await b.bitrefillGiftCardSignOut(walletId);
      client.setQueryData(accountKey, next);
      void client.invalidateQueries({ queryKey: ["bitrefillGiftCards", walletId] });
    } catch (e) {
      setError(problem(e, t("giftCards.bitrefill.providerError")));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  return { signingIn, busy, error, startSignIn, cancelSignIn, signOut };
}

export function BitrefillAccountPanel({
  walletId,
  status,
  compact = false,
  onSignedIn,
}: {
  walletId: string;
  status: BitrefillAccount;
  compact?: boolean;
  onSignedIn?: () => void;
}) {
  const t = useT();
  const { signingIn, busy, error, startSignIn, cancelSignIn, signOut } = useBitrefillAuth(walletId, onSignedIn);

  const wrapperClass = compact ? "gift-inline-auth form-stack" : "card-l1 gift-panel form-stack";

  return (
    <div className={wrapperClass} data-testid="bitrefill-account-panel">
      {error && <p className="form-problem" role="alert">{error}</p>}
      {status.kind === "signedIn" ? (
        <div className="gift-account-head">
          <div className="form-head">
            <h3>{t("giftCards.bitrefillName")}</h3>
            <p className="field-hint">{t("giftCards.bitrefill.signedIn")}</p>
          </div>
          <DashButton variant="tintedGray" size="small" disabled={busy} onClick={() => void signOut()} data-testid="bitrefill-sign-out">
            {t("giftCards.bitrefill.signOut")}
          </DashButton>
        </div>
      ) : signingIn ? (
        <div className="form-stack">
          <h3>{t("giftCards.bitrefillName")}</h3>
          <p className="field-hint" role="status">{t("giftCards.bitrefill.signingIn")}</p>
          <div className="gift-actions">
            <DashButton variant="tintedGray" size="small" onClick={cancelSignIn} data-testid="bitrefill-cancel-sign-in">
              {t("giftCards.bitrefill.cancelSignIn")}
            </DashButton>
          </div>
        </div>
      ) : (
        <div className="form-stack">
          <div className="gift-account-head">
            <div className="form-head">
              <h3>{t("giftCards.bitrefillName")}</h3>
              <p className="field-hint">
                {status.kind === "canSignIn"
                  ? t("giftCards.bitrefill.canSignInHint")
                  : t("giftCards.bitrefill.guestHint")}
              </p>
            </div>
          </div>
          <div className="gift-actions">
            <DashButton variant="filledBlue" disabled={busy} onClick={() => void startSignIn()} data-testid="bitrefill-sign-in">
              {t("giftCards.bitrefill.signIn")}
            </DashButton>
          </div>
        </div>
      )}
    </div>
  );
}
