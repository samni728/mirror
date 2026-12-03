import type { FastifyInstance } from "fastify";
import { ChatGptBackendClient } from "@mirror/protocol";
import { z } from "zod";
import { getValidCredentials } from "./auth.js";
import {
  assertSessionRevision,
  deleteWorkbenchBoardRelation,
  findVerifiedWorkbenchThread,
  getSessionRevision,
  getWorkbenchBoard,
  getWorkbenchProject,
  registerWorkbenchConversationTask,
  saveWorkbenchBoardRelation,
  saveWorkbenchBoardTask,
  updateWorkbenchRepository,
} from "./store.js";
import { nativeConversationId, nativeProjectId, projectConflict, requireNativeProject } from "./workbench-project.js";

const prefix = "/api/workbench/board";
const idParam = z.object({ id: z.string().uuid() });
const relationParam = idParam.extend({ targetId: z.string().uuid() });

const taskFields = {
  title: z.string().trim().min(1).max(120),
  state: z.enum(["planned", "in_progress", "blocked", "review", "completed"]),
  dueDate: z.string().date().nullable(),
  threadId: z.string().uuid().nullable(),
  progress: z.number().int().min(0).max(100),
};
const taskCreate = z.object({
  ...taskFields,
  state: taskFields.state.default("planned"),
  dueDate: taskFields.dueDate.default(null),
  threadId: taskFields.threadId.default(null),
  progress: taskFields.progress.default(0),
}).strict();
const taskPatch = z.object(taskFields).partial().strict()
  .refine((fields) => Object.keys(fields).length > 0, "Provide a task field to update");
const conversationTaskFields = { title: taskFields.title, dueDate: taskFields.dueDate.default(null) };
const conversationTaskCreate = z.union([
  z.object({ ...conversationTaskFields, source: z.object({ threadId: z.string().uuid() }).strict() }).strict(),
  z.object({
    ...conversationTaskFields,
    source: z.object({ upstreamConversationId: z.string().regex(nativeConversationId) }).strict(),
    project: z.union([
      z.object({ id: z.string().uuid() }).strict(),
      z.object({ name: z.string().trim().min(1).max(120), upstreamProjectId: z.string().regex(nativeProjectId).nullable() }).strict(),
    ]),
  }).strict(),
]);

function validRepository(value: string): boolean {
  if (/^[A-Za-z0-9_-][A-Za-z0-9_.\/-]*$/.test(value)) return true;
  if (!/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname && !url.username && !url.password && !url.search && !url.hash);
  } catch {
    return false;
  }
}

const repositoryPatch = z.object({
  repository: z.string().trim().min(1).max(512).refine(validRepository, "Use a repository name or an HTTP(S) URL").nullable(),
  branch: z.string().trim().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/),
  localCommit: z.string().trim().regex(/^[a-f0-9]{4,64}$/i).nullable(),
}).partial().strict().refine((fields) => Object.keys(fields).length > 0, "Provide a repository field to update");

const relationBody = z.object({
  kind: z.enum(["depends_on", "affects", "related"]),
  summary: z.string().trim().max(500).default(""),
}).strict();

