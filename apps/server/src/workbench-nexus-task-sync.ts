import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assessBoardFollowTask, type BoardScheduleHold } from "./board-follow-readiness.js";
import {
  findVerifiedWorkbenchThread, fingerprintValue, getSession, getWorkbenchBoard, getWorkbenchProject, getStoredLiveNexusTask, markLiveNexusTaskUnavailable,
  setLiveNexusTaskFollow, setLiveNexusTaskFollows, storeLiveNexusTask, type LiveNexusTask, type LiveNexusTaskEvidence, type LiveNexusTaskStorageScope,
} from "./store.js";
import { coreFollowTaskKey, NexusDockStatusError, parseNexusConnection, parseNexusEndpoint, readOfficialNexusTask, readOrSetCoreFollow,
  type CoreFollowQuery, type CoreFollowTask, type NexusTaskAuthorization } from "./workbench-nexus.js";
import { nexusOAuthReadiness, readNexusOAuthConnection } from "./workbench-nexus-oauth.js";

const configLimit = 64 * 1024;
const pollEveryMs = 60_000;
const refreshWaitMs = 15_000;
const evidenceAgeMs = 3 * pollEveryMs;
const officialId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const taskId = z.string().regex(/^tsk_[a-f0-9]{16}$/);
const projectName = z.string().min(1).max(120).refine((value) => value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value));
const timestamp = z.string().datetime().regex(/^.{19}(?:\.\d{1,9})?Z$/);
const targetSchema = z.object({ projectId: z.string().uuid(), nodeId: officialId, taskId, nexusProject: projectName.optional(),
  threadId: z.string().uuid().optional(), localTaskId: z.string().uuid().optional() }).strict();
const configSchema = z.object({
  url: z.string().min(1).max(2048), token: z.string().min(1).max(4096).optional(),
  oauthSessionFile: z.string().max(4096).refine(path.isAbsolute).optional(),
  accountId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,249}$/).refine((value) => value !== "default"),
  targets: z.array(targetSchema).max(32),
}).strict().refine(({ targets, token, oauthSessionFile }) => (
  Boolean(token) !== Boolean(oauthSessionFile) &&
  new Set(targets.map((entry) => `${entry.projectId}/${entry.taskId}`)).size === targets.length &&
  new Set(targets.map((entry) => `${entry.nodeId}/${entry.taskId}`)).size === targets.length
));

type TaskTarget = LiveNexusTaskStorageScope & { threadId?: string; localTaskId?: string };
type TaskSyncConfig = { url: URL; accountId: string; credential: { kind: "static" | "oauth"; value: string };
  targets: TaskTarget[]; configurationFingerprint: string; deviceClientId?: string };

export function readPrivateJson(file: string, limit: number) {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size > limit) return;
    const bytes = Buffer.alloc(limit + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count > limit) return;
    return JSON.parse(bytes.toString("utf8", 0, count)) as unknown;
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readTaskConfig(accountId: string, file: string): TaskSyncConfig | undefined {
  const parsed = configSchema.safeParse(readPrivateJson(file, configLimit));
  if (!parsed.success || parsed.data.accountId !== accountId) return;
  const { token, oauthSessionFile } = parsed.data;
  const credential: TaskSyncConfig["credential"] | undefined = token ? { kind: "static", value: token }
    : oauthSessionFile ? { kind: "oauth", value: oauthSessionFile } : undefined;
  if (!credential) return;
  const url = credential.kind === "static" ? parseNexusConnection(parsed.data.url, credential.value)?.url : parseNexusEndpoint(parsed.data.url);
  if (!url || (credential.kind === "oauth" && url.pathname !== "/mcp")) return;
  const endpointFingerprint = fingerprintValue(credential.kind === "static" ? url.href : [url.href, credential.value]);
  return { url, credential, accountId, configurationFingerprint: fingerprintValue(parsed.data), targets: parsed.data.targets.map((target) =>
    ({ ...target, nexusProject: target.nexusProject ?? "", endpointFingerprint })) };
}

