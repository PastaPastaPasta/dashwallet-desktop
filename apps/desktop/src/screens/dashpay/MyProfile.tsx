// My Profile (DASHPAY §4 `MyProfileViewModel`, F5, F7, F8; DP1-10 P1–P6): the header, usernames,
// identity id, the credits block with its warnings, its pending or stuck top-ups and its recent
// withdrawals (DP6-02), the own contest's card while one runs, the contest outcome rows and the
// identity's Platform tokens (TokensCard).
// Without a main identity it is DP1-08's card for the state (D2). The view models are
// dashpay/profile.ts, dashpay/topup.ts and dashpay/withdraw.ts;
// the Settings card (D20) is here too. Edit Profile (DP4-03) is a sheet over the page.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Backend } from "../../api/backend";
import type { IdentitySummary, PendingTopUp, NetworkInfo } from "../../api/generated/types";
import { mainIdentityOf, useBackend, useDashPayShell, useWallets } from "../../api/queries";
import { navigate, setLeaveGuard, useUi } from "../../app/ui";
import { DashButton } from "../../components/basics";
import { device } from "../../app/device";
import { FoldOnPhone } from "../../components/adaptive";
import { RoundIconButton } from "../../components/RoundIconButton";
import { useCompact } from "../../app/layout";
import { InsetGroup } from "../../components/InsetGroup";
import { CopyValue, DetailRow } from "../../components/detail";
import { canAddUsername, creditBalance, creditsModel, headerModel, holdsTopUp, outcomeRows, pageModel, primaryErrorText, PROFILE_COPY, requestModel, type ContestRef, type CreditsModel } from "../../dashpay/profile";
import { editProfileFor, type EditProfileModel } from "../../dashpay/editProfile";
import { profileAvatarKey, useAvatarUploadAvailable, useContactPictures, useContest, useCostTable, useOutcomeEvents, usePendingTopUps, useProfileLimits, useRefreshBalanceOnVisit, useStuckTopUps } from "../../dashpay/profileQueries";
import { useStatusInputs } from "../../dashpay/queries";
import { useMyUserLink } from "../../contacts/queries";
import type { CardActionKind, CardModel, StatusInputs } from "../../dashpay/status";
import { outcomeText, topUpErrorText, topUpFor, type TopUpFlow } from "../../dashpay/topup";
import { withdrawFor } from "../../dashpay/withdraw";
import { wizardFor } from "../../dashpay/wizard";
import { useDisplay } from "../../format/display";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { Avatar } from "../contacts/Avatar";
import { Page } from "../Routes";
import { SettingsCard } from "../settings/parts";
import { showToast } from "../../components/toast";
import { EditProfileSheet } from "./EditProfileSheet";
import { VotingInfoSheet } from "./AboutDashPay";
import { DashPayCard, defaultCardAction, moveToDashWallet } from "./DashPayCard";
import { TopUpSheet } from "./TopUpSheet";
import { FROM_PLATFORM_COPY } from "../../dashpay/topupSource";
import { INSTANT_COPY, VOTE_COPY } from "../../dashpay/instantOffer";
import { ShareSheet, useCanShareUsername } from "./ShareSheet";
import { CheckTransfers } from "./IdentityTransfer";
import { ConnectAppSheet } from "./ConnectAppSheet";
import { MyCode } from "./MyCode";
import { RecentWithdrawals, WithdrawButton, WithdrawSheet } from "./WithdrawSheet";
import { TokensCard } from "./TokensCard";

/** Opens DP1-09's credits path for `identity` on the Join page; `instant` refuses a contested
 * label (D13). `label` prefills the field (Try again with a temporary name that failed). */
export function chooseName(b: Backend, walletId: string, identity: string, instant: boolean, label = "") {
  const wiz = wizardFor(b, walletId);
  wiz.begin({ kind: "credits", identity, instant });
  if (label !== "") wiz.setLabel(label);
  navigate("joinDashPay");
}

