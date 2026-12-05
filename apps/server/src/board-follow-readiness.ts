export type BoardScheduleHold = "scheduler_unconfigured" | "coordination_unverified" | "receipt_review" | "core_selection_unverified";
export type TaskFollowHold = "approval_required" | "evidence_unavailable" | "project_unverified" | "checkpoint_unavailable";

type FollowTaskEvidence = {
  nodeId: string; taskId: string; nexusProject: string;
  status: string; phase: string; stepId: string | null; stepStatus: string | null;
  checkpointVersion: string | null; checkpointAt?: string; observedAt: string;
  officialProjectVerified: boolean; requiresApproval?: boolean; available?: boolean;
};
type TaskFollowAssessment = { hold: TaskFollowHold } |
  { hold: null; stepId: string; checkpointVersion: string };

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const projectIdentifier = /^[a-z][a-z0-9_-]{0,63}$/;
const freshnessMs = 120_000;

export function assessBoardFollowTask(task: FollowTaskEvidence, now: number, requireCheckpointTime: boolean, includePending = false): TaskFollowAssessment {
  if (task.requiresApproval) return { hold: "approval_required" };
  const age = now - Date.parse(task.observedAt);
  if (task.available === false || !Number.isFinite(age) || age < -5_000 || age > freshnessMs) {
    return { hold: "evidence_unavailable" };
  }
  if (!task.officialProjectVerified || !projectIdentifier.test(task.nexusProject)) return { hold: "project_unverified" };
  const eligibleStep = task.stepStatus === "in_progress" || (includePending && task.stepStatus === "pending");
  if (task.status !== "active" || task.phase !== "execute" || !eligibleStep ||
    !task.stepId || !task.checkpointVersion || ![task.nodeId, task.taskId, task.stepId].every((id) => identifier.test(id)) ||
    (requireCheckpointTime && !Number.isFinite(Date.parse(task.checkpointAt ?? "")))) {
    return { hold: "checkpoint_unavailable" };
  }
  return { hold: null, stepId: task.stepId, checkpointVersion: task.checkpointVersion };
}
