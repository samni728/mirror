import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  fingerprintValue, getWorkbenchBoard, getWorkbenchProject, getStoredLiveNexusTask, markLiveNexusTaskUnavailable,
  setLiveNexusTaskFollow, setLiveNexusTaskFollows, storeLiveNexusTask, type LiveNexusTask, type LiveNexusTaskEvidence, type LiveNexusTaskStorageScope,
} from "./store.js";
import { parseNexusConnection, readOfficialNexusTask, type NexusConnection } from "./workbench-nexus.js";

const configLimit = 64 * 1024;
const pollEveryMs = 60_000;
const refreshWaitMs = 15_000;
const evidenceAgeMs = 3 * pollEveryMs;
const officialId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const taskId = z.string().regex(/^tsk_[a-f0-9]{16}$/);
const projectName = z.string().min(1).max(120).refine((value) => value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value));
const timestamp = z.string().datetime().regex(/^.{19}(?:\.\d{1,9})?Z$/);
const targetSchema = z.object({ projectId: z.string().uuid(), nodeId: officialId, taskId, nexusProject: projectName, threadId: z.string().uuid().optional() }).strict();
const configSchema = z.object({
  url: z.string().min(1).max(2048), token: z.string().min(1).max(4096),
  accountId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,249}$/).refine((value) => value !== "default"),
  targets: z.array(targetSchema).max(32),
}).strict().refine(({ targets }) => (
  new Set(targets.map((entry) => `${entry.projectId}/${entry.taskId}`)).size === targets.length &&
  new Set(targets.map((entry) => `${entry.nodeId}/${entry.taskId}`)).size === targets.length
));

type TaskTarget = LiveNexusTaskStorageScope & { threadId?: string };
type TaskSyncConfig = NexusConnection & { accountId: string; targets: TaskTarget[] };

function loadConfig(accountId: string): TaskSyncConfig | undefined {
  const file = process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE;
  if (!file || accountId === "default") return;
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size > configLimit) return;
    const bytes = Buffer.alloc(configLimit + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count > configLimit) return;
    const parsed = configSchema.safeParse(JSON.parse(bytes.toString("utf8", 0, count)));
    if (!parsed.success || parsed.data.accountId !== accountId) return;
    const nexus = parseNexusConnection(parsed.data.url, parsed.data.token);
    if (!nexus) return;
    const endpointFingerprint = fingerprintValue(nexus.url.href);
    return { ...nexus, accountId, targets: parsed.data.targets.map((target) => ({ ...target, endpointFingerprint })) };
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const taskPhase = z.enum(["plan", "planning", "execute", "review", "final_review", "closeout", "complete", "completed", "done"]);
const stepState = z.enum(["pending", "in_progress", "completed", "blocked", "skipped", "cancelled"]);
const officialStep = z.object({ id: officialId, phase: taskPhase.optional(), status: stepState, updated_at: timestamp.optional() });
const reviewStatus = z.enum(["not_started", "pass", "failed"]);
const officialTask = z.object({
  action: z.literal("get"),
  node_id: officialId.optional(),
  task: z.object({
    id: taskId, node_id: officialId.optional(), project: projectName.optional(),
    title: z.string().max(200).transform((value) => value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim()).pipe(z.string().min(1)),
    status: z.enum(["active", "blocked", "cancelled", "completed"]), phase: taskPhase,
    updated_at: timestamp, steps: z.array(officialStep).max(200),
    approval_required: z.boolean().optional(),
    current_step_id: officialId.nullish(),
    current_step: z.object({ id: officialId, status: stepState.optional(), approval_required: z.boolean().optional() }).nullish(),
    review_status: z.enum(["not_started", "pending", "pass", "failed"]).optional(),
    final_review: z.object({ status: reviewStatus, missing_checks: z.array(z.unknown()).max(100).optional() }).nullish(),
  }),
});