/** Opens the credits path to register an additional username for an identity that already owns one. */
export function addUsername(b: Backend, walletId: string, identity: string, returnTo: "profile" | "settings" = "profile") {
  const wiz = wizardFor(b, walletId);
  wiz.begin({ kind: "credits", identity, extra: true, returnTo });
  navigate("joinDashPay");
}

/** The card's actions on the main identity: Buy credits or Top up (D8), D13's instant username,
 * or Try again with the temporary name the registration could not register (D4 reversed).
 * `false` for another action. */
export function identityCardAction(b: Backend, walletId: string, main: IdentitySummary | undefined, kind: CardActionKind, card: Pick<CardModel, "retryLabel"> | null): boolean {
  if (!main) return false;
  switch (kind) {
    case "buyCredits":
      buyCredits(b, walletId, main);
      return true;
    case "instantName":
      chooseName(b, walletId, main.identity, true);
      return true;
    case "instantRetry":
      chooseName(b, walletId, main.identity, true, card?.retryLabel ?? "");
      return true;
    default:
      return false;
  }
}

/** Home's "Buy credits" (S19, S20): My Profile, with the top-up sheet open unless a pending or
 * stuck top-up of the identity holds Top up there (D8); a failed read opens it (the engine refuses). */
export function buyCredits(b: Backend, walletId: string, main: IdentitySummary) {
  navigate("profile");
  const open = () => topUpFor(b, walletId).begin(main.identity);
  void Promise.all([b.creditsPendingTopUps(walletId), b.creditsStuckTopUpFundings(walletId)]).then(([pending, stuck]) => {
    if (!holdsTopUp(main, pending, stuck)) open();
  }, open);
}

export function ProfileHeader({
  main,
  contest,
  walletId,
  network = "",
  onEdit,
}: {
  main: IdentitySummary;
  contest: string | null;
  walletId: string;
  network?: string;
  onEdit: () => void;
}) {
  const tr = useT();
  const b = useBackend();
  const h = headerModel(main, contest);
  const [sharing, setSharing] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const share = useRef<HTMLButtonElement>(null);
  const edit = useRef<HTMLButtonElement>(null);
  const connect = useRef<HTMLButtonElement>(null);
  const canShare = useCanShareUsername(walletId, main, h.shareable);
  // A phone hands the link to its share sheet (the QR is on the card).
  const link = useMyUserLink(walletId, main.identity, h.shareable);
  useEffect(() => {
    if (!h.shareable) setSharing(false);
  }, [h.shareable]);
  return (
    <section className="profile-header card-l1" data-testid="profile-header">
      <Avatar letters={h.initials} size="pane" identity={main.identity} own avatarKey={profileAvatarKey(main.profile)} />
      <div className="profile-header-text">
        <h2 className="profile-name verbatim" data-testid="profile-name">
          {h.title}
        </h2>
        <p className="profile-username" data-testid="profile-username" data-names={h.names}>
          {h.names === "named" ? <bdi dir="ltr">{h.username}</bdi> : h.username}
        </p>
        {h.message && <p className="profile-message">{h.message}</p>}
        {h.names !== "named" && (
          <div className="profile-username-actions">
            {h.names === "none" && contest === null && (
              <DashButton variant="tintedBlue" size="small" data-testid="profile-choose-name" onClick={() => chooseName(b, walletId, main.identity, false)}>
                {PROFILE_COPY.chooseName}
              </DashButton>
            )}
            <CheckTransfers key={main.identity} walletId={walletId} identity={main.identity} />
          </div>
        )}
      </div>
      <div className="profile-edit">
        <DashButton variant="tintedBlue" size="small" data-testid="profile-edit" ref={edit} onClick={onEdit}>
          {PROFILE_COPY.editProfile}
        </DashButton>
        {canShare && (
          <DashButton
            variant="tintedBlue"
            size="small"
            data-testid="profile-share"
            ref={share}
            // Where the device has a share sheet (a phone), the link goes to it: the QR is on the card.
            onClick={() => (device.info.capabilities.share && link.data ? void device.share({ title: PROFILE_COPY.share, text: link.data }) : setSharing(true))}
          >
            {PROFILE_COPY.share}
          </DashButton>
        )}
        <DashButton variant="tintedBlue" size="small" data-testid="profile-connect-app" ref={connect} onClick={() => setConnecting(true)}>
          {tr("dashpay.profile.connectApp")}
        </DashButton>
      </div>
      {sharing && h.shareable && (
        <ShareSheet
          walletId={walletId}
          identity={main.identity}
          who={{ name: main.profile?.displayName?.trim() || null, username: main.mainName! }}
          testId="profile-share-sheet"
          returnFocus={() => share.current ?? edit.current}
          onClose={() => setSharing(false)}
        />
      )}
      {connecting && (
        <ConnectAppSheet
          network={network}
          returnFocus={() => connect.current ?? edit.current}
          onClose={() => setConnecting(false)}
        />
      )}
    </section>
  );
}