export function registerWorkbenchBoardRoutes(app: FastifyInstance, accountKey: () => string): void {
  app.get(prefix, () => {
    const account = accountKey();
    const board = getWorkbenchBoard(account);
    const base = process.env.MIRROR_WORKBENCH_ONLY === "1" ? "https://chatgpt.com" : "";
    const links = board.projects.flatMap(({ name, upstreamProjectId, threads }) => {
      if (name !== "Task" || !upstreamProjectId || !nativeProjectId.test(upstreamProjectId)) return [];
      return threads.flatMap(({ id, title, upstreamConversationId }) =>
        upstreamConversationId && nativeConversationId.test(upstreamConversationId) &&
          findVerifiedWorkbenchThread(account, upstreamProjectId, upstreamConversationId)
          ? [{ threadId: id, title, nativePath: `${base}/g/${upstreamProjectId}/c/${upstreamConversationId}` }] : []);
    });
    return links.length === 1 ? { ...board, coordination: links[0] } : board;
  });

  app.get(`${prefix}/recent-conversations`, async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (accountKey() === "default") return { items: [] };
    const revision = getSessionRevision();
    const credentials = await getValidCredentials();
    assertSessionRevision(revision);
    const client = new ChatGptBackendClient(credentials);
    const { items } = await client.fetchConversations(
      { offset: 0, limit: 50, archived: false, requireActivityTime: true }, AbortSignal.timeout(15_000));
    assertSessionRevision(revision);
    const base = process.env.MIRROR_WORKBENCH_ONLY === "1" ? "https://chatgpt.com" : "";
    const seen = new Set<string>();
    return { items: items.flatMap(({ id, title, updateTime, gizmoId, isArchived }) => {
      if (isArchived || !nativeConversationId.test(id) || seen.has(id) || !Number.isFinite(Date.parse(updateTime))) return [];
      seen.add(id);
      const upstreamProjectId = gizmoId && nativeProjectId.test(gizmoId) ? gizmoId : null;
      const nativePath = `${base}${upstreamProjectId ? `/g/${upstreamProjectId}` : ""}/c/${id}`;
      return [{ id, title, updatedAt: updateTime, upstreamProjectId, nativePath }];
    }) };
  });

  app.post(`${prefix}/conversation-tasks`, { bodyLimit: 4096 }, async (req, reply) => {
    const account = accountKey();
    const input = conversationTaskCreate.parse(req.body);
    if (!("project" in input)) {
      const result = registerWorkbenchConversationTask(account, input.source, input.title, input.dueDate);
      return reply.code(result.created ? 201 : 200).send(result.task);
    }

    if (account === "default") throw projectConflict("Verify the ChatGPT account before registering its conversations.");
    const project = "id" in input.project ? getWorkbenchProject(account, input.project.id) : input.project;
    if (!project) return reply.code(404).send({ error: "Project not found" });
    const revision = getSessionRevision();
    const { upstreamConversationId } = input.source;
    const signal = AbortSignal.timeout(20_000);
    const credentials = await getValidCredentials();
    assertSessionRevision(revision);
    const client = new ChatGptBackendClient(credentials);
    if (!credentials.workspaceId) {
      await client.fetchMe(signal);
      if (!client.confirmAccountOwner(account)) throw projectConflict("The ChatGPT account changed.");
    }
    const snapshot = await client.fetchConversation(upstreamConversationId, signal);
    if ((snapshot.id ?? snapshot.conversation_id) !== upstreamConversationId ||
      (snapshot.conversation_id !== undefined && snapshot.conversation_id !== upstreamConversationId) ||
      snapshot.is_archived === true || snapshot.is_temporary === true || snapshot.is_private === true ||
      snapshot.is_do_not_remember === true) {
      throw projectConflict("ChatGPT did not confirm an active conversation with this ID.");
    }
    const upstreamGizmoId = snapshot.gizmo_id ?? null;
    if (upstreamGizmoId !== null && (typeof upstreamGizmoId !== "string" || !nativeConversationId.test(upstreamGizmoId))) {
      throw projectConflict("ChatGPT did not confirm the conversation's Project.");
    }
    const nativeProject = upstreamGizmoId && nativeProjectId.test(upstreamGizmoId) ? upstreamGizmoId : null;
    if (project.upstreamProjectId !== nativeProject) {
      throw projectConflict("The original conversation belongs to a different ChatGPT Project.");
    }
    if (nativeProject) {
      await requireNativeProject(client, nativeProject,
        "requireProjectOnlyMemory" in project && project.requireProjectOnlyMemory === true, signal);
    }
    signal.throwIfAborted();
    assertSessionRevision(revision);
    const result = registerWorkbenchConversationTask(account, { upstreamConversationId, snapshot, project, upstreamGizmoId },
      input.title, input.dueDate);
    return reply.code(result.created ? 201 : 200).send(result.task);
  });

  app.post(`${prefix}/projects/:id/tasks`, { bodyLimit: 4096 }, (req, reply) => {
    const { id } = idParam.parse(req.params);
    const task = saveWorkbenchBoardTask(accountKey(), { projectId: id, fields: taskCreate.parse(req.body) });
    if (!task) return reply.code(404).send({ error: "Project not found" });
    return reply.code(201).send(task);
  });

  app.patch(`${prefix}/tasks/:id`, { bodyLimit: 4096 }, (req, reply) => {
    const { id } = idParam.parse(req.params);
    const task = saveWorkbenchBoardTask(accountKey(), { taskId: id, fields: taskPatch.parse(req.body) });
    if (!task) return reply.code(404).send({ error: "Task not found" });
    return task;
  });

  app.patch(`${prefix}/projects/:id`, { bodyLimit: 4096 }, (req, reply) => {
    const { id } = idParam.parse(req.params);
    const settings = updateWorkbenchRepository(accountKey(), id, repositoryPatch.parse(req.body));
    if (!settings) return reply.code(404).send({ error: "Project not found" });
    return settings;
  });

  app.put(`${prefix}/projects/:id/relations/:targetId`, { bodyLimit: 4096 }, (req, reply) => {
    const { id, targetId } = relationParam.parse(req.params);
    if (id === targetId) return reply.code(400).send({ error: "Select a different target project" });
    const { kind, summary } = relationBody.parse(req.body);
    const relation = saveWorkbenchBoardRelation(accountKey(), id, targetId, kind, summary);
    if (!relation) return reply.code(404).send({ error: "Project not found" });
    return relation;
  });

  app.delete(`${prefix}/projects/:id/relations/:targetId`, (req, reply) => {
    const { id, targetId } = relationParam.parse(req.params);
    if (!deleteWorkbenchBoardRelation(accountKey(), id, targetId)) {
      return reply.code(404).send({ error: "Project not found" });
    }
    return reply.code(204).send();
  });
}
