import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertWorkbenchProjectIdle, inspectWorkbenchNativeProject, restoreWorkbenchThreads, syncWebConversation, type RunChatOptions } from "./chat-service.js";
import {
  createWorkbenchProject,
  createWorkbenchThread,
  getWorkbenchProject,
  getWorkbenchThread,
  listMessages,
  listWorkbenchProjects,
  updateWorkbenchProject,
  type WorkbenchProject,
} from "./store.js";
import { resolveWorkbenchFolder, workbenchFoldersEnabled, workbenchPrompt } from "./workbench-context.js";
import { readNexusDockStatus, workbenchNexusEnabled } from "./workbench-nexus.js";
import { readWorkbenchNexusReceipts, workbenchNexusPrompt } from "./workbench-native.js";
import { registerWorkbenchBoardRoutes } from "./workbench-board.js";
import type { BoardFollowBinding } from "./project-board-follow-scheduler.js";
import { nativeConversationId, nativeProjectId, projectConflict } from "./workbench-project.js";

const settings = z.object({
  name: z.string().trim().min(1).max(120),
  folder: z.string().trim().max(512).default(""),
  model: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).default("auto"),
  defaultThreadMode: z.enum(["chat", "work"]).default("chat"),
  instructions: z.string().trim().max(16_384).default(""),
  memory: z.string().trim().max(16_384).default(""),
  upstreamProjectId: z.string().trim().regex(nativeProjectId).nullable().default(null),
  requireProjectOnlyMemory: z.boolean().default(false),
}).strict();
const settingsPatch = z.object({
  name: settings.shape.name.optional(),
  folder: settings.shape.folder.removeDefault().optional(),
  model: settings.shape.model.removeDefault().optional(),
  defaultThreadMode: settings.shape.defaultThreadMode.removeDefault().optional(),
  instructions: settings.shape.instructions.removeDefault().optional(),
  memory: settings.shape.memory.removeDefault().optional(),
  upstreamProjectId: settings.shape.upstreamProjectId.removeDefault().optional(),
  requireProjectOnlyMemory: settings.shape.requireProjectOnlyMemory.removeDefault().optional(),
}).strict();
const idParam = z.object({ id: z.string().uuid() });
const threadBody = z.object({
  title: z.string().trim().min(1).max(120),
  mode: settings.shape.defaultThreadMode.removeDefault().optional(),
  taskId: z.string().uuid().optional(),
}).strict();
const restoreBody = z.object({
  conversationIds: z.array(z.string().trim().uuid()).min(1).max(8)
    .refine((ids) => new Set(ids).size === ids.length, "Provide each Conversation ID once"),
}).strict();
const chatBody = z.object({
  prompt: z.string().trim().min(1).max(32_000),
  includeContext: z.boolean().default(false),
  useNexusDock: z.boolean().default(false),
}).strict();

function threadDetail(binding: NonNullable<ReturnType<typeof getWorkbenchThread>>, project: WorkbenchProject) {
  const { conversationId, upstreamConversationId, model, thread, verifiedProjectId } = binding;
  const projectId = project.upstreamProjectId;
  const inProject = Boolean(projectId && projectId === verifiedProjectId);
  const base = process.env.MIRROR_WORKBENCH_ONLY === "1" ? "https://chatgpt.com" : "";
  const nativePath = upstreamConversationId && nativeConversationId.test(upstreamConversationId)
    ? `${inProject ? `/g/${projectId}` : ""}/c/${upstreamConversationId}` : undefined;
  return {
    thread, upstreamConversationId, model, mode: thread.mode,
    upstreamProjectId: projectId,
    upstreamProjectMembership: projectId ? inProject ? "verified" : "unverified" : "unbound",
    nativeProjectUrl: projectId ? `${base}/g/${projectId}/project` : undefined,
    nativeChatUrl: nativePath ? base + nativePath : base + "/",
    messages: listMessages(conversationId).map(({ id, role, content, status, events }) => {
      const nativeReceipts = readWorkbenchNexusReceipts(events);
      return { id, role, content, status, ...(nativeReceipts.length ? { nativeReceipts } : {}) };
    }),
  };
}