/** Usernames and the DashPay ID. `usernamesOnly`: a phone's Usernames sheet (its page has a Details row). */
export function ProfileDetails({ walletId, main, contest, usernamesOnly = false }: { walletId: string; main: IdentitySummary; contest: string | null; usernamesOnly?: boolean }) {
  useT();
  const b = useBackend();
  const [picking, setPicking] = useState<string | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  useEffect(() => {
    setPickError(null);
  }, [main.identity, main.mainName]);
  const setPrimary = async (label: string) => {
    if (picking !== null) return;
    setPicking(label);
    setPickError(null);
    try {
      await b.setMainName(walletId, main.identity, label);
    } catch (e) {
      setPickError(primaryErrorText(e));
    } finally {
      setPicking(null);
    }
  };
  const showAdd = canAddUsername(main);
  const identity = (
    <DetailRow label={PROFILE_COPY.identity} testId="profile-identity">
      <CopyValue value={main.identity} action={PROFILE_COPY.copyIdentityId} mono truncate line />
    </DetailRow>
  );
  const add = (
    <DashButton variant="tintedBlue" size="small" data-testid="profile-add-username" onClick={() => addUsername(b, walletId, main.identity, "profile")}>
      {PROFILE_COPY.addUsername}
    </DashButton>
  );
  const marketplace = (
    <DashButton variant="tintedGray" size="small" data-testid="profile-marketplace" onClick={() => navigate("marketplace")}>
      {PROFILE_COPY.marketplace}
    </DashButton>
  );
  return (
    <section className="card-l1 profile-details" data-testid="profile-details" aria-label={PROFILE_COPY.identity}>
      <dl className="detail-list">
        <DetailRow label={PROFILE_COPY.usernames} testId="profile-usernames">
          {!showAdd ? (
            <div className="profile-usernames-single">
              <span className="verbatim">{headerModel(main, contest).username}</span>
              <div className="profile-username-actions">{marketplace}</div>
            </div>
          ) : main.names.length === 1 ? (
            <div className="profile-usernames-single">
              <bdi className="verbatim" dir="ltr">{`@${main.names[0]}`}</bdi>
              <div className="profile-username-actions">
                {add}
                {marketplace}
              </div>
            </div>
          ) : (
            <div className="profile-usernames-cell">
              <ul className="profile-names" data-testid="profile-names">
                {main.names.map((n) => (
                  <li key={n} data-testid="profile-name-row" data-name={n} data-primary={n === main.mainName || undefined}>
                    <bdi className="verbatim" dir="ltr">{`@${n}`}</bdi>
                    {n === main.mainName ? (
                      <span className="identity-badge" data-testid="profile-name-primary">
                        {PROFILE_COPY.primaryName}
                      </span>
                    ) : (
                      <DashButton
                        variant="tintedGray"
                        size="small"
                        data-testid="profile-set-primary"
                        aria-label={PROFILE_COPY.setPrimaryFor(n)}
                        disabled={picking !== null}
                        onClick={() => void setPrimary(n)}
                      >
                        {PROFILE_COPY.setPrimary}
                      </DashButton>
                    )}
                  </li>
                ))}
              </ul>
              {pickError && (
                <p className="form-problem" role="alert" data-testid="profile-primary-error">
                  {pickError}
                </p>
              )}
              <div className="profile-username-actions">
                {add}
                {marketplace}
              </div>
            </div>
          )}
        </DetailRow>
        {!usernamesOnly && identity}
      </dl>
    </section>
  );
}

