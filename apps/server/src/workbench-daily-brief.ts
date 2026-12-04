import type { FastifyInstance } from "fastify";
import type { BoardFollowAttention } from "./project-board-follow-scheduler.js";
import { readBoardTaskEvidence } from "./project-board-nexus-evidence.js";
import { getSession, getWorkbenchBoard, getWorkbenchDailyBrief, saveWorkbenchDailyBrief } from "./store.js";

type Board = ReturnType<typeof getWorkbenchBoard>;
type TaskEvidence = Awaited<ReturnType<typeof readBoardTaskEvidence>>;
type BriefItem = { id: string; projectId: string | null; title: string; threadId?: string | null; status: string;
  dueDate?: string | null; progress?: number | null; observedAt?: string;
  followReason?: BoardFollowAttention["reason"] | "executor_unverified"; coordinationPath?: string | null };
type DailyBrief = { day: string; generatedAt: string; completed: BriefItem[]; inProgress: BriefItem[];
  attention: BriefItem[]; weekDue: BriefItem[]; overdue: BriefItem[] };

function localDay(clock: Intl.DateTimeFormat, date: Date): { day: string; hour: number } {
  const parts = Object.fromEntries(clock.formatToParts(date).map(({ type, value }) => [type, value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function offsetDay(day: string, offset: number): string {
  const date = new Date(day + "T12:00:00Z");
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function localClock(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  });
}

function validDate(value?: string): Date | undefined {
  if (!value) return;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

export function projectDailyBrief(board: Board, official: TaskEvidence["boardTasks"], clock: Intl.DateTimeFormat, now: Date,
  unassigned: TaskEvidence["unassigned"] = [], follow: BoardFollowAttention[] = []): DailyBrief {
  const { day } = localDay(clock, now);
  const weekday = new Date(day + "T12:00:00Z").getUTCDay();
  const start = offsetDay(day, -((weekday + 6) % 7));
  const end = offsetDay(start, 6);
  const completed: BriefItem[] = [];
  const inProgress: BriefItem[] = [];
  const attention: BriefItem[] = [];
  const due: BriefItem[] = [];
  const handoffs = new Map(follow.map((task) => [`${task.projectId}/${task.nodeId}/${task.taskId}`, task]));
  const linked = new Set(official.map(({ localTaskId }) => localTaskId));
  for (const { id, title, projectId, state: status, threadId, updatedAt, dueDate, progress } of board.tasks) {
    if (linked.has(id)) continue;
    const item = { id, title, projectId, status, threadId, dueDate, progress };
    if (status !== "completed" && dueDate) due.push(item);
    if (status === "completed" && localDay(clock, new Date(updatedAt)).day === day) completed.push(item);
    if (status === "review" || status === "blocked") attention.push(item);
    else if (status === "in_progress") inProgress.push(item);
  }
  const sources = [...official, ...unassigned.map((task) => ({ ...task, projectId: null,
    available: false, threadId: null, dueDate: null }))];
  for (const task of sources) {
    const item = { id: task.nodeId ? `${task.nodeId}/${task.taskId}` : task.taskId, title: task.title, projectId: task.projectId, status: task.status,
      threadId: task.threadId, dueDate: task.dueDate, progress: task.totalSteps ? Math.floor(task.completedSteps * 100 / task.totalSteps) : null,
      observedAt: task.available ? undefined : task.observedAt };
    const updatedAt = validDate(task.updatedAt);
    if (task.review === "pass" && task.status === "completed" && task.totalSteps > 0 && task.completedSteps === task.totalSteps) {
      if (updatedAt && localDay(clock, updatedAt).day === day) completed.push(item);
      continue;
    }
    if (task.status === "cancelled") continue;
    if (task.dueDate) due.push(item);
    if (task.requiresApproval) attention.push({ ...item, status: "approval" });
    else if ("connectionAuthorization" in task && task.connectionAuthorization) {
      attention.push({ ...item, status: task.connectionAuthorization });
    }
    else if (task.status === "completed" || task.phase === "review" || task.phase === "final_review" || task.phase === "closeout") {
      attention.push({ ...item, status: "review" });
    }
    else if (task.status === "blocked") attention.push(item);
    else {
      const handoff = handoffs.get(`${task.projectId}/${task.nodeId}/${task.taskId}`);
      if ("executorCheckAt" in task && task.executorCheckAt && handoff?.reason !== "receipt_review") {
        attention.push({ ...item, followReason: "executor_unverified" });
      } else if (handoff) attention.push({ ...item, followReason: handoff.reason, coordinationPath: handoff.coordinationPath });
      else if (task.status === "active") inProgress.push(item);
    }
  }
  due.sort((a, b) => a.dueDate!.localeCompare(b.dueDate!));
  return { day, generatedAt: now.toISOString(), completed, inProgress, attention,
    weekDue: due.filter(({ dueDate }) => dueDate! >= start && dueDate! <= end),
    overdue: due.filter(({ dueDate }) => dueDate! < day) };
}

export function registerWorkbenchDailyBrief(app: FastifyInstance, accountKey: () => string,
  readFollowAttention: (accountId: string) => BoardFollowAttention[] = () => [], coreMode = false): void {
  const timeZone = process.env.MIRROR_BOARD_DAILY_TIMEZONE?.trim();
  let clock: Intl.DateTimeFormat | undefined;
  if (timeZone) {
    try { clock = localClock(timeZone); }
    catch { app.log.warn("Invalid Mirror daily brief time zone"); }
  }
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let closed = false;

  async function tick() {
    if (!timeZone || !clock || running || closed || !getSession()) return;
    const now = new Date();
    const { day, hour } = localDay(clock, now);
    if (hour < 10) return;
    const account = accountKey();
    const prior = getWorkbenchDailyBrief(account, timeZone);
    if (prior && (JSON.parse(prior) as DailyBrief).day >= day) return;
    running = true;
    try {
      const board = getWorkbenchBoard(account);
      const { boardTasks, unassigned } = await readBoardTaskEvidence(account, board.projects, board.tasks, coreMode ? accountKey : undefined);
      if (closed || getSession()?.accountId !== account || accountKey() !== account) return;
      saveWorkbenchDailyBrief(account, timeZone, day, JSON.stringify(projectDailyBrief(board, boardTasks, clock, now, unassigned, readFollowAttention(account))));
    } finally {
      running = false;
    }
  }

  app.get("/api/workbench/board/daily-brief", (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!clock || !timeZone) return { configured: false };
    const prior = getWorkbenchDailyBrief(accountKey(), timeZone);
    return { configured: true, timeZone, brief: prior ? JSON.parse(prior) as DailyBrief : null };
  });
  if (!clock) return;
  const run = () => void tick().catch(() => app.log.warn("Unable to generate Mirror daily brief"));
  app.addHook("onReady", async () => { run(); timer = setInterval(run, 60_000); timer.unref(); });
  app.addHook("onClose", async () => { closed = true; clearInterval(timer); });
}