function projectEvidence(value: unknown, target: LiveNexusTaskStorageScope): LiveNexusTaskEvidence | undefined {
  const parsed = officialTask.safeParse(value);
  if (!parsed.success) return;
  const { task, node_id: nodeId } = parsed.data;
  if (task.id !== target.taskId || (task.project !== undefined && task.project !== target.nexusProject) ||
    (nodeId !== undefined && nodeId !== target.nodeId) || (task.node_id !== undefined && task.node_id !== target.nodeId)) return;
  const steps = new Map(task.steps.map((step) => [step.id, step]));
  if (steps.size !== task.steps.length) return;
  const declaredId = task.current_step_id ?? task.current_step?.id;
  const declared = declaredId ? steps.get(declaredId) : undefined;
  if ((declaredId && !declared) || (task.current_step && (task.current_step.id !== declaredId ||
    (task.current_step.status !== undefined && task.current_step.status !== declared?.status)))) return;

  const totalSteps = task.steps.length;
  const completedSteps = task.steps.filter((step) => step.status === "completed").length;
  const review = task.final_review?.status ?? "unknown";
  const accepted = review === "pass" && (task.review_status === undefined || task.review_status === "pass") &&
    !task.final_review?.missing_checks?.length && totalSteps > 0 && completedSteps === totalSteps;
  const awaitingReview = task.status === "completed" && !accepted;
  let step: z.infer<typeof officialStep> | undefined;
  if (task.status === "active" && task.phase === "execute") {
    const unfinished = task.steps.filter((candidate) => candidate.status !== "completed" && candidate.status !== "skipped");
    const first = unfinished[0];
    const running = unfinished.filter((candidate) => candidate.status === "in_progress");
    if (first && first.phase === task.phase && (!declared || first.id === declared.id) &&
      (running.length === 0 || (running.length === 1 && running[0] === first))) step = first;
  }
  return {
    title: task.title, status: awaitingReview ? "unknown" : task.status, phase: awaitingReview ? "review" : task.phase,
    stepId: step?.id ?? null, stepStatus: step?.status ?? null, checkpointVersion: step?.updated_at ?? task.updated_at,
    checkpointAt: step?.updated_at ?? task.updated_at,
    requiresApproval: task.approval_required === true || task.current_step?.approval_required === true,
    officialProjectVerified: task.project === target.nexusProject,
    completedSteps, totalSteps, progress: totalSteps ? Math.floor(completedSteps * 100 / totalSteps) : null, review,
    observedAt: new Date().toISOString(), updatedAt: task.updated_at,
  };
}

function sourceVersion(timestamp: string): string {
  return `${timestamp.slice(0, 19)}${timestamp.slice(19, -1).slice(1).padEnd(9, "0")}`;
}

function matchingTargets(config: TaskSyncConfig, projectId?: string): TaskTarget[] {
  const projects = new Set(getWorkbenchBoard(config.accountId).projects.map(({ id }) => id));
  return config.targets.filter((target) => projects.has(target.projectId) && (projectId === undefined || target.projectId === projectId));
}

function isFresh(task: LiveNexusTask): boolean {
  const age = Date.now() - Date.parse(task.observedAt);
  return task.available && age >= 0 && age <= evidenceAgeMs;
}

function readObservations(config: TaskSyncConfig, targets: LiveNexusTaskStorageScope[]): LiveNexusTask[] {
  return targets.flatMap((target) => {
    const task = getStoredLiveNexusTask(config.accountId, target);
    return task ? [{ ...task, available: isFresh(task) }] : [];
  });
}

export function listLiveNexusTasks(accountId: string): LiveNexusTask[] {
  const config = loadConfig(accountId);
  return config ? readObservations(config, matchingTargets(config)).filter((task) => task.officialProjectVerified && task.available) : [];
}

