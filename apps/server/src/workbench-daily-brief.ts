import type { FastifyInstance } from "fastify";
import type { BoardFollowAttention } from "./project-board-follow-scheduler.js";
import { readBoardTaskEvidence } from "./project-board-nexus-evidence.js";
import {
  getSession, getWorkbenchBoard, getWorkbenchDailyBrief, getWorkbenchDailyBriefSchedule,
  saveWorkbenchDailyBrief, saveWorkbenchDailyBriefSchedule, type DailyBriefSchedule,
} from "./store.js";

type Board = ReturnType<typeof getWorkbenchBoard>;
type TaskEvidence = Awaited<ReturnType<typeof readBoardTaskEvidence>>;
type BriefItem = { id: string; projectId: string | null; title: string; threadId?: string | null; status: string;
  dueDate?: string | null; progress?: number | null; observedAt?: string;
  followReason?: BoardFollowAttention["reason"] | "executor_unverified"; coordinationPath?: string | null };
type DailyBrief = { day: string; generatedAt: string; completed: BriefItem[]; inProgress: BriefItem[];
  attention: BriefItem[]; weekDue: BriefItem[]; overdue: BriefItem[] };

function localDay(clock: Intl.DateTimeFormat, date: Date): { day: string; minuteOfDay: number } {
  const parts = Object.fromEntries(clock.formatToParts(date).map(({ type, value }) => [type, value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, minuteOfDay: Number(parts.hour) * 60 + Number(parts.minute ?? 0) };
}

function offsetDay(day: string, offset: number): string {
  const date = new Date(day + "T12:00:00Z");
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function localClock(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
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
  const defaultZone = process.env.MIRROR_BOARD_DAILY_TIMEZONE?.trim();
  let fallback: DailyBriefSchedule | null = null;
  if (defaultZone) {
    try { localClock(defaultZone); fallback = { timeZone: defaultZone, time: "10:00" }; }
    catch { app.log.warn("Invalid Mirror daily brief time zone"); }
  }
  const scheduleFor = (account: string) => getWorkbenchDailyBriefSchedule(account) ?? fallback;
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let closed = false;

  async function tick() {
    if (running || closed) return;
    const account = accountKey();
    if (account === "default" || getSession()?.accountId !== account) return;
    const schedule = scheduleFor(account);
    if (!schedule) return;
    const { timeZone, time } = schedule;
    const clock = localClock(timeZone);
    const now = new Date();
    const { day, minuteOfDay } = localDay(clock, now);
    const [hour, minute] = time.split(":").map(Number);
    if (minuteOfDay < hour * 60 + minute) return;
    const prior = getWorkbenchDailyBrief(account, timeZone);
    if (prior && (JSON.parse(prior) as DailyBrief).day >= day) return;
    running = true;
    try {
      const board = getWorkbenchBoard(account);
      const { boardTasks, unassigned } = await readBoardTaskEvidence(account, board.projects, board.tasks, coreMode ? accountKey : undefined);
      const current = scheduleFor(account);
      if (closed || getSession()?.accountId !== account || accountKey() !== account ||
        current?.timeZone !== timeZone || current.time !== time) return;
      saveWorkbenchDailyBrief(account, timeZone, day, JSON.stringify(projectDailyBrief(board, boardTasks, clock, now, unassigned, readFollowAttention(account))));
    } finally {
      running = false;
    }
  }

  function snapshot(account: string) {
    const schedule = scheduleFor(account);
    if (!schedule) return { configured: false };
    const prior = getWorkbenchDailyBrief(account, schedule.timeZone);
    return { configured: true, ...schedule, brief: prior ? JSON.parse(prior) as DailyBrief : null };
  }

  const url = "/api/workbench/board/daily-brief";
  app.get(url, (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return snapshot(accountKey());
  });
  app.put(url, { bodyLimit: 1024 }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const account = accountKey();
    if (account === "default" || getSession()?.accountId !== account) {
      return reply.code(401).send({ error: "请先验证当前 ChatGPT 账号。" });
    }
    const { time, timeZone } = (request.body ?? {}) as Partial<DailyBriefSchedule>;
    if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      typeof timeZone !== "string" || timeZone.length > 128 || !/^[A-Za-z][A-Za-z_+0-9/-]*$/.test(timeZone)) {
      return reply.code(400).send({ error: "请填写有效的简报时间和时区。" });
    }
    try { localClock(timeZone); }
    catch { return reply.code(400).send({ error: "无法识别时区。" }); }
    saveWorkbenchDailyBriefSchedule(account, { time, timeZone });
    run();
    return snapshot(account);
  });

  const run = () => void tick().catch(() => app.log.warn("Unable to generate Mirror daily brief"));
  app.addHook("onReady", async () => { run(); timer = setInterval(run, 60_000); timer.unref(); });
  app.addHook("onClose", async () => { closed = true; clearInterval(timer); });
}