/** `withdraw`: DP6-02's button beside Top up and its rows under the top-ups (D9, D11). */
function Credits({
  model,
  flow,
  rows,
  inputs,
  onTopUp,
  withdraw,
}: {
  model: CreditsModel;
  flow: TopUpFlow;
  rows: Map<string, PendingTopUp>;
  inputs: StatusInputs;
  onTopUp: () => void;
  withdraw: { button: ReactNode; rows: ReactNode };
}) {
  useT();
  const id = useId();
  const [tipDismissed, setTipDismissed] = useState(false);
  const C = PROFILE_COPY.credits;
  const result = flow.rowResult;
  return (
    <section className="card-l1 profile-credits" data-testid="profile-credits" data-level={model.level} aria-labelledby={`${id}-title`}>
      <div className="profile-credits-head">
        <h2 className="card-title" id={`${id}-title`}>
          {model.figure === null ? C.unknown : C.title}
        </h2>
        <span className="info-tip" data-dismissed={tipDismissed || undefined} onPointerEnter={() => setTipDismissed(false)}>
          <button
            type="button"
            className="info-tip-trigger"
            data-testid="profile-credits-tip-trigger"
            aria-label={C.tooltipLabel}
            aria-describedby={`${id}-tip`}
            onFocus={() => setTipDismissed(false)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setTipDismissed(true);
            }}
          >
            <svg className="info-tip-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <circle cx="8" cy="4.75" r="1" fill="currentColor" />
              <path d="M8 7.25v4.25" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
          <span className="info-tip-bubble" role="tooltip" id={`${id}-tip`} data-testid="profile-credits-tooltip">
            {C.tooltip}
          </span>
        </span>
      </div>
      {model.figure === null ? (
        <p className="profile-credits-line">{C.unknownLine}</p>
      ) : (
        <>
          <p className="profile-credits-figure" data-testid="profile-credits-figure">
            <bdi>{model.figure}</bdi>
            {model.updating && <span className="profile-credits-updating">{C.updating}</span>}
          </p>
          {model.estimate && (
            <p className="profile-credits-line" data-testid="profile-credits-estimate">
              {model.estimate}
            </p>
          )}
        </>
      )}
      {model.warning && (
        <div className="profile-warning" role="status" data-testid="profile-credits-warning">
          <p className="profile-warning-title">{model.warning.title}</p>
          <p className="profile-credits-line">{model.warning.text}</p>
        </div>
      )}
      {model.pending.map((p) => (
        <div key={p.txid} className="profile-row" data-testid={`profile-pending-${p.txid}`}>
          <div>
            <p className="profile-row-title">{p.title}</p>
            <p className="profile-credits-line">{p.line}</p>
            {result?.txid === p.txid && (
              <p className={result.error ? "form-problem" : "form-ok"} role={result.error ? "alert" : "status"} data-testid="profile-pending-result">
                {result.error ? topUpErrorText(result.error, inputs.amount, inputs.discreet) : result.outcome && outcomeText(result.outcome, () => "", inputs.amount).title}
              </p>
            )}
          </div>
          <div className="profile-row-actions">
            {p.arrived && (
              <DashButton variant="tintedGray" size="small" data-testid="profile-pending-arrived" disabled={flow.rowRunning !== null} onClick={() => void flow.creditsArrived(rows.get(p.txid)!)}>
                {PROFILE_COPY.pending.arrived}
              </DashButton>
            )}
            <DashButton variant="tintedBlue" size="small" data-testid="profile-pending-finish" disabled={flow.rowRunning !== null} onClick={() => void flow.finish(rows.get(p.txid)!)}>
              {PROFILE_COPY.pending.finish}
            </DashButton>
          </div>
        </div>
      ))}
      {model.stuck.map((s) => (
        <div key={s.step} className="profile-row" data-testid="profile-stuck">
          <div>
            <p className="profile-row-title">{s.title}</p>
            <p className="profile-credits-line">{s.text}</p>
          </div>
          <div className="profile-row-actions">
            <DashButton variant="tintedBlue" size="small" data-testid="profile-stuck-repair" onClick={() => navigate("tools", { toolsTab: "repair" })}>
              {PROFILE_COPY.stuck.action}
            </DashButton>
          </div>
        </div>
      ))}
      {model.unseen && (
        <div className="profile-row" data-testid="profile-top-up-unseen">
          <p className="profile-row-title" role="status">
            {C.unseen}
          </p>
          <div className="profile-row-actions">
            <DashButton variant="tintedBlue" size="small" data-testid="profile-top-up-show" onClick={onTopUp}>
              {C.showResult}
            </DashButton>
          </div>
        </div>
      )}
      {withdraw.rows}
      <div className="profile-credits-actions">
        <DashButton
          variant={model.topUp.primary ? "filledBlue" : "tintedBlue"}
          data-testid="profile-top-up"
          disabled={model.topUp.disabled}
          aria-describedby={model.topUp.reason ? `${id}-reason` : undefined}
          onClick={onTopUp}
        >
          {C.topUp}
        </DashButton>
        {withdraw.button}
        {model.topUp.reason && (
          <span className="field-hint" id={`${id}-reason`} data-testid="profile-top-up-reason">
            {model.topUp.reason}
          </span>
        )}
      </div>
    </section>
  );
}