export function registerWorkbenchRoutes(
  app: FastifyInstance,
  accountKey: () => string,
  streamChat: (req: FastifyRequest, reply: FastifyReply, options: RunChatOptions) => Promise<void>,
  boardFollowBinding?: BoardFollowBinding,
): void {
  const prefix = "/api/workbench";
  const dedicated = process.env.MIRROR_WORKBENCH_ONLY === "1";
  registerWorkbenchBoardRoutes(app, accountKey, boardFollowBinding);
  app.get(`${prefix}/projects`, () => ({
    projects: listWorkbenchProjects(accountKey()),
    folderEnabled: workbenchFoldersEnabled(),
    nexusEnabled: workbenchNexusEnabled(),
    nativeNexusDockEnabled: dedicated,
    legacyThreadRestoreEnabled: dedicated && accountKey() !== "default",
  }));

  app.post(`${prefix}/nexus/status`, async (_req, reply) => {
    if (!workbenchNexusEnabled()) {
      return reply.code(503).send({ error: "NexusDock status has not been configured" });
    }
    try {
      return await readNexusDockStatus();
    } catch (error) {
      return reply.code(502).send({ error: (error as Error).message });
    }
  });

  app.post(`${prefix}/projects`, async (req, reply) => {
    const account = accountKey();
    const project = settings.parse(req.body);
    if (project.folder) resolveWorkbenchFolder(project.folder);
    if (project.requireProjectOnlyMemory && !project.upstreamProjectId) throw projectConflict("Select a ChatGPT Project before requiring project-only memory");
    const upstreamMemoryMode = project.upstreamProjectId ? await inspectWorkbenchNativeProject(project.upstreamProjectId, account) : undefined;
    return reply.code(201).send({ ...createWorkbenchProject(account, project), upstreamMemoryMode });
  });

  app.patch(`${prefix}/projects/:id`, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = accountKey();
    const existing = getWorkbenchProject(account, id);
    if (!existing) return reply.code(404).send({ error: "Project not found" });
    const patch = settingsPatch.parse(req.body);
    const project = { ...existing, ...patch };
    if (patch.folder) resolveWorkbenchFolder(patch.folder);
    if (existing.upstreamProjectId && existing.upstreamProjectId !== project.upstreamProjectId) {
      throw projectConflict("This Workbench project is already linked to a ChatGPT Project");
    }
    if (project.requireProjectOnlyMemory && !project.upstreamProjectId) throw projectConflict("Select a ChatGPT Project before requiring project-only memory");
    const bindingChanged = existing.upstreamProjectId !== project.upstreamProjectId ||
      existing.requireProjectOnlyMemory !== project.requireProjectOnlyMemory;
    const upstreamMemoryMode = bindingChanged && project.upstreamProjectId
      ? await inspectWorkbenchNativeProject(project.upstreamProjectId, account) : undefined;
    if (bindingChanged) {
      assertWorkbenchProjectIdle(account, id);
      const current = getWorkbenchProject(account, id);
      if (!current || current.upstreamProjectId !== existing.upstreamProjectId ||
        current.requireProjectOnlyMemory !== existing.requireProjectOnlyMemory) {
        throw projectConflict("Project settings changed. Reload and try again.");
      }
      return { ...updateWorkbenchProject(account, { ...current, ...patch }), upstreamMemoryMode };
    }
    return updateWorkbenchProject(account, project);
  });

  app.get(`${prefix}/projects/:id/native`, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = accountKey();
    const project = getWorkbenchProject(account, id);
    if (!project?.upstreamProjectId) return reply.code(404).send({ error: "No ChatGPT Project is linked" });
    return { upstreamMemoryMode: await inspectWorkbenchNativeProject(project.upstreamProjectId, account) };
  });

  app.post(`${prefix}/projects/:id/threads`, (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { title, mode, taskId } = threadBody.parse(req.body);
    const thread = createWorkbenchThread(accountKey(), id, title, mode, taskId);
    if (!thread) return reply.code(404).send({ error: "Project not found" });
    return reply.code(201).send(thread);
  });

  app.post(`${prefix}/projects/:id/restore-threads`, { bodyLimit: 4096 }, async (req, reply) => {
    if (!dedicated) return reply.code(404).send({ error: "Thread restore is available on the dedicated workbench" });
    const account = accountKey();
    if (account === "default") throw projectConflict("Sign in to a verified ChatGPT account before restoring Threads");
    const { id } = idParam.parse(req.params);
    const { conversationIds } = restoreBody.parse(req.body);
    return { threads: await restoreWorkbenchThreads(id, account, conversationIds) };
  });

  app.get(`${prefix}/threads/:id`, (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = accountKey();
    const binding = getWorkbenchThread(account, id);
    if (!binding) return reply.code(404).send({ error: "Thread not found" });
    return threadDetail(binding, getWorkbenchProject(account, binding.thread.projectId)!);
  });

  app.post(`${prefix}/threads/:id/sync`, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = accountKey();
    const binding = getWorkbenchThread(account, id);
    if (!binding) return reply.code(404).send({ error: "Thread not found" });
    const imported = await syncWebConversation(binding.conversationId, account);
    return { ...threadDetail(getWorkbenchThread(account, id)!, getWorkbenchProject(account, binding.thread.projectId)!), imported };
  });

  app.post(`${prefix}/threads/:id/bind`, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { upstreamConversationId } = z.object({ upstreamConversationId: z.string().trim().regex(nativeConversationId) }).strict().parse(req.body);
    const account = accountKey();
    const binding = getWorkbenchThread(account, id);
    if (!binding) return reply.code(404).send({ error: "Thread not found" });
    const imported = await syncWebConversation(binding.conversationId, account, upstreamConversationId);
    return { ...threadDetail(getWorkbenchThread(account, id)!, getWorkbenchProject(account, binding.thread.projectId)!), imported };
  });

  app.post(`${prefix}/threads/:id/chat`, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { prompt, includeContext, useNexusDock } = chatBody.parse(req.body);
    const account = accountKey();
    const thread = getWorkbenchThread(account, id);
    if (!thread) return reply.code(404).send({ error: "Thread not found" });
    const project = getWorkbenchProject(account, thread.thread.projectId)!;
    if (useNexusDock && process.env.MIRROR_WORKBENCH_ONLY !== "1") {
      return reply.code(400).send({ error: "Native NexusDock is available only on the dedicated workbench" });
    }
    const context = includeContext ? workbenchPrompt(project, prompt) : prompt;
    const upstreamPrompt = workbenchNexusPrompt(context, useNexusDock);
    await streamChat(req, reply, { conversationId: thread.conversationId, prompt, upstreamPrompt, useNexusDock });
  });
}