export function nexusEnrollmentSessionBinding(): string | undefined {
  const session = getSession();
  if (!session) return;
  return fingerprintValue([session.deviceId, session.assetLinkGeneration ?? session.savedAt]);
}

const deviceGrant = z.object({
  configurationFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  sessionBinding: z.string().regex(/^[a-f0-9]{64}$/),
  clientId: z.string().regex(/^[A-Za-z0-9._~-]{1,256}$/),
  grantId: z.string().uuid(),
}).strict();

function stagedTaskConfig(accountId: string) {
  const active = process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE;
  const enrollment = process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE;
  if (!active || !enrollment || !path.isAbsolute(active) || !active.endsWith(".json") ||
    path.dirname(enrollment) !== path.dirname(active) || getSession()?.accountId !== accountId) return;
  try {
    if ((statSync(path.dirname(active)).mode & 0o022) || lstatSync(active, { throwIfNoEntry: false })) return;
  } catch { return; }
  const base = active.slice(0, -".json".length);
  const config = readTaskConfig(accountId, `${base}.awaiting-device.json`);
  const sessionBinding = nexusEnrollmentSessionBinding();
  if (!config || !sessionBinding || config.credential.kind !== "oauth" ||
    config.credential.value !== path.join(path.dirname(active), "oauth-session.json") ||
    !config.targets.length || config.targets.some(({ nexusProject }) => nexusProject)) return;
  return { config, sessionBinding, consentFile: `${base}.device-grant.json` };
}