function RequestCard({ walletId, main, contest, inputs }: { walletId: string; main: IdentitySummary; contest: ContestRef; inputs: StatusInputs }) {
  useT();
  const b = useBackend();
  const id = useId();
  const [votingInfo, setVotingInfo] = useState(false);
  const read = useContest(walletId, main.identity, contest.label);
  const m = requestModel(contest.label, contest.endsAt, read.data, read.isError, main, inputs.date, inputs.instant);
  const failed = m.failed;
  const topUp = useModel(topUpFor(b, walletId));
  return (
    <section className="card-l1 profile-request" data-testid="profile-request" data-state={m.state} aria-labelledby={`${id}-title`}>
      <h2 className="card-title" id={`${id}-title`}>
        {m.title}
      </h2>
      {m.lines.map((line) => (
        <p key={line} className="profile-credits-line">
          {line}
        </p>
      ))}
      {m.tally && (
        <dl className="detail-list profile-tally" data-testid="profile-tally">
          {m.tally.map((t) => (
            <DetailRow key={t.label} label={t.label}>
              {t.value}
            </DetailRow>
          ))}
        </dl>
      )}
      {m.readFailed && (
        <p className="form-problem" role="alert" data-testid="profile-request-failed">
          {PROFILE_COPY.request.readFailed}{" "}
          <DashButton variant="tintedBlue" size="small" data-testid="profile-request-retry" onClick={() => void read.refetch()}>
            {PROFILE_COPY.request.retry}
          </DashButton>
        </p>
      )}
      <div className="profile-request-actions">
        {m.instant && (
          <>
            <DashButton variant="tintedBlue" size="small" data-testid="profile-instant" onClick={() => chooseName(b, walletId, main.identity, true)}>
              {PROFILE_COPY.request.instant}
            </DashButton>
            <span className="field-hint">{PROFILE_COPY.request.instantLine}</span>
          </>
        )}
        {m.short && (
          <DashButton variant="tintedBlue" size="small" data-testid="profile-instant-top-up" onClick={() => topUp.begin(main.identity)}>
            {VOTE_COPY.topUp}
          </DashButton>
        )}
        {failed !== null && (
          <DashButton variant="tintedBlue" size="small" data-testid="profile-instant-retry" onClick={() => chooseName(b, walletId, main.identity, true, failed)}>
            {INSTANT_COPY.retry}
          </DashButton>
        )}
        <DashButton variant="tintedBlue" size="small" data-testid="profile-voting-info" onClick={() => setVotingInfo(true)}>
          {PROFILE_COPY.request.votingLink}
        </DashButton>
      </div>
      {votingInfo && <VotingInfoSheet onClose={() => setVotingInfo(false)} />}
    </section>
  );
}

