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
  press: () => void;
  busy: boolean;
  problem: string | null;
}

export function useResumeMixing(walletId: string, network: NetworkInfo, syncing: boolean): ResumeMixing {
  const { view, status } = useCoinJoinView(walletId, network);
  const lock = useLockStatus();
  const amount = useCoinJoinAmount(network);
  const masked = useMaskedAmount(network);
  const mixing = useMixingAction(walletId, network);
  const resume = resumeView(status, { lock: lock.data?.state, syncing, amount: (duffs) => masked ?? amount(duffs) });
  const press = () => {
    switch (resume?.kind) {
      case "resume":
        return void mixing.run("start");
      case "unlock":
        return ui.set({ dialog: "unlock" });
      case "settings":
        return navigate("settings", { settingsTab: "coinjoin" });
      case "held":
        return navigate("coinJoin");
    }
  };
  return { view, stopped: status?.state === "idle", resume, press, busy: mixing.busy, problem: mixing.problem };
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

/** Under the Mixing tile: Resume mixing or Unlock to resume, else the reason in a few words (the
 * info sheet has the whole of it), and a refused start's reason. */
export function ResumeTileAction({ r }: { r: ResumeMixing }) {
  const t = useT();
  const { resume } = r;
  if (!resume) return null;
  const button = resume.kind === "resume" || resume.kind === "unlock";
  return (
    <>
      {button ? (
        <DashButton variant="tintedWhite" size="small" data-testid="breakdown-mixing-resume" data-kind={resume.kind} disabled={r.busy} onClick={r.press}>
          {buttonLabel(resume, t)}
        </DashButton>
      ) : (
        <span className="breakdown-why" data-testid="breakdown-mixing-resume-why" data-kind={resume.kind}>
          {resume.short}
        </span>
      )}
      {r.problem && (
        <span className="breakdown-why" role="alert" data-testid="breakdown-mixing-resume-problem">
          {r.problem}
        </span>
      )}
    </>
  );
}

/** The Mixing balance sheet's part: the mixer's state and why, then Resume mixing or what helps. */
export function ResumeSheetPart({ r }: { r: ResumeMixing }) {
  const t = useT();
  const { resume, view } = r;
  const title = r.stopped ? CoinJoinText.stopped : view.title;
  if (!title) return null;
  const label = resume && buttonLabel(resume, t);
  return (
    <div className="balance-info-mixing" data-testid="balance-info-mixing">
      <p className="field-hint" data-testid="balance-info-mixing-state">
        {r.stopped && view.line ? view.line : view.line ? `${title}: ${view.line}` : title}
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
        <DashButton variant={resume.kind === "resume" ? "filledBlue" : "tintedBlue"} size="small" data-testid="balance-info-resume" data-kind={resume.kind} disabled={r.busy} onClick={r.press}>
          {label}
        </DashButton>
      )}
    </div>
  );
}