export function prepareStagedTaskGrant(approval: { accountId: string; sessionBinding: string; clientId: string; resource: URL },
  oauthFile: string): (() => boolean) | undefined {
  const staged = stagedTaskConfig(approval.accountId);
  if (!staged || staged.sessionBinding !== approval.sessionBinding ||
    staged.config.url.href !== approval.resource.href || staged.config.credential.value !== oauthFile ||
    matchingTargets(staged.config).length !== staged.config.targets.length) return;
  return () => {
    const current = stagedTaskConfig(approval.accountId);
    if (!current || current.sessionBinding !== staged.sessionBinding || current.consentFile !== staged.consentFile ||
      current.config.configurationFingerprint !== staged.config.configurationFingerprint) return false;
    const receipt = { configurationFingerprint: current.config.configurationFingerprint,
      sessionBinding: current.sessionBinding, clientId: approval.clientId, grantId: randomUUID() };
    const temporary = `${current.consentFile}.${receipt.grantId}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600, flush: true });
      renameSync(temporary, current.consentFile);
      return true;
    } catch {
      return false;
    } finally {
      rmSync(temporary, { force: true });
    }
  };
}

function loadConfig(accountId: string): TaskSyncConfig | undefined {
  const file = process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE;
  if (!file || accountId === "default") return;
  const active = readTaskConfig(accountId, file);
  if (active) return active;
  const staged = stagedTaskConfig(accountId);
  if (!staged) return;
  const receipt = deviceGrant.safeParse(readPrivateJson(staged.consentFile, 4096));
  if (!receipt.success || receipt.data.configurationFingerprint !== staged.config.configurationFingerprint ||
    receipt.data.sessionBinding !== staged.sessionBinding) return;
  const { clientId, grantId } = receipt.data;
  return { ...staged.config, deviceClientId: clientId, targets: staged.config.targets.map((target) => ({
    ...target, endpointFingerprint: fingerprintValue([target.endpointFingerprint, clientId, grantId]),
  })) };
}

const taskPhase = z.enum(["plan", "planning", "execute", "review", "final_review", "closeout", "complete", "completed", "done"]);
const stepState = z.enum(["pending", "in_progress", "completed", "blocked", "skipped", "cancelled"]);
const officialStep = z.object({
  id: officialId, phase: taskPhase.optional(), status: stepState,
  updated_at: timestamp.optional(), approval_required: z.boolean().optional(),
});
const reviewStatus = z.enum(["not_started", "pass", "failed"]);
const officialTask = z.object({
  action: z.literal("get"),
  node_id: officialId.optional(),
  task: z.object({
    id: taskId, node_id: officialId.optional(), project: projectName.nullish(),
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

export function nexusExecutionReadyForReview(status: string, phase: string | undefined, completedSteps: number, totalSteps: number): boolean {
  // AgentDock can retain active/execute after the last execution checkpoint.
  return status === "active" && phase === "execute" && totalSteps > 0 && completedSteps === totalSteps;
}

function projectEvidence(value: unknown, target: LiveNexusTaskStorageScope): LiveNexusTaskEvidence | undefined {
  const parsed = officialTask.safeParse(value);
  if (!parsed.success) return;
  const { task, node_id: nodeId } = parsed.data;
  if (task.id !== target.taskId || (target.nexusProject && task.project != null && task.project !== target.nexusProject) ||
    (nodeId !== undefined && nodeId !== target.nodeId) || (task.node_id !== undefined && task.node_id !== target.nodeId)) return;
  const steps = new Map(task.steps.map((step) => [step.id, step]));
  if (steps.size !== task.steps.length) return;
  const declaredId = task.current_step_id ?? task.current_step?.id;
  const declared = declaredId ? steps.get(declaredId) : undefined;
  if ((declaredId && !declared) || (task.current_step && (task.current_step.id !== declaredId ||
    (task.current_step.status !== undefined && task.current_step.status !== declared?.status)))) return;

  const totalSteps = task.steps.length;
  const completedSteps = task.steps.filter((step) => step.status === "completed").length;
  const allStepsCompleted = totalSteps > 0 && completedSteps === totalSteps;
  const review = task.final_review?.status ?? "unknown";
  const accepted = review === "pass" && (task.review_status === undefined || task.review_status === "pass") &&
    !task.final_review?.missing_checks?.length && allStepsCompleted;
  const unverifiedCloseout = task.status === "completed" && !accepted;
  const awaitingReview = unverifiedCloseout || nexusExecutionReadyForReview(task.status, task.phase, completedSteps, totalSteps);
  let step: z.infer<typeof officialStep> | undefined;
  if (task.status === "active" && task.phase === "execute") {
    const unfinished = task.steps.filter((candidate) => candidate.status !== "completed" && candidate.status !== "skipped");
    const first = unfinished[0];
    const running = unfinished.filter((candidate) => candidate.status === "in_progress");
    if (first && first.phase === task.phase && (!declared || first.id === declared.id) &&
      (running.length === 0 || (running.length === 1 && running[0] === first))) step = first;
  }
  return {
    title: task.title, status: unverifiedCloseout ? "unknown" : task.status, phase: awaitingReview ? "review" : task.phase,
    stepId: step?.id ?? null, stepStatus: step?.status ?? null, checkpointVersion: step?.updated_at ?? task.updated_at,
    checkpointAt: step?.updated_at ?? task.updated_at,
    requiresApproval: task.approval_required === true || task.current_step?.approval_required === true ||
      declared?.approval_required === true || step?.approval_required === true,
    officialProjectVerified: Boolean(target.nexusProject && task.project === target.nexusProject),
    completedSteps, totalSteps, progress: totalSteps ? Math.floor(completedSteps * 100 / totalSteps) : null, review,
    observedAt: new Date().toISOString(), updatedAt: task.updated_at,
  };
}

export function sourceVersion(timestamp: string): string {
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

function connectionReady(config: TaskSyncConfig): boolean {
  return config.credential.kind === "static" ||
    nexusOAuthReadiness(config.credential.value, config.url, config.accountId, config.deviceClientId) === "ready";
}

const readAuthorizations = new Map<string, NexusTaskAuthorization>();

function taskReadKey(config: TaskSyncConfig, target: LiveNexusTaskStorageScope): string {
  return `${config.accountId}/${config.configurationFingerprint}/${target.endpointFingerprint}/${target.projectId}/${target.nodeId}/${target.taskId}`;
}

export function pendingBoardTaskAuthorization(accountId: string) {
  const config = loadConfig(accountId);
  if (!config) return (stagedTaskConfig(accountId)?.config.targets ?? []).map(({ projectId, nodeId, taskId }) =>
    ({ projectId, nodeId, taskId, reason: "device_access" as const }));
  const expired = config.credential.kind === "oauth" &&
    nexusOAuthReadiness(config.credential.value, config.url, config.accountId, config.deviceClientId) === "authorization_required";
  return config.targets.flatMap((target) => {
    const reason = expired ? "connection" : readAuthorizations.get(taskReadKey(config, target));
    const { projectId, nodeId, taskId } = target;
    return reason ? [{ projectId, nodeId, taskId, reason }] : [];
  });
}

export function nexusBoardAuthorization(accountId: string) {
  if (accountId === "default") return "account_unverified";
  const config = loadConfig(accountId);
  if (!config) return stagedTaskConfig(accountId) ? "device_authorization_required" : "not_configured";
  const state = config.credential.kind === "static" ? "configured" :
    nexusOAuthReadiness(config.credential.value, config.url, config.accountId, config.deviceClientId);
  if (state === "ready" || state === "configured") {
    const targets = matchingTargets(config);
    if (targets.some((target) => readAuthorizations.has(taskReadKey(config, target)))) return "task_access_denied";
    if (config.deviceClientId && (targets.length !== config.targets.length || targets.some((target) => {
      const task = getStoredLiveNexusTask(accountId, target);
      return !task || !isFresh(task);
    }))) return "verifying_device_access";
  }
  return state;
}

function readObservations(config: TaskSyncConfig, targets: LiveNexusTaskStorageScope[]): LiveNexusTask[] {
  const ready = connectionReady(config);
  return targets.flatMap((target) => {
    const task = getStoredLiveNexusTask(config.accountId, target);
    return task ? [{ ...task, available: ready && isFresh(task) }] : [];
  });
}

export function listLiveNexusTasks(accountId: string): LiveNexusTask[] {
  const config = loadConfig(accountId);
  return config ? readObservations(config, matchingTargets(config)).filter((task) => task.officialProjectVerified && task.available) : [];
}

export function readLiveBoardTasks(accountId: string, projects: ReturnType<typeof getWorkbenchBoard>["projects"], coreMode = false) {
  const config = loadConfig(accountId);
  const threads = new Map(projects.map((project) => [project.id, new Set(project.threads.map((thread) => thread.id))]));
  if (!config) return [];
  const targets = config.targets.filter((target) => threads.has(target.projectId));
  const links = new Map(targets.map((target) => [`${target.projectId}/${target.taskId}`, target]));
  return readObservations(config, targets).map((task) => {
    const link = links.get(`${task.projectId}/${task.taskId}`);
    const threadId = link?.threadId;
    return { ...task, localTaskId: link?.localTaskId, threadId: threadId && threads.get(task.projectId)?.has(threadId) ? threadId : null,
      followBlockedBy: assessBoardFollowTask(task, Date.now(), true, coreMode).hold };
  });
}

const activeReads = new Map<string, Promise<void>>();
function targetIsCurrent(config: TaskSyncConfig, target: LiveNexusTaskStorageScope, accountKey: () => string): boolean {
  if (accountKey() !== config.accountId || !getWorkbenchProject(config.accountId, target.projectId)) return false;
  const current = loadConfig(config.accountId);
  return Boolean(current && current.configurationFingerprint === config.configurationFingerprint &&
    current.url.href === config.url.href &&
    current.credential.kind === config.credential.kind && current.credential.value === config.credential.value && current.targets.some((entry) =>
      entry.projectId === target.projectId && entry.nodeId === target.nodeId && entry.taskId === target.taskId &&
      entry.nexusProject === target.nexusProject && entry.endpointFingerprint === target.endpointFingerprint));
}

function refreshTarget(config: TaskSyncConfig, target: LiveNexusTaskStorageScope, accountKey: () => string, signal?: AbortSignal) {
  const key = taskReadKey(config, target);
  const active = activeReads.get(key);
  if (active) return active;
  const pending = (async () => {
    if (signal?.aborted || !targetIsCurrent(config, target, accountKey)) return;
    let evidence: LiveNexusTaskEvidence | undefined;
    let authorization: NexusTaskAuthorization | undefined;
    try {
      const connection = config.credential.kind === "oauth"
        ? await readNexusOAuthConnection(config.credential.value, config.url, config.accountId, config.deviceClientId)
        : { url: config.url, token: config.credential.value };
      if (!targetIsCurrent(config, target, accountKey)) return;
      evidence = projectEvidence(await readOfficialNexusTask(connection, target.nodeId, target.taskId, signal), target);
    }
    catch (error) {
      if (error instanceof NexusDockStatusError) authorization = error.authorization;
    }
    if (signal?.aborted || !targetIsCurrent(config, target, accountKey)) return;
    if (!evidence || !storeLiveNexusTask(config.accountId, target, evidence, sourceVersion(evidence.updatedAt))) {
      markLiveNexusTaskUnavailable(config.accountId, target);
      if (authorization) readAuthorizations.set(key, authorization);
    } else {
      readAuthorizations.delete(key);
    }
  })().finally(() => activeReads.delete(key));
  activeReads.set(key, pending);
  return pending;
}

async function refresh(config: TaskSyncConfig, targets: LiveNexusTaskStorageScope[], accountKey: () => string, signal?: AbortSignal) {
  if (readAuthorizations.size) {
    const keys = new Set(config.targets.map((target) => taskReadKey(config, target)));
    for (const key of readAuthorizations.keys()) if (!keys.has(key)) readAuthorizations.delete(key);
  }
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

const scheduleErrors: Record<BoardScheduleHold, string> = {
  scheduler_unconfigured: "自动巡检尚未配置",
  coordination_unverified: "共享 Task Thread 待核实",
  receipt_review: "请先核对上一次调度回执",
  core_selection_unverified: "NexusDock 的自动跟进授权或勾选状态暂未核实",
};

function taskFollowConflict(config: TaskSyncConfig, task: LiveNexusTask, coreMode: boolean) {
  const { hold: reason } = assessBoardFollowTask({ ...task, available: connectionReady(config) && isFresh(task) }, Date.now(), true, coreMode);
  if (reason) return { error: "该任务的实时状态或执行步骤需重新核实", reason };
}

function coreTask({ nexusProject, nodeId, taskId }: Pick<LiveNexusTaskStorageScope, "nexusProject" | "nodeId" | "taskId">): CoreFollowTask {
  return { project_id: nexusProject, node_id: nodeId, task_id: taskId };
}

function coreCoordinationHold(accountId: string, address?: string): BoardScheduleHold | undefined {
  const [, , projectId, , conversationId] = address ? new URL(address).pathname.split("/") : [];
  if (!projectId || !conversationId || !findVerifiedWorkbenchThread(accountId, projectId, conversationId)) return "coordination_unverified";
}

async function requestCoreSelection(config: TaskSyncConfig, targets: LiveNexusTaskStorageScope[], accountKey: () => string, enabled?: boolean) {
  const current = () => targets.every((target) => targetIsCurrent(config, target, accountKey));
  if (!current()) throw new NexusDockStatusError("账户或任务绑定已变更");
  const connection = config.credential.kind === "oauth"
    ? await readNexusOAuthConnection(config.credential.value, config.url, config.accountId, config.deviceClientId)
    : { url: config.url, token: config.credential.value };
  if (!current()) throw new NexusDockStatusError("账户或任务绑定已变更");
  const references = targets.map((target): CoreFollowQuery => {
    const reference = coreTask(target);
    const evidence = enabled === undefined ? getStoredLiveNexusTask(config.accountId, target) : undefined;
    if (evidence?.officialProjectVerified && !evidence.requiresApproval && evidence.status === "active" &&
      evidence.stepStatus === "in_progress" && isFresh(evidence)) {
      return { ...reference, task_updated_at: evidence.updatedAt };
    }
    return reference;
  });
  const selection = await readOrSetCoreFollow(connection, references, enabled);
  if (!current()) throw new NexusDockStatusError("账户或任务绑定已变更");
  const versions = new Map(references.map((reference) => [coreFollowTaskKey(reference), reference.task_updated_at]));
  return { ...selection, versions };
}

export async function readCoreBoardFollow(accountId: string, accountKey: () => string) {
  const states = new Map<string, boolean>();
  const executorChecks = new Map<string, { version: string; checkedAt: string }>();
  const config = loadConfig(accountId);
  const targets = config ? matchingTargets(config).filter((target) => /^[a-z][a-z0-9_-]{0,63}$/.test(target.nexusProject)) : [];
  if (!config || !targets.length) return { states, executorChecks, status: { configured: false, holdReason: "core_selection_unverified" as const } };
  try {
    const selection = await requestCoreSelection(config, targets, accountKey);
    for (const task of selection.tasks) {
      const key = coreFollowTaskKey(task);
      states.set(key, task.enabled);
      const version = selection.versions.get(key);
      if (task.executor_check_at && version) executorChecks.set(key, { version, checkedAt: task.executor_check_at });
    }
    const holdReason = coreCoordinationHold(accountId, selection.coordination_url);
    return { states, executorChecks, status: { configured: true, ...(holdReason && { holdReason }) } };
  } catch {
    return { states, executorChecks, status: { configured: false, holdReason: "core_selection_unverified" as const } };
  }
}

export function projectCoreFollowSelection(task: LiveNexusTask, core: Awaited<ReturnType<typeof readCoreBoardFollow>>) {
  const key = coreFollowTaskKey(coreTask(task));
  const check = core.executorChecks.get(key);
  const enabled = core.states.get(key) ?? false;
  const executorCheckAt = enabled && task.available && task.officialProjectVerified && !task.requiresApproval && task.status === "active" &&
    task.stepStatus === "in_progress" && check?.version === task.updatedAt ? check.checkedAt : undefined;
  return { enabled, ...(executorCheckAt && { executorCheckAt }) };
}

async function setCoreTaskFollow(config: TaskSyncConfig, targets: LiveNexusTaskStorageScope[], accountKey: () => string, enabled: boolean) {
  if (enabled) {
    const selection = await requestCoreSelection(config, targets, accountKey);
    const hold = coreCoordinationHold(config.accountId, selection.coordination_url);
    if (hold) throw new NexusDockStatusError(scheduleErrors[hold]);
  }
  return requestCoreSelection(config, targets, accountKey, enabled);
}

export function registerLiveNexusBoard(
  app: FastifyInstance, accountKey: () => string, scheduleHold: (accountId: string) => BoardScheduleHold | undefined, coreMode = false,
): void {
  const throttles = new Map<string, number>();
  function scheduleConflict(accountId: string) {
    const reason = scheduleHold(accountId);
    if (reason) return { error: scheduleErrors[reason], reason };
  }
  async function followSnapshot(accountId: string, config: TaskSyncConfig | undefined, targets: LiveNexusTaskStorageScope[]) {
    const view = snapshot(config, targets);
    if (!coreMode) return view;
    const core = await readCoreBoardFollow(accountId, accountKey);
    return { ...view, tasks: view.tasks.map((task) => ({ ...task, ...projectCoreFollowSelection(task, core) })) };
  }
  app.patch("/api/workbench/board/official/follow", { bodyLimit: 4096 }, async (request, reply) => {
    const selection = taskFollowSelection.parse(request.body);
    const accountId = accountKey();
    const config = loadConfig(accountId);
    reply.header("Cache-Control", "no-store");
    if (!config) return reply.code(409).send({ error: "NexusDock 实时连接待授权" });
    if (selection.enabled && !coreMode) {
      const conflict = scheduleConflict(accountId);
      if (conflict) return reply.code(409).send(conflict);
    }
    const configured = matchingTargets(config);
    const targets: LiveNexusTaskStorageScope[] = [];
    for (const { projectId, taskId } of selection.tasks) {
      const target = configured.find((entry) => entry.projectId === projectId && entry.taskId === taskId);
      const task = target && getStoredLiveNexusTask(accountId, target);
      if (!target || !task) return reply.code(404).send({ error: "找不到所选官方任务" });
      if (selection.enabled) {
        const conflict = taskFollowConflict(config, task, coreMode);
        if (conflict) return reply.code(409).send(conflict);
      }
      targets.push(target);
    }
    if (coreMode) {
      try {
        await setCoreTaskFollow(config, targets, accountKey, selection.enabled);
      } catch (error) {
        return reply.code(409).send({ error: error instanceof NexusDockStatusError ? error.message : scheduleErrors.core_selection_unverified });
      }
    } else if (!setLiveNexusTaskFollows(accountId, targets, selection.enabled)) {
      return reply.code(409).send({ error: "所选任务状态已变化，请刷新后重试" });
    }
    return reply.code(204).send();
  });
  app.get(route, async (request, reply) => {
    const { id } = projectParam.parse(request.params);
    reply.header("Cache-Control", "no-store");
    const account = accountKey();
    const scoped = projectLive(account, id);
    if (!scoped) return reply.code(404).send({ error: "Project not found" });
    const view = await followSnapshot(account, scoped.config, scoped.targets);
    if (accountKey() !== account) return reply.code(409).send({ error: "账户已切换" });
    return view;
  });

  app.patch(`${route}/:taskId`, { bodyLimit: 1024 }, async (request, reply) => {
    const { id, taskId } = taskParam.parse(request.params);
    const { enabled } = followBody.parse(request.body);
    const accountId = accountKey();
    reply.header("Cache-Control", "no-store");
    const scoped = projectLive(accountId, id);
    const target = scoped?.targets.find((entry) => entry.taskId === taskId);
    const previous = target && getStoredLiveNexusTask(accountId, target);
    if (!target || !previous || !scoped?.config) return reply.code(404).send({ error: "Official task not found" });
    if (enabled) {
      const conflict = (coreMode ? undefined : scheduleConflict(accountId)) ?? taskFollowConflict(scoped.config, previous, coreMode);
      if (conflict) return reply.code(409).send(conflict);
    }
    if (coreMode) {
      try {
        await setCoreTaskFollow(scoped.config, [target], accountKey, enabled);
        return { ...previous, enabled, available: connectionReady(scoped.config) && isFresh(previous) };
      } catch (error) {
        return reply.code(409).send({ error: error instanceof NexusDockStatusError ? error.message : scheduleErrors.core_selection_unverified });
      }
    }
    const saved = setLiveNexusTaskFollow(accountId, target, enabled);
    if (!saved) return reply.code(409).send({ error: "Official task evidence changed" });
    return { ...saved, available: connectionReady(scoped.config) && isFresh(saved) };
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
    if (!current) return reply.code(404).send({ error: "Project not found" });
    const view = await followSnapshot(accountId, current.config, current.targets);
    if (accountKey() !== accountId) return reply.code(409).send({ error: "账户已切换" });
    return view;
  });
}
