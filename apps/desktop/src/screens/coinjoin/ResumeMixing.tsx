// Resume mixing from Home (the Mixing tile and its info sheet): one click starts the mixer again
// with the saved CoinJoin settings, through the same Start as the CoinJoin page. Where it cannot
// resume, the reason stands in its place with what helps (coinjoin/model.ts `resumeView`).

import type { NetworkInfo } from "../../api/generated/types";
import { useLockStatus } from "../../api/queries";
import { navigate, ui } from "../../app/ui";
import { DashButton } from "../../components/basics";
import { CoinJoinText, resumeView, type CoinJoinView, type ResumeView } from "../../coinjoin/model";
import { useCoinJoinAmount, useCoinJoinView, useMaskedAmount, useMixingAction } from "../../coinjoin/queries";
import { useT } from "../../i18n";

export interface ResumeMixing {
  view: CoinJoinView;
  /** The mixer is idle: the tile and the sheet say Mixing stopped. */
  stopped: boolean;
  resume: ResumeView | null;
  /** Resume mixing, or what helps; resolves `false` when the engine refused the start. */
  press: () => Promise<boolean>;
  busy: boolean;
  /** Why the last start was refused, while Resume mixing is still what is offered. */
  problem: string | null;
}

export function useResumeMixing(walletId: string, network: NetworkInfo, syncing: boolean): ResumeMixing {
  const { view, status } = useCoinJoinView(walletId, network);
  const lock = useLockStatus();
  const amount = useCoinJoinAmount(network);
  const masked = useMaskedAmount(network);
  const mixing = useMixingAction(walletId, network);
  const resume = resumeView(status, { lock: lock.data?.state, syncing, amount, masked });
  const press = async () => {
    switch (resume?.kind) {
      case "resume":
        return mixing.run("start");
      case "unlock":
        ui.set({ dialog: "unlock" });
        break;
      case "settings":
        navigate("settings", { settingsTab: "coinjoin" });
        break;
      case "held":
        navigate("coinJoin");
        break;
    }
    return true;
  };
  const offered = resume?.kind === "resume" || resume?.kind === "unlock";
  return { view, stopped: status?.state === "idle", resume, press, busy: mixing.busy, problem: offered ? mixing.problem : null };
}

/** The tile's subtitle: Mixing stopped, or the running mixer's state where it is news. */
export function mixingTileSubtitle(r: ResumeMixing): string {
  if (r.stopped) return CoinJoinText.stopped;
  return ["starting", "paused", "stopping", "finished"].includes(r.view.state) ? r.view.title : "";
}

const buttonLabel = (r: ResumeView, t: ReturnType<typeof useT>): string | null => {
  switch (r.kind) {
    case "resume":
      return t("coinjoin.resume.action");
    case "unlock":
      return t("coinjoin.resume.unlock");
    case "settings":
      return CoinJoinText.openSettings;
    case "held":
      return t("coinjoin.resume.openCoinJoin");
    default:
      return null;
  }
};

/** Under the Mixing tile: Resume mixing or Unlock to resume, else the reason in a few words. The
 * info sheet has the whole of it; a start the engine refuses opens the sheet, which says why. */
export function ResumeTileAction({ r, onRefused }: { r: ResumeMixing; onRefused: () => void }) {
  const t = useT();
  const { resume } = r;
  if (!resume) return null;
  if (resume.kind !== "resume" && resume.kind !== "unlock")
    return (
      <span className="breakdown-why" data-testid="breakdown-mixing-resume-why" data-kind={resume.kind}>
        {resume.short}
      </span>
    );
  const label = buttonLabel(resume, t);
  return (
    <DashButton
      variant="filledWhiteBlue"
      size="small"
      data-testid="breakdown-mixing-resume"
      data-kind={resume.kind}
      title={label ?? undefined}
      disabled={r.busy}
      onClick={() => void r.press().then((ok) => ok || onRefused())}
    >
      {label}
    </DashButton>
  );
}

/** The Mixing balance sheet's part: the mixer's state and why, then Resume mixing or what helps. */
export function ResumeSheetPart({ r }: { r: ResumeMixing }) {
  const t = useT();
  const { resume, view } = r;
  const title = r.stopped ? CoinJoinText.stopped : view.title;
  if (!title) return null;
  // The reason, where there is one, says what the view's line says, and more.
  const line = resume?.reason ? null : view.line;
  const state = r.stopped && line ? line : line ? `${title}: ${line}` : title;
  const label = resume && buttonLabel(resume, t);
  return (
    <div className="balance-info-mixing" data-testid="balance-info-mixing">
      <p className="field-hint" role="status" data-testid="balance-info-mixing-state">
        {state}
      </p>
      {resume?.reason && (
        <p className="field-hint" data-testid="balance-info-resume-why" data-kind={resume.kind}>
          {resume.reason}
        </p>
      )}
      {r.problem && (
        <p className="form-problem" role="alert" data-testid="balance-info-resume-problem">
          {r.problem}
        </p>
      )}
      {resume && label && (
        <DashButton variant={resume.kind === "resume" ? "filledBlue" : "tintedBlue"} size="small" data-testid="balance-info-resume" data-kind={resume.kind} disabled={r.busy} onClick={() => void r.press()}>
          {label}
        </DashButton>
      )}
    </div>
  );
}