function Outcomes({ walletId, identity, date }: { walletId: string; identity: string; date: (secs: number) => string }) {
  useT();
  const events = useOutcomeEvents(walletId, identity);
  const rows = outcomeRows(events.data);
  if (rows.length === 0) return null;
  return (
    <section className="card-l1 profile-outcomes" data-testid="profile-outcomes" aria-label={PROFILE_COPY.outcomes.title}>
      <h2 className="card-title">{PROFILE_COPY.outcomes.title}</h2>
      <ul className="tool-list">
        {rows.map((r) => (
          <li key={r.id}>
            <span>{r.text}</span>
            <span className="field-hint">{date(r.at)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const PENCIL = (
  <svg viewBox="0 0 20 20" aria-hidden="true">
    <path d="M3.5 16.5h3.2l9-9a2.3 2.3 0 0 0-3.2-3.2l-9 9v3.2ZM11.5 5.5l3 3" />
  </svg>
);

const CHEVRON = (
  <svg className="fold-row-chevron" viewBox="0 0 20 20" aria-hidden="true">
    <path d="m7.5 4 6 6-6 6" />
  </svg>
);

/** A phone's My Profile: the identity block (the code, Share, a quiet Edit) and one list of rows,
 * Usernames, the DashPay balance (short; the exact figure and its actions in its sheet), Connect an
 * app, Tokens and Details. */
function PhoneProfile({
  walletId,
  network,
  main,
  contest,
  model,
  credits,
  tokens,
  onEdit,
}: {
  walletId: string;
  network: NetworkInfo;
  main: IdentitySummary;
  contest: ContestRef | null;
  model: CreditsModel;
  credits: ReactNode;
  tokens: ReactNode;
  onEdit: () => void;
}) {
  const tr = useT();
  const b = useBackend();
  const costs = useCostTable(walletId);
  const shown = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  const [connecting, setConnecting] = useState(false);
  const h = headerModel(main, contest?.label ?? null);
  const C = PROFILE_COPY.credits;
  const balance = main.balance === null ? null : creditBalance(main.balance, costs.data, discreet, (duffs) => `${shown.brief(duffs)} ${shown.name}`, shown.masked());
  const note = model.warning?.title ?? model.pending[0]?.title ?? model.stuck[0]?.title ?? null;
  return (
    <>
      <MyCode
        walletId={walletId}
        main={main}
        contest={contest?.label ?? null}
        testId="profile-header"
        edit={<RoundIconButton label={PROFILE_COPY.editProfile} icon={PENCIL} data-testid="profile-edit" onClick={onEdit} />}
      >
        {h.names === "none" && contest === null && (
          <DashButton variant="tintedBlue" data-testid="profile-choose-name" onClick={() => chooseName(b, walletId, main.identity, false)}>
            {PROFILE_COPY.chooseName}
          </DashButton>
        )}
      </MyCode>
      <InsetGroup className="profile-rows" testId="profile-rows">
        <FoldOnPhone title={PROFILE_COPY.usernames} value={h.names === "named" ? <bdi dir="ltr">{h.username}</bdi> : null} testId="profile-usernames-row">
          <ProfileDetails walletId={walletId} main={main} contest={contest?.label ?? null} usernamesOnly />
        </FoldOnPhone>
        <FoldOnPhone title={C.title} value={balance === null ? null : <bdi dir="ltr">{balance}</bdi>} note={note} testId="profile-balance-row">
          {credits}
        </FoldOnPhone>
        <button type="button" className="fold-row" data-testid="profile-connect-app" aria-haspopup="dialog" onClick={() => setConnecting(true)}>
          <span className="fold-row-text">
            <span className="fold-row-title">{tr("dashpay.connect.entry.open")}</span>
          </span>
          {CHEVRON}
        </button>
        <FoldOnPhone title={tr("tokens.title")} testId="profile-tokens-row">
          {tokens}
        </FoldOnPhone>
        <FoldOnPhone title={tr("common.details")} testId="profile-details-more">
          <dl className="detail-list">
            <DetailRow label={PROFILE_COPY.identity} testId="profile-identity">
              <CopyValue value={main.identity} action={PROFILE_COPY.copyIdentityId} mono truncate line />
            </DetailRow>
          </dl>
        </FoldOnPhone>
      </InsetGroup>
      {connecting && <ConnectAppSheet network={network.dirName} returnFocus={() => document.querySelector<HTMLElement>('[data-testid="profile-connect-app"]')} onClose={() => setConnecting(false)} />}
    </>
  );
}

function Ready({ walletId, network, main, contest, inputs }: { walletId: string; network: NetworkInfo; main: IdentitySummary; contest: ContestRef | null; inputs: StatusInputs }) {
  useT();
  const b = useBackend();
  const flow = useModel(topUpFor(b, walletId));
  const withdraw = useModel(withdrawFor(b, walletId));
  const costs = useCostTable(walletId);
  const pending = usePendingTopUps(walletId);
  const stuck = useStuckTopUps(walletId);
  const shown = useDisplay(network);
  useRefreshBalanceOnVisit(walletId, main.identity);
  const model = creditsModel(main, {
    costs: costs.data,
    pending: pending.data ?? [],
    stuck: stuck.data ?? [],
    toppingUp: flow.running || flow.rowRunning !== null,
    unseen: flow.unseenFor(main.identity),
    answeredUnknown: flow.answeredUnknown,
    amount: inputs.amount,
    masked: shown.masked(),
    discreet: inputs.discreet,
  });
  const rows = new Map((pending.data ?? []).map((p) => [p.txid, p]));
  const editor = useEditor(walletId);
  const compact = useCompact();
  const credits = (
    <Credits
      model={model}
      flow={flow}
      rows={rows}
      inputs={inputs}
      onTopUp={() => flow.begin(main.identity)}
      withdraw={{
        button: <WithdrawButton flow={withdraw} identity={main.identity} balance={main.balance} />,
        rows: <RecentWithdrawals flow={withdraw} walletId={walletId} identity={main.identity} costs={costs.data} amount={inputs.amount} date={inputs.date} />,
      }}
    />
  );
  const tokens = <TokensCard walletId={walletId} identity={main.identity} show={{ discreet: inputs.discreet, masked: shown.masked(), date: inputs.date }} />;
  const sheets = (
    <>
      <TopUpSheet flow={flow} walletId={walletId} network={network} costs={costs.data} name={main.mainName ? `@${main.mainName}` : FROM_PLATFORM_COPY.you} />
      <WithdrawSheet flow={withdraw} walletId={walletId} network={network} costs={costs.data} />
      <EditProfileSheet model={editor} letters={headerModel(main, contest?.label ?? null).initials} username={main.mainName} network={network} />
    </>
  );
  // A phone composes the page as one identity block and one list of rows, each opening its sheet.
  if (compact)
    return (
      <>
        <PhoneProfile walletId={walletId} network={network} main={main} contest={contest} model={model} credits={credits} tokens={tokens} onEdit={() => editor.begin(main.identity, main.profile)} />
        {contest && <RequestCard walletId={walletId} main={main} contest={contest} inputs={inputs} />}
        <Outcomes walletId={walletId} identity={main.identity} date={inputs.date} />
        {sheets}
      </>
    );
  return (
    <>
      <ProfileHeader main={main} contest={contest?.label ?? null} walletId={walletId} network={network.dirName} onEdit={() => editor.begin(main.identity, main.profile)} />
      <ProfileDetails walletId={walletId} main={main} contest={contest?.label ?? null} />
      {contest && <RequestCard walletId={walletId} main={main} contest={contest} inputs={inputs} />}
      {credits}
      <Outcomes walletId={walletId} identity={main.identity} date={inputs.date} />
      {tokens}
      {sheets}
    </>
  );
}

/** The wallet's Edit Profile (DP4-03 D1), fed the engine's limits and picture sources (D5, D7,
 * D13), and the leave guard while the page shows (D11). */
function useEditor(walletId: string): EditProfileModel {
  const b = useBackend();
  const editor = editProfileFor(b, walletId, showToast);
  const limits = useProfileLimits(walletId);
  const upload = useAvatarUploadAvailable(walletId);
  const pictures = useContactPictures();
  useEffect(() => editor.setLimits(limits.data), [editor, limits.data]);
  useEffect(() => editor.setAvailability(upload.data === true, pictures.data === true), [editor, upload.data, pictures.data]);
  useEffect(() => setLeaveGuard((route, go) => route !== "profile" && (route !== "receive" || editor.shortfall === null) && editor.requestLeave(go)), [editor]);
  return editor;
}

export function MyProfilePage({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  useT();
  const b = useBackend();
  const { inputs, retry } = useStatusInputs(walletId, network);
  const page = pageModel(inputs);
  const onAction = (kind: CardActionKind) => {
    if (kind === "chooseName" && inputs.main) return chooseName(b, walletId, inputs.main.identity, false);
    if (identityCardAction(b, walletId, inputs.main, kind, page.kind === "card" ? page.card : null)) return;
    return defaultCardAction(kind, retry, () => moveToDashWallet(b, walletId));
  };
  return (
    <Page route="profile">
      <div className="profile-body" data-testid="profile-body" data-state={page.kind === "ready" ? (page.contest ? "contest" : "ready") : page.kind === "card" ? (page.noProfile ? "noProfile" : "error") : "loading"}>
        {page.kind === "loading" && (
          <p className="placeholder-note" role="status">
            {PROFILE_COPY.loading}
          </p>
        )}
        {page.kind === "card" && (
          <>
            {page.noProfile && <h2 className="profile-none">{PROFILE_COPY.noProfile}</h2>}
            <DashPayCard card={page.card} onAction={onAction} />
          </>
        )}
        {page.kind === "ready" && <Ready walletId={walletId} network={network} main={page.main} contest={page.contest} inputs={inputs} />}
      </div>
    </Page>
  );
}

/** Settings ▸ General's DashPay card (D20): My Profile with the identity's name, else Join. */
export function SettingsDashPayCard() {
  useT();
  const walletId = useUi((s) => s.walletId);
  const wallets = useWallets();
  const wallet = wallets.data?.find((w) => w.walletId === walletId) ?? wallets.data?.[0];
  const shell = useDashPayShell(wallet?.walletId);
  const joined = mainIdentityOf(shell.status) !== null;
  const name = shell.main?.mainName ?? null;
  return (
    <SettingsCard title={PROFILE_COPY.settings.title} testId="settings-dashpay">
      <div className="settings-row">
        <span className="settings-row-title" data-testid="settings-dashpay-who">
          {joined ? (name ? <bdi className="verbatim" dir="ltr">{`@${name}`}</bdi> : PROFILE_COPY.settings.joined) : PROFILE_COPY.settings.notJoined}
        </span>
        <DashButton variant="tintedBlue" size="small" data-testid="settings-dashpay-open" disabled={!wallet} onClick={() => navigate(joined ? "profile" : "joinDashPay")}>
          {joined ? PROFILE_COPY.settings.profile : PROFILE_COPY.settings.join}
        </DashButton>
      </div>
    </SettingsCard>
  );
}