export function readLiveBoardTasks(accountId: string, projects: ReturnType<typeof getWorkbenchBoard>["projects"]) {
  const config = loadConfig(accountId);
  const threads = new Map(projects.map((project) => [project.id, new Set(project.threads.map((thread) => thread.id))]));
  if (!config) return [];
  return config.targets.flatMap((target) => {
    const allowedThreads = threads.get(target.projectId);
    if (!allowedThreads) return [];
    const task = getStoredLiveNexusTask(accountId, target);
    if (!task) return [];
    return [{ ...task, available: isFresh(task), threadId: target.threadId && allowedThreads.has(target.threadId) ? target.threadId : null }];
  });
}

const activeReads = new Map<string, Promise<void>>();
function targetIsCurrent(config: TaskSyncConfig, target: LiveNexusTaskStorageScope, accountKey: () => string): boolean {
  if (accountKey() !== config.accountId || !getWorkbenchProject(config.accountId, target.projectId)) return false;
  const current = loadConfig(config.accountId);
  return Boolean(current && current.url.href === config.url.href && current.token === config.token && current.targets.some((entry) =>
    entry.projectId === target.projectId && entry.nodeId === target.nodeId && entry.taskId === target.taskId && entry.nexusProject === target.nexusProject));
}

function refreshTarget(config: TaskSyncConfig, target: LiveNexusTaskStorageScope, accountKey: () => string, signal?: AbortSignal) {
  const key = `${config.accountId}/${target.endpointFingerprint}/${target.projectId}/${target.taskId}`;
  const active = activeReads.get(key);
  if (active) return active;
  const pending = (async () => {
    if (signal?.aborted || !targetIsCurrent(config, target, accountKey)) return;
    let evidence: LiveNexusTaskEvidence | undefined;
    try { evidence = projectEvidence(await readOfficialNexusTask(config, target.nodeId, target.taskId, signal), target); }
    catch { /* Keep the last validated projection when NexusDock is unavailable. */ }
    if (signal?.aborted || !targetIsCurrent(config, target, accountKey)) return;
    if (!evidence || !storeLiveNexusTask(config.accountId, target, evidence, sourceVersion(evidence.updatedAt))) {
      markLiveNexusTaskUnavailable(config.accountId, target);
    }
  })().finally(() => activeReads.delete(key));
  activeReads.set(key, pending);
  return pending;
}

async function refresh(config: TaskSyncConfig, targets: LiveNexusTaskStorageScope[], accountKey: () => string, signal?: AbortSignal) {
  for (let index = 0; index < targets.length && !signal?.aborted; index += 4) {
    await Promise.allSettled(targets.slice(index, index + 4).map((target) => refreshTarget(config, target, accountKey, signal)));
  }
}

export function startNexusTaskSync(accountKey: () => string): () => void {
  const stop = new AbortController();
  let running = false;
  async function tick() {
    if (running || stop.signal.aborted) return;
    running = true;
    try {
      const config = loadConfig(accountKey());
      if (config) await refresh(config, matchingTargets(config), accountKey, stop.signal);
    } catch { /* A local read failure does not discard previous evidence. */ }
    finally { running = false; }
  }
  const timer = setInterval(() => void tick(), pollEveryMs);
  timer.unref();
  void tick();
  return () => { stop.abort(); clearInterval(timer); };
}

const route = "/api/workbench/board/projects/:id/live";
const projectParam = z.object({ id: z.string().uuid() });
const taskParam = projectParam.extend({ taskId });
const followBody = z.object({ enabled: z.boolean() }).strict();
const taskFollowSelection = z.object({ enabled: z.boolean(), tasks: z.array(targetSchema.pick({ projectId: true, taskId: true })).min(1).max(32) })
  .strict().refine(({ tasks }) => new Set(tasks.map(({ projectId, taskId }) => `${projectId}/${taskId}`)).size === tasks.length);

function projectLive(accountId: string, projectId: string) {
  if (!getWorkbenchBoard(accountId).projects.some(({ id }) => id === projectId)) return;
  const config = loadConfig(accountId);
  const targets = config?.targets.filter((target) => target.projectId === projectId) ?? [];
  return { config, targets };
}

