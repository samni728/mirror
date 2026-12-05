import { open } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assignWorkbenchNexusTask, getWorkbenchBoard, listWorkbenchNexusTaskLinks } from "./store.js";
import { nexusBoardAuthorization, nexusExecutionReadyForReview, pendingBoardTaskAuthorization, projectCoreFollowSelection, readCoreBoardFollow,
  readLiveBoardTasks, sourceVersion } from "./workbench-nexus-task-sync.js";

import { nexusWatchdogState } from "./workbench-nexus.js";
import { verifyConversationTaskSource } from "./workbench-board.js";
import { nativeConversationId } from "./workbench-project.js";

const taskId = z.string().regex(/^tsk_[a-f0-9]{16}$/);
const nodeId = z.string().regex(/^node_[A-Za-z0-9_-]{1,80}$/);
export const inventoryTaskSummary = z.object({
  id: taskId,
  title: z.string().min(1).max(200),
  status: z.enum(["active", "completed", "blocked", "cancelled", "unknown"]),
  completedSteps: z.number().int().nonnegative(),
  totalSteps: z.number().int().nonnegative(),
  review: z.enum(["pass", "failed", "not_started", "unknown"]),
  observedAt: z.string().datetime(),
  updatedAt: z.string().datetime().optional(),
  requiresApproval: z.boolean().optional(),
  phase: z.string().regex(/^[a-z_]{1,30}$/).optional(),
  stepTitle: z.string().min(1).max(200).optional(),
  watchdog: z.object({ state: nexusWatchdogState, reason: z.string().max(600), observedAt: z.string().datetime() }).optional(),
});
const validProgress = ({ completedSteps, totalSteps }: { completedSteps: number; totalSteps: number }) => completedSteps <= totalSteps;
function projectSnapshotPhase<T extends Omit<z.infer<typeof inventoryTaskSummary>, "id">>(task: T): T {
  return nexusExecutionReadyForReview(task.status, task.phase, task.completedSteps, task.totalSteps) ? { ...task, phase: "review" } : task;
}
const taskEvidence = inventoryTaskSummary.extend({
  nodeId: nodeId.optional(),
  localTaskId: z.string().uuid().optional(),
  threadId: z.string().uuid().optional(),
}).refine(validProgress).transform(projectSnapshotPhase);
export const inventoryNode = z.object({
  nodeId,
  name: z.string().min(1).max(120),
});
const source = inventoryNode.extend({
  state: z.enum(["read", "offline", "unavailable"]),
  authorization: z.enum(["device_access", "connection"]).optional(),
  observedAt: z.string().datetime(),
  limitReached: z.boolean(),
  tasks: z.array(inventoryTaskSummary.refine(validProgress).transform(projectSnapshotPhase)).max(300),
});
const projectedProject = z.object({ accountId: z.string().min(1), projectId: z.string().uuid(), tasks: z.array(taskEvidence).max(30) });
const inventory = z.object({ accountId: z.string().min(1), projectId: z.null(), sources: z.array(source).max(40) });
export const boardEvidenceSchema = z.array(z.union([projectedProject, inventory])).max(101);
export type BoardInventorySource = z.infer<typeof source>;
export const boardEvidenceLimit = 4 * 1024 * 1024;
const inventoryTask = inventoryTaskSummary.omit({ id: true }).extend({
  taskId, nodeId, nodeName: z.string().min(1).max(120),
}).refine(validProgress).transform(projectSnapshotPhase);
let cachedEvidence: { fingerprint: string; data: z.infer<typeof boardEvidenceSchema> } | undefined;

export async function loadBoardEvidence(): Promise<z.infer<typeof boardEvidenceSchema> | undefined> {
  const filename = process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE?.trim();
  if (!filename) return [];
  const handle = await open(filename, "r").catch(() => null);
  if (!handle) return;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > boardEvidenceLimit) return;
    const fingerprint = JSON.stringify([filename, stats.dev, stats.ino, stats.mtimeMs, stats.size]);
    if (cachedEvidence?.fingerprint === fingerprint) return cachedEvidence.data;
    const parsed = boardEvidenceSchema.safeParse(JSON.parse(await handle.readFile("utf8")));
    if (!parsed.success) return;
    cachedEvidence = { fingerprint, data: parsed.data };
    return parsed.data;
  } catch { return; }
  finally { await handle.close(); }
}

type Board = ReturnType<typeof getWorkbenchBoard>;
const evidenceKey = ({ nodeId, taskId }: { nodeId?: string; taskId: string }) => `${nodeId ?? ""}/${taskId}`;
const projectEvidenceKey = (task: { projectId: string; nodeId?: string; taskId: string }) =>
  `${task.projectId}/${evidenceKey(task)}`;

