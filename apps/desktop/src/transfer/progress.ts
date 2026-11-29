import type { AppEvent } from "../api/generated/AppEvent";
import type { MoveProgressStatus } from "../api/generated/MoveProgressStatus";
import type { MoveStage } from "../api/generated/MoveStage";

export type MoveProgressEvent = Extract<AppEvent, { kind: "moveProgress" }>;
export type MoveProgressUpdate = Pick<MoveProgressEvent, "progressId" | "stage" | "status">;
export type MoveStep = { stage: MoveStage; state: "upcoming" | "current" | "done" | "waiting" } | { stage: MoveStage; state: "failed"; code?: string };

export const CORE_TO_PLATFORM_STAGES = ["checkTransfer", "coreAssetLock", "platformSubmission", "creditPlatform"] as const satisfies readonly MoveStage[];
export const RESUME_PLATFORM_FUND_STAGES = ["checkTransfer", "confirmCoreLock", "platformSubmission", "creditPlatform"] as const satisfies readonly MoveStage[];
export const PLATFORM_TO_CORE_STAGES = ["checkTransfer", "buildPlatformWithdrawal", "platformSubmission", "confirmPlatformWithdrawal"] as const satisfies readonly MoveStage[];

export function moveSteps(stages: readonly MoveStage[], stage: MoveStage, status: { kind: MoveProgressStatus["kind"]; code?: string }): MoveStep[] {
  const current = stages.indexOf(stage);
  return stages.map((step, index) => {
    if (index < current || status.kind === "done") return { stage: step, state: "done" };
    if (index > current) return { stage: step, state: "upcoming" };
    if (status.kind === "failed") return { stage: step, state: "failed", code: status.code };
    return { stage: step, state: status.kind === "pending" ? "waiting" : "current" };
  });
}

export class MoveProgress {
  private id: number | undefined;
  private stages: readonly MoveStage[] = [];
  private event: MoveProgressUpdate | undefined;

  clear() {
    this.id = undefined;
    this.event = undefined;
  }

  start(stages: readonly MoveStage[]): number {
    this.stages = stages;
    this.id = crypto.getRandomValues(new Uint32Array(1))[0];
    return this.id;
  }

  record(event: MoveProgressUpdate): boolean {
    if (event.progressId !== this.id || !this.stages.includes(event.stage)) return false;
    if (this.event && this.stages.indexOf(event.stage) < this.stages.indexOf(this.event.stage)) return false;
    if (this.event && this.event.status.kind !== "running" && event.status.kind === "running") return false;
    this.event = event;
    return true;
  }

  steps(final?: "done" | "failed"): MoveStep[] {
    if (!this.event) return [];
    const { stage, status } = this.event;
    const lastStage = final === "failed" ? (this.stages.at(-1) ?? stage) : stage;
    return moveSteps(this.stages, lastStage, final ? { kind: final } : status);
  }
}
