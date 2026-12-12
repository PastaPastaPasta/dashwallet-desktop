// Join DashPay (DASHPAY §4 `JoinDashPayViewModel`, F1; DP1-08): the intro (iOS
// `JoinDashPayScreen`), the readiness under it by status (J1–J7), and the FAQ. Username voting is
// explained on the name step, only for a name that goes to a vote.
// Create username opens the registration wizard (DP1-09, Registration.tsx) at its "Make your
// username private" step (C-funding F16, F19); while a registration
// goes on, one stopped with its funds committed, or this session's has a result to show, the page
// is its screen instead (D1, D12, D22). An invitation opened (`ui.invitation`, DP5-03) shows the
// claim screen (Claim.tsx) in place of the intro; its claim is the wizard's invitation mode.
// Routes.tsx re-exports the other pages; this one is imported directly, as it uses Routes' `Page`.

import { useEffect, useRef, useState } from "react";
import { notifyWhenRegistered, progressOffer } from "../../dashpay/alerts";
import type { IdentitySummary, NetworkInfo, ShieldedCheckName, ShieldedReadiness } from "../../api/generated/types";
import { useBackend, usePoolBalances } from "../../api/queries";
import { navigate, ui, useUi } from "../../app/ui";
import { useCoinJoinStatus, useMixingAction } from "../../coinjoin/queries";
import { ActionBar } from "../../components/ActionBar";
import { DashButton } from "../../components/basics";
import { DashMark } from "../../components/icons/dashMark";
import { PhoneDisclosure } from "../../components/PhoneDisclosure";
import { Sheet } from "../../components/sheet";
import { CLAIM_COPY, claimHasIdentity, claimRow } from "../../dashpay/claim";
import { useNamesRead, useRegistrations, useShieldedReadiness, useStatusInputs, useUsernameQuote } from "../../dashpay/queries";
import { temporaryOutcome } from "../../dashpay/instantOffer";
import { isExistingNamePair, namedModel, pendingModel, screenModel, type ScreenActionKind } from "../../dashpay/registration";
import { COPY, isWaitingForSync, JOIN_COPY, joinModel, shieldedFunds, type CardActionKind } from "../../dashpay/status";
import { headerModel, PROFILE_COPY } from "../../dashpay/profile";
import { profileAvatarKey } from "../../dashpay/profileQueries";
import { findFriends, openEditProfile } from "../../dashpay/welcome";
import { wizardFor } from "../../dashpay/wizard";
import { known } from "../../format/homeBalance";
import { t, useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { Page } from "../Routes";
import { AdvancedDisclosure } from "../../components/AdvancedDisclosure";
import { useCompact } from "../../app/layout";
import { Avatar } from "../contacts/Avatar";
import { DashPayFaqSheet } from "./AboutDashPay";
import { ClaimConfirmStep, ClaimScreen, InvitationPasteSheet } from "./Claim";
import { DashPayCard, defaultCardAction, moveToDashWallet } from "./DashPayCard";
import { chooseName, identityCardAction } from "./MyProfile";
import { RegistrationScreen, WizardSteps } from "./Registration";
import { ShareSheet, useCanShareUsername } from "./ShareSheet";

const JOIN_ICONS = {
  usernames: <path d="M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0Zm0-4v6a2.5 2.5 0 0 0 5 0v-2a9 9 0 1 0-4 7.5" />,
  friends: <path d="M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM2 20a7 6 0 0 1 14 0m3-13v6m-3-3h6" />,
  profile: <path d="M3 5h18v14H3zM6 15a3.5 3.5 0 0 1 7 0m-1.5-5.5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM15 10h3m-3 4h3" />,
  share: <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h4m-7 0v4h3m4 0h-.1M21 14h-.1" />,
};

function JoinIcon({ name }: { name: keyof typeof JOIN_ICONS }) {
  return <svg className="join-icon" viewBox="0 0 24 24" aria-hidden="true">{JOIN_ICONS[name]}</svg>;
}

function Membership({ walletId, main }: { walletId: string; main: IdentitySummary | undefined }) {
  const tr = useT();
  const [sharing, setSharing] = useState(false);
  const share = useRef<HTMLButtonElement>(null);
  const header = main && headerModel(main);
  const canShare = useCanShareUsername(walletId, main, header?.shareable ?? false);
  return (
    <section className="join-member">
      <div className="profile-header">
        <Avatar letters={header?.initials ?? ""} size="pane" identity={main?.identity} own avatarKey={main && profileAvatarKey(main.profile)} />
        <div className="profile-header-text">
          <h2 className="profile-name verbatim">{main?.profile?.displayName?.trim() || PROFILE_COPY.settings.joined}</h2>
          <p className="profile-username" data-testid="join-joined">{JOIN_COPY.joined(main?.mainName ?? null)}</p>
        </div>
        <DashButton variant="filledBlue" data-testid="join-profile" onClick={() => navigate("profile")}>{PROFILE_COPY.settings.profile}</DashButton>
      </div>
      <div className="join-shortcuts">
        <button type="button" data-testid="join-friends" onClick={() => findFriends(walletId)}>
          <JoinIcon name="friends" />
          <span className="join-feature-title">{tr("dashpay.registration.welcome.findFriends.title")}</span>
        </button>
        <button type="button" ref={share} data-testid="join-share" disabled={!canShare} onClick={() => setSharing(true)}>
          <JoinIcon name="share" />
          <span className="join-feature-title">{tr("dashpay.registration.welcome.share.title")}</span>
        </button>
      </div>
      {sharing && header?.shareable && main?.mainName && (
        <ShareSheet
          walletId={walletId}
          identity={main.identity}
          who={{ name: main.profile?.displayName?.trim() || null, username: main.mainName }}
          testId="join-share-sheet"
          returnFocus={() => share.current}
          onClose={() => setSharing(false)}
        />
      )}
    </section>
  );
}

function Intro() {
  useT();
  return (
    <div className="join-intro" data-testid="join-intro">
      <span className="join-hero" aria-hidden="true">
        <DashMark />
      </span>
      <h2 className="join-intro-headline">{JOIN_COPY.headline}</h2>
      <ul className="join-features" role="list">
        {JOIN_COPY.features.map((feature) => (
          <li key={feature.kind} className="join-feature">
            <JoinIcon name={feature.kind} />
            <span className="join-feature-title">{feature.title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const READINESS_COPY = {
  poolActive: { get title() { return t("dashpay.join.shieldedReadiness.checks.poolActive.title"); }, get ready() { return t("dashpay.join.shieldedReadiness.checks.poolActive.ready"); }, get notReady() { return t("dashpay.join.shieldedReadiness.checks.poolActive.notReady"); } },
  featureOn: { get title() { return t("dashpay.join.shieldedReadiness.checks.featureOn.title"); }, get ready() { return t("dashpay.join.shieldedReadiness.checks.featureOn.ready"); }, get notReady() { return t("dashpay.join.shieldedReadiness.checks.featureOn.notReady"); } },
  denomination: { get title() { return t("dashpay.join.shieldedReadiness.checks.denomination.title"); }, get ready() { return t("dashpay.join.shieldedReadiness.checks.denomination.ready"); }, get notReady() { return t("dashpay.join.shieldedReadiness.checks.denomination.notReady"); } },
  balance: { get title() { return t("dashpay.join.shieldedReadiness.checks.balance.title"); }, get ready() { return t("dashpay.join.shieldedReadiness.checks.balance.ready"); }, get notReady() { return t("dashpay.join.shieldedReadiness.checks.balance.notReady"); } },
  noUnsettledSpend: { get title() { return t("dashpay.join.shieldedReadiness.checks.noUnsettledSpend.title"); }, get ready() { return t("dashpay.join.shieldedReadiness.checks.noUnsettledSpend.ready"); }, get notReady() { return t("dashpay.join.shieldedReadiness.checks.noUnsettledSpend.notReady"); } },
  synced: { get title() { return t("dashpay.join.shieldedReadiness.checks.synced.title"); }, get ready() { return t("dashpay.join.shieldedReadiness.checks.synced.ready"); }, get notReady() { return t("dashpay.join.shieldedReadiness.checks.synced.notReady"); } },
  rested: { get title() { return t("dashpay.join.shieldedReadiness.checks.rested.title"); }, get ready() { return t("dashpay.join.shieldedReadiness.checks.rested.ready"); }, get notReady() { return t("dashpay.join.shieldedReadiness.checks.rested.notReady"); } },
  poolSize: { get title() { return t("dashpay.join.shieldedReadiness.checks.poolSize.title"); }, get ready() { return t("dashpay.join.shieldedReadiness.checks.poolSize.ready"); }, get notReady() { return t("dashpay.join.shieldedReadiness.checks.poolSize.notReady"); } },
} satisfies Record<ShieldedCheckName, { title: string; ready: string; notReady: string }>;

function ShieldedReadinessCard({ readiness }: { readiness: ShieldedReadiness }) {
  const tr = useT();
  const ready = readiness.denomination !== null && readiness.checks.every((check) => check.ready);
  const checkState = (name: ShieldedCheckName) => readiness.checks.find((check) => check.check === name)?.ready === true;
  return (
    <section className="join-shielded-readiness card-l1" data-testid="join-shielded-readiness" data-ready={ready}>
      <h2 className="join-shielded-readiness-title">{tr("dashpay.join.shieldedReadiness.title")}</h2>
      <p className="join-line" data-testid="join-shielded-readiness-summary">
        {ready ? tr("dashpay.join.shieldedReadiness.ready") : tr("dashpay.join.shieldedReadiness.waiting")}
      </p>
      <PhoneDisclosure label={tr("dashpay.mobile.readinessDetails")} testId="join-shielded-details">
        <ul className="join-shielded-checks" role="list">
          {readiness.checks.map(({ check: name }) => {
            const ok = checkState(name);
            const copy = READINESS_COPY[name];
            return (
              <li key={name} className="join-shielded-check" data-testid={`join-shielded-check-${name}`} data-ready={ok}>
                <span className="join-shielded-check-title">{copy.title}</span>{" "}
                <span className="join-shielded-check-state">{ok ? copy.ready : copy.notReady}</span>
              </li>
            );
          })}
        </ul>
        {readiness.poolNotes !== null && <p className="field-hint" data-testid="join-shielded-pool-notes">{tr("dashpay.join.shieldedReadiness.poolNotes", { notes: readiness.poolNotes, required: readiness.poolRequired })}</p>}
      </PhoneDisclosure>
    </section>
  );
}
export function JoinDashPayPage({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const tr = useT();
  const invitation = useUi((s) => s.invitation);
  const b = useBackend();
  const wiz = useModel(wizardFor(b, walletId));
  const { inputs, retry } = useStatusInputs(walletId, network);
  const { status } = inputs;
  const waitingForSync = isWaitingForSync(status);
  const joining = status?.kind === "noIdentity" && status.reason !== "watchOnly";
  const compact = useCompact();
  const coinJoin = useCoinJoinStatus(walletId, joining);
  const quote = useUsernameQuote(walletId, joining);
  const readiness = useShieldedReadiness(walletId, joining && network.kind !== "mainnet");
  const pools = usePoolBalances(walletId);
  const shielded = network.kind === "mainnet" ? { offered: false, enough: false, duffs: null } : shieldedFunds(readiness, known(pools.shielded) ? pools.shielded : null);
  const model = joinModel(inputs, quote?.totalDuffs ?? null, quote?.availableDuffs ?? null, shielded);
  const [sheet, setSheet] = useState<"faq" | "invitation" | null>(null);
  const [mixPrompt, setMixPrompt] = useState(false);
  const continueFromCore = () => {
    const mixer = coinJoin.isSuccess ? coinJoin.data : undefined;
    if (mixer?.state === "idle" && mixer.unavailable === null && mixer.balances.anonymizable > 0) setMixPrompt(true);
    else wiz.withoutPrivacy();
  };
  // The row shown: this session's (until Done), else the one the status says goes on (D12), else
  // one that stopped for good with its funds committed, which the status no longer names but
  // which still blocks a start (D22).
  const rows = useRegistrations(walletId);
  const stopped = rows.data?.findLast((r) => r.phase === "failed" && r.fundsCommitted && r.failure?.retryable === false);
  // DP5-03 D5: the invitation's own claim first, whatever its status says.
  const claim = invitation ? claimRow(rows.data, invitation.linkId) : undefined;
  const extra = rows.data?.findLast((r) => isExistingNamePair(r) && r.phase !== "done" && (!r.failure || r.failure.retryable));
  const draft =
    wiz.draft ?? claim?.draft ?? (status?.kind === "registering" ? status.draft : extra?.draft ?? (status?.kind === "noIdentity" ? stopped?.draft : undefined) ?? null);
  const row = draft === null ? undefined : rows.data?.find((r) => r.draft === draft);
  // What became of the row's temporary name, from a names read since it reached its contest.
  const namesRead = useNamesRead(walletId, row);
  // An instant username registered this session from credits (D13) while the own vote runs.
  const instantFor =
    wiz.named?.result.kind === "registered" && wiz.mode.kind === "credits" && wiz.mode.instant === true && status?.kind === "contestPending" ? status.label : null;
  // Add username on an existing identity: not a join (issue 1776).
  const pageTitle = (row ? isExistingNamePair(row) : wiz.mode.kind === "credits" && wiz.mode.extra === true) ? PROFILE_COPY.addUsername : undefined;
  const shown = row?.draft;
  useEffect(() => {
    if (shown !== undefined) wiz.adopt(shown);
  }, [wiz, shown]);
  // A draft of this session's missing from a read (D23) is read once more; still missing (it was
  // discarded elsewhere), the page is the Join page again (review r2 L2).
  const missing = wiz.draft !== null && !wiz.named && rows.isSuccess && !row ? wiz.draft : null;
  const { refetch } = rows;
  useEffect(() => {
    if (missing === null) return;
    let live = true;
    void refetch().then((r) => {
      if (live && r.isSuccess && wiz.draft === missing && !r.data.some((x) => x.draft === missing)) wiz.close();
    });
    return () => {
      live = false;
    };
  }, [wiz, missing, refetch]);

  const moveToCore = () => moveToDashWallet(b, walletId);
  const onAction = (kind: CardActionKind) => {
    if (kind === "chooseName" && inputs.main) return wiz.begin({ kind: "credits", identity: inputs.main.identity });
    if (identityCardAction(b, walletId, inputs.main, kind, model.kind === "card" ? model.card : null)) return;
    return defaultCardAction(kind, retry, moveToCore);
  };
  // A claim seen through leaves the claim screen too.
  const leave = () => {
    if (row?.invitation) ui.set({ invitation: null });
    wiz.close();
  };
  const onScreenAction = (kind: ScreenActionKind) => {
    switch (kind) {
      case "home":
        // A phone that shows notifications asks once, then posts one when the name is ready.
        if (row && progressOffer(!isExistingNamePair(row)) === "notify") void notifyWhenRegistered(walletId, row.label);
        return navigate("home");
      case "unlock":
      case "repair":
      case "moveToCore":
        return defaultCardAction(kind, retry, moveToCore);
      case "continue":
        return void (row && wiz.resume(row));
      case "finish":
        return void wiz.finish();
      case "another":
        return void wiz.another(row ?? null);
      case "reviewName": {
        if (!row?.identity) return;
        if (row.temporaryLabel !== null && isExistingNamePair(row)) {
          const returnTo = wiz.mode.kind === "credits" ? wiz.mode.returnTo : "profile";
          wiz.begin({ kind: "credits", identity: row.identity, extra: true, returnTo });
          wiz.setLabel(row.label);
          wiz.createInstant(row.temporaryLabel);
          return wiz.confirmInstant();
        }
        wiz.begin({ kind: "credits", identity: row.identity });
        wiz.setLabel(row.label);
        return wiz.next();
      }
      case "instantRetry":
        if (!row?.identity || !row.temporaryLabel) return;
        if (isExistingNamePair(row)) {
          const returnTo = wiz.mode.kind === "credits" ? wiz.mode.returnTo : "profile";
          wiz.begin({ kind: "credits", identity: row.identity, instant: true, extra: true, returnTo });
          return wiz.setLabel(row.temporaryLabel);
        }
        wiz.close();
        return chooseName(b, walletId, row.identity, true, row.temporaryLabel);
      case "reconfirm":
        return void (row && wiz.reconfirm(row));
      case "done": {
        const returnTo = wiz.mode.kind === "credits" ? wiz.mode.returnTo : undefined;
        leave();
        if (returnTo === "settings") return navigate("settings", { settingsTab: "advanced" });
        if (returnTo === "profile" || (row && isExistingNamePair(row))) return navigate("profile");
        // A new join's vote: Home's voting card, not the Join page's pitch (issue 1701).
        return navigate("home");
      }
      case "profile":
        leave();
        return navigate("profile");
      case "settings":
        leave();
        return navigate("settings", { settingsTab: "advanced" });
      case "wallet":
        leave();
        return navigate("home");
      case "editProfile":
        leave();
        return openEditProfile(b, walletId, inputs.main);
      case "findFriends":
        leave();
        return findFriends(walletId);
    }
  };
  const shareIdentity = row?.identity ?? (wiz.mode.kind === "credits" ? wiz.mode.identity : null) ?? inputs.main?.identity ?? null;
  // The link names the identity's main name, which a second name registered does not replace: an
  // existing identity's new name is never shown as the one shared.
  const shareMain = inputs.main?.identity === shareIdentity ? inputs.main.mainName : null;
  const shareName = shareMain ?? (wiz.mode.kind === "credits" ? null : (wiz.named?.label ?? row?.label ?? null));
  const share = shareIdentity === null || !shareName || row?.identityOnly ? null : { walletId, identity: shareIdentity, username: shareName };

  if (wiz.step !== null)
    return (
      <Page route="joinDashPay" title={pageTitle}>
        {wiz.step === "confirm" && wiz.mode.kind === "invitation" ? (
          <ClaimConfirmStep wiz={wiz} walletId={walletId} inputs={inputs} network={network.kind} />
        ) : (
          <WizardSteps wiz={wiz} walletId={walletId} inputs={inputs} network={network} onCore={continueFromCore} />
        )}
        {wiz.step === "source" && mixPrompt && (
          <MixDashFirstSheet
            walletId={walletId}
            identityOnly={wiz.identityOnly}
            network={network}
            onClose={() => setMixPrompt(false)}
            onContinue={() => {
              setMixPrompt(false);
              if (!waitingForSync) wiz.withoutPrivacy();
            }}
          />
        )}
      </Page>
    );
  if (wiz.named) {
    const extra = wiz.mode.kind === "credits" && wiz.mode.extra === true ? { returnTo: wiz.mode.returnTo } : undefined;
    return (
      <Page route="joinDashPay" title={pageTitle}>
        <RegistrationScreen wiz={wiz} model={namedModel(wiz.named.label, wiz.named.result, inputs.date, instantFor, extra)} onAction={onScreenAction} inputs={inputs} share={share} />
      </Page>
    );
  }
  // Started this session, its row not read yet (D23): never the Join page, which offers Create.
  if (wiz.draft !== null && !row)
    return (
      <Page route="joinDashPay" title={pageTitle}>
        <RegistrationScreen wiz={wiz} model={pendingModel(rows.isError, wiz.identityOnly)} onAction={onScreenAction} inputs={inputs} />
      </Page>
    );
  if (row) {
    const contest = status?.kind === "contestPending" && status.label === row.label ? status : null;
    const screen = screenModel(row, {
      receivedName: row.identityOnly && inputs.main?.identity === row.identity && headerModel(inputs.main).shareable ? inputs.main.mainName : null,
      contestPending: contest !== null,
      contestEndsAt: contest?.endsAt ?? null,
      date: inputs.date,
      amount: inputs.amount,
      discreet: inputs.discreet,
      temporary: temporaryOutcome(row, namesRead),
    });
    return (
      <Page route="joinDashPay" title={pageTitle}>
        <RegistrationScreen wiz={wiz} model={screen} phase={row.phase} waiting={row.waiting} claim={row.invitation !== null} fromPlatform={row.fromPlatform} onAction={onScreenAction} inputs={inputs} share={share} />
      </Page>
    );
  }

  if (invitation) {
    // C3: an identity of the wallet (a registration under way shows its row above), or one a claim
    // was refused for, not found yet (D24).
    const hasIdentity = claimHasIdentity(status?.kind === "ready" || status?.kind === "contestPending", rows.data);
    return (
      <Page route="joinDashPay">
        <ClaimScreen linkId={invitation.linkId} entry={invitation.entry} wiz={wiz} hasIdentity={hasIdentity} network={network.dirName} rows={rows} />
      </Page>
    );
  }

  return (
    <Page route="joinDashPay" title={model.kind === "joined" ? PROFILE_COPY.settings.title : undefined}>
      {/* A phone's pitch sits between the title and Create, its Shielded checks under it. */}
      {compact && <Intro />}
      {compact && model.kind === "join" && readiness && <ShieldedReadinessCard readiness={readiness} />}
      <div className={compact || model.kind === "card" ? "join-readiness" : "join-readiness card-l1"} data-testid="join-readiness" data-kind={model.kind}>
        {model.kind === "join" && (
          <>
            {!compact && <Intro />}
            {model.shortfall && (
              <p className="join-line join-shortfall" data-testid="join-shortfall">
                {model.shortfall}
              </p>
            )}
            <ActionBar className="join-actions">
              <DashButton
                variant="filledBlue"
                data-testid="join-create"
                disabled={model.waiting && !waitingForSync}
                onClick={() => wiz.begin({ kind: "core" }, waitingForSync ? "name" : "source", waitingForSync)}
              >
                {JOIN_COPY.create}
              </DashButton>
              {model.waiting && inputs.status && (
                <button
                  type="button"
                  className="dashpay-card-note"
                  data-testid="join-waiting"
                  title={tr("shell.status.showSync")}
                  aria-label={COPY.joinWaiting.openSync}
                  onClick={() => ui.set({ dialog: "sync" })}
                >
                  {JOIN_COPY.waiting}
                </button>
              )}
              <DashButton variant="tintedBlue" data-testid="join-invitation" onClick={() => setSheet("invitation")}>
                {CLAIM_COPY.paste.open}
              </DashButton>
            </ActionBar>
            {joining && !compact && (
              <details className="join-advanced">
                <summary data-testid="join-advanced">{tr("dashpay.identityOnly.advanced")}</summary>
                <p className="join-line">{tr("dashpay.identityOnly.hint")}</p>
                <DashButton variant="tintedGray" size="small" data-testid="join-identity-only" disabled={model.waiting} onClick={() => wiz.begin({ kind: "core", identityOnly: true }, "source")}>
                  {tr("dashpay.identityOnly.create")}
                </DashButton>
              </details>
            )}
          </>
        )}
        {model.kind === "watchOnly" && (
          <p className="join-line" data-testid="join-watch-only">
            {JOIN_COPY.watchOnly}
          </p>
        )}
        {model.kind === "card" && <DashPayCard card={model.card} onAction={onAction} />}
        {model.kind === "joined" && <Membership key={`${inputs.main?.identity}:${model.username}`} walletId={walletId} main={inputs.main} />}
      </div>
      <div className="join-links">
        <DashButton variant="tintedBlue" size="small" data-testid="join-faq" onClick={() => setSheet("faq")}>
          {JOIN_COPY.faqLink}
        </DashButton>
        {joining && compact && model.kind === "join" && (
          <AdvancedDisclosure testId="join-advanced" summary={tr("dashpay.identityOnly.advanced")} className="join-advanced">
            <p className="join-line">{tr("dashpay.identityOnly.hint")}</p>
            <DashButton variant="tintedGray" data-testid="join-identity-only" disabled={model.waiting} onClick={() => wiz.begin({ kind: "core", identityOnly: true }, "source")}>
              {tr("dashpay.identityOnly.create")}
            </DashButton>
          </AdvancedDisclosure>
        )}
      </div>
      {!compact && model.kind === "join" && readiness && <ShieldedReadinessCard readiness={readiness} />}
      {sheet === "faq" && <DashPayFaqSheet onClose={() => setSheet(null)} />}
      {sheet === "invitation" && <InvitationPasteSheet onClose={() => setSheet(null)} />}
    </Page>
  );
}

function MixDashFirstSheet({ walletId, network, identityOnly, onClose, onContinue }: { walletId: string; network: NetworkInfo; identityOnly: boolean; onClose: () => void; onContinue: () => void }) {
  const mixing = useMixingAction(walletId, network);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const start = async () => {
    if ((await mixing.run("start")) && live.current) {
      onClose();
      navigate("coinJoin");
    }
  };
  return (
    <Sheet title={JOIN_COPY.mixFirst.title} width="small" testId="mix-dash-first" onClose={onClose} closable={!mixing.busy}>
      <p className="sheet-text">{identityOnly ? t("dashpay.identityOnly.mix") : JOIN_COPY.mixFirst.message}</p>
      {mixing.problem && <p className="form-problem" role="alert">{mixing.problem}</p>}
      <div className="sheet-actions">
        <DashButton variant="tintedGray" data-testid="mix-dash-first-continue" onClick={onContinue} disabled={mixing.busy}>
          {JOIN_COPY.mixFirst.continue}
        </DashButton>
        <DashButton variant="filledBlue" data-testid="mix-dash-first-start" onClick={() => void start()} disabled={mixing.busy}>
          {JOIN_COPY.mixFirst.start}
        </DashButton>
      </div>
    </Sheet>
  );
}