export async function readBoardTaskEvidence(accountId: string, projects: Board["projects"], planned: Board["tasks"], coreAccountKey?: () => string) {
  const allowed = new Map(projects.map(({ id, threads }) => [id, new Set(threads.map((thread) => thread.id))]));
  const [stored, core] = await Promise.all([loadBoardEvidence(), coreAccountKey ? readCoreBoardFollow(accountId, coreAccountKey) : undefined]);
  const history = stored ?? [];
  const sources = history.find((item) => item.accountId === accountId && item.projectId === null);
  const inventorySources = sources && sources.projectId === null ? sources.sources : [];
  const candidates = new Map(inventorySources.flatMap(({ name, nodeId, tasks }) =>
    tasks.map(({ id: taskId, ...task }) => [evidenceKey({ nodeId, taskId }), { ...task, taskId, nodeId, nodeName: name }] as const)));
  function newerInventory(task: { nodeId?: string; taskId: string; updatedAt?: string; observedAt: string }) {
    const observation = candidates.get(evidenceKey(task));
    if (observation?.updatedAt && (!task.updatedAt || sourceVersion(observation.updatedAt) >= sourceVersion(task.updatedAt)) &&
      Date.parse(observation.observedAt) >= Date.parse(task.observedAt)) return observation;
  }
  const tasks = readLiveBoardTasks(accountId, projects, Boolean(coreAccountKey))
    .map((task) => ({ ...task, ...(!task.available && newerInventory(task)), ...(core && projectCoreFollowSelection(task, core)) }));
  const historical = history.flatMap((item) => item.accountId === accountId && item.projectId && allowed.has(item.projectId)
    ? item.tasks.map(({ id: taskId, ...task }) => {
      return { ...task, ...newerInventory({ ...task, taskId }), projectId: item.projectId, taskId, available: false,
        enabled: false, officialProjectVerified: false, followBlockedBy: "evidence_unavailable" as const };
    }) : []);
  const linked = new Map(listWorkbenchNexusTaskLinks(accountId).map((link) => [evidenceKey(link), link]));
  const nodesByTask = new Map<string, Set<string>>();
  for (const { nodeId, taskId } of [...candidates.values(), ...tasks, ...historical, ...linked.values()]) {
    if (!nodeId) continue;
    const nodes = nodesByTask.get(taskId) ?? new Set<string>();
    nodes.add(nodeId);
    nodesByTask.set(taskId, nodes);
  }
  const retained = new Map<string, (typeof historical)[number]>();
  for (const task of historical) {
    const nodes = nodesByTask.get(task.taskId);
    const nodeId = task.nodeId ?? (nodes?.size === 1 ? nodes.values().next().value : undefined);
    const key = projectEvidenceKey({ ...task, nodeId });
    // Older snapshots without a node may supply a link only when its device is unambiguous.
    if (task.nodeId || !retained.has(key)) retained.set(key, task);
  }
  const live = new Set(tasks.map(projectEvidenceKey));
  const projected = [
    ...tasks.map((task) => {
      const prior = retained.get(projectEvidenceKey(task));
      return { ...task, localTaskId: task.localTaskId ?? prior?.localTaskId, threadId: task.threadId ?? prior?.threadId };
    }),
    ...[...retained].flatMap(([key, task]) => live.has(key) ? [] : [task]),
  ];
  const configured = new Set(projected.map(evidenceKey));
  const alreadyProjected = (task: { nodeId: string; taskId: string }) => configured.has(evidenceKey(task)) ||
    (nodesByTask.get(task.taskId)?.size === 1 && configured.has(evidenceKey({ taskId: task.taskId })));
  const projectedInventory = [...linked.values()].flatMap(({ observedSummary, ...link }) => {
    if (!allowed.has(link.projectId) || alreadyProjected(link)) return [];
    let task = candidates.get(evidenceKey(link));
    if (!task) {
      const saved = inventoryTask.safeParse(JSON.parse(observedSummary));
      if (!saved.success || evidenceKey(saved.data) !== evidenceKey(link)) return [];
      task = saved.data;
    }
    return [{ ...task, ...link, threadId: undefined, available: false, enabled: false, officialProjectVerified: false,
      followBlockedBy: "evidence_unavailable" as const }];
  });
  const all = [...projected, ...projectedInventory];
  const local = new Map(planned.map((task) => [task.id, task]));
  const authorization = new Map(pendingBoardTaskAuthorization(accountId).map((task) => [projectEvidenceKey(task), task.reason]));
  const assigned = new Map<string, number>();
  for (const { localTaskId, projectId } of all) {
    if (localTaskId && local.get(localTaskId)?.projectId === projectId) {
      assigned.set(localTaskId, (assigned.get(localTaskId) ?? 0) + 1);
    }
  }
  const boardTasks = all.map((task) => {
    const plan = task.localTaskId && assigned.get(task.localTaskId) === 1 ? local.get(task.localTaskId) : undefined;
    const linked = plan?.projectId === task.projectId ? plan : undefined;
    const threads = allowed.get(task.projectId);
    const threadId = [task.threadId, linked?.threadId].find((id) => id && threads?.has(id)) ?? null;
    const connectionAuthorization = authorization.get(projectEvidenceKey(task));
    const observation = candidates.get(evidenceKey(task));
    const watchdog = task.updatedAt && observation?.updatedAt &&
      sourceVersion(task.updatedAt) === sourceVersion(observation.updatedAt) && task.status === observation.status
      ? observation.watchdog : undefined;
    return { ...task, ...(watchdog && { watchdog }), threadId, localTaskId: linked?.id ?? null, dueDate: linked?.dueDate ?? null,
      ...(connectionAuthorization ? { connectionAuthorization } : {}) };
  });
  const unassigned = [...candidates.values()].filter((task) => !alreadyProjected(task) && !linked.has(evidenceKey(task)));
  return { boardTasks, candidates, alreadyProjected, unassigned, coreFollow: core?.status,
    inventorySources: inventorySources.map(({ tasks: _tasks, ...entry }) => entry) };
}