function snapshot(config?: TaskSyncConfig, targets: LiveNexusTaskStorageScope[] = []) {
  return { source: "nexusdock_live", configured: Boolean(config && targets.length), tasks: config ? readObservations(config, targets) : [] };
}

export function registerLiveNexusBoard(app: FastifyInstance, accountKey: () => string): void {
  const throttles = new Map<string, number>();
  app.patch("/api/workbench/board/official/follow", { bodyLimit: 4096 }, (request, reply) => {
    const selection = taskFollowSelection.parse(request.body);
    const accountId = accountKey();
    const config = loadConfig(accountId);
    reply.header("Cache-Control", "no-store");
    if (!config) return reply.code(409).send({ error: "NexusDock 实时连接待授权" });
    const configured = matchingTargets(config);
    const targets: LiveNexusTaskStorageScope[] = [];
    for (const { projectId, taskId } of selection.tasks) {
      const target = configured.find((entry) => entry.projectId === projectId && entry.taskId === taskId);
      const task = target && getStoredLiveNexusTask(accountId, target);
      if (!target || !task) return reply.code(404).send({ error: "找不到所选官方任务" });
      if (selection.enabled && (!isFresh(task) || !task.officialProjectVerified || task.status !== "active" ||
          task.phase !== "execute" || task.stepStatus !== "in_progress" || !task.stepId || task.requiresApproval)) {
        return reply.code(409).send({ error: "所选任务状态已变化，请刷新后重试" });
      }
      targets.push(target);
    }
    if (!setLiveNexusTaskFollows(accountId, targets, selection.enabled)) {
      return reply.code(409).send({ error: "所选任务状态已变化，请刷新后重试" });
    }
    return reply.code(204).send();
  });
  app.get(route, (request, reply) => {
    const { id } = projectParam.parse(request.params);
    reply.header("Cache-Control", "no-store");
    const scoped = projectLive(accountKey(), id);
    if (!scoped) return reply.code(404).send({ error: "Project not found" });
    return snapshot(scoped.config, scoped.targets);
  });

  app.patch(`${route}/:taskId`, { bodyLimit: 1024 }, (request, reply) => {
    const { id, taskId } = taskParam.parse(request.params);
    const { enabled } = followBody.parse(request.body);
    const accountId = accountKey();
    reply.header("Cache-Control", "no-store");
    const target = projectLive(accountId, id)?.targets.find((entry) => entry.taskId === taskId);
    const previous = target && getStoredLiveNexusTask(accountId, target);
    if (!target || !previous) return reply.code(404).send({ error: "Official task not found" });
    if (enabled && (!previous.officialProjectVerified || !isFresh(previous) || previous.status === "completed" || previous.status === "cancelled")) {
      return reply.code(409).send({ error: "A current, project-verified task is needed to enable Follow" });
    }
    const saved = setLiveNexusTaskFollow(accountId, target, enabled);
    if (!saved) return reply.code(409).send({ error: "Official task evidence changed" });
    return { ...saved, available: isFresh(saved) };
  });

  app.post(`${route}/refresh`, { bodyLimit: 1024 }, async (request, reply) => {
    const { id } = projectParam.parse(request.params);
    const accountId = accountKey();
    reply.header("Cache-Control", "no-store");
    const scoped = projectLive(accountId, id);
    if (!scoped?.config || !scoped.targets.length) return reply.code(404).send({ error: "Project task sync not configured" });
    const now = Date.now();
    for (const [key, until] of throttles) if (until <= now) throttles.delete(key);
    const key = `${accountId}/${id}`;
    const until = throttles.get(key);
    if (until !== undefined) {
      return reply.code(429).header("Retry-After", String(Math.ceil((until - now) / 1000))).send({ error: "Refresh is throttled" });
    }
    throttles.set(key, now + refreshWaitMs);
    await refresh(scoped.config, scoped.targets, accountKey);
    const current = accountKey() === accountId && projectLive(accountId, id);
    return current ? snapshot(current.config, current.targets) : reply.code(404).send({ error: "Project not found" });
  });
}