export async function readOfficialBoardTasks(accountId: string, projects: Board["projects"], planned: Board["tasks"]) {
  return (await readBoardTaskEvidence(accountId, projects, planned)).boardTasks;
}

export function registerBoardNexusEvidence(app: FastifyInstance, accountKey: () => string, coreMode = false): void {
  app.get("/api/workbench/board/official", async (_request, reply) => {
    const accountId = accountKey();
    const board = getWorkbenchBoard(accountId);
    const { boardTasks: tasks, unassigned, inventorySources, coreFollow } =
      await readBoardTaskEvidence(accountId, board.projects, board.tasks, coreMode ? accountKey : undefined);
    if (accountKey() !== accountId) return reply.code(409).send({ error: "账户已切换" });
    return reply.header("Cache-Control", "no-store").send({ tasks, unassigned, inventorySources,
      authorization: nexusBoardAuthorization(accountId), ...(coreFollow && { coreFollow }) });
  });
  app.post("/api/workbench/board/official/assign", { bodyLimit: 1024 }, async (request, reply) => {
    const officialTask = z.object({ nodeId, taskId });
    const input = z.union([
      officialTask.extend({ projectId: z.string().uuid(), localTaskId: z.string().uuid().optional() }).strict(),
      officialTask.extend({ threadId: z.string().uuid() }).strict(),
      officialTask.extend({ upstreamConversationId: z.string().regex(nativeConversationId) }).strict(),
    ]).parse(request.body);
    const accountId = accountKey();
    const board = getWorkbenchBoard(accountId);
    const evidence = await readBoardTaskEvidence(accountId, board.projects, board.tasks);
    if (accountKey() !== accountId) return reply.code(409).send({ error: "账户已切换" });
    const candidate = evidence.candidates.get(evidenceKey(input));
    if (!candidate || candidate.status === "cancelled") {
      return reply.code(404).send({ error: "未找到这条正式任务" });
    }
    const localTaskId = "localTaskId" in input ? input.localTaskId : undefined;
    if (evidence.alreadyProjected(candidate) || (localTaskId && evidence.boardTasks.some(
      (task) => task.localTaskId === localTaskId && evidenceKey(task) !== evidenceKey(input)))) {
      return reply.code(409).send({ error: "这条正式任务或本地任务已有项目关联" });
    }
    const completed = candidate.status === "completed" && candidate.review === "pass" &&
      candidate.totalSteps > 0 && candidate.completedSteps === candidate.totalSteps;
    const state = completed ? "completed" : candidate.status === "blocked" ? "blocked" :
      candidate.status === "active" && candidate.phase !== "review" ? "in_progress" : "review";
    const destination = "projectId" in input ? input.projectId : "threadId" in input ? { threadId: input.threadId } :
      await verifyConversationTaskSource(accountId, undefined, input.upstreamConversationId);
    if (accountKey() !== accountId) return reply.code(409).send({ error: "账户已切换" });
    return assignWorkbenchNexusTask(accountId, destination, input, {
      fields: { title: candidate.title, state,
        progress: candidate.totalSteps ? Math.floor(candidate.completedSteps * 100 / candidate.totalSteps) : 0 },
      observedSummary: JSON.stringify(candidate),
    }, localTaskId);
  });
  app.get("/api/workbench/board/projects/:id/official", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const accountId = accountKey();
    if (!getWorkbenchBoard(accountId).projects.some((project) => project.id === id)) {
      return reply.code(404).send({ error: "Project not found" });
    }
    const observed = (await loadBoardEvidence())?.find((item) => item.accountId === accountId && item.projectId === id);
    reply.header("Cache-Control", "no-store");
    return { source: "nexusdock_snapshot", tasks: observed && observed.projectId !== null ? observed.tasks : [] };
  });
}
