import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { syncWebConversation, type RunChatOptions } from "./chat-service.js";
import {
  createWorkbenchProject,
  createWorkbenchThread,
  getWorkbenchProject,
  getWorkbenchThread,
  listMessages,
  listWorkbenchProjects,
  updateWorkbenchProject,
} from "./store.js";
import { resolveWorkbenchFolder, workbenchFoldersEnabled, workbenchPrompt } from "./workbench-context.js";
import { readNexusDockStatus, workbenchNexusEnabled } from "./workbench-nexus.js";
import { readWorkbenchNexusReceipts, workbenchNexusPrompt } from "./workbench-native.js";

const settings = z.object({
  name: z.string().trim().min(1).max(120),
  folder: z.string().trim().max(512).default(""),
  model: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).default("auto"),
  instructions: z.string().trim().max(16_384).default(""),
  memory: z.string().trim().max(16_384).default(""),
}).strict();
const settingsPatch = z.object({
  name: settings.shape.name.optional(),
  folder: settings.shape.folder.removeDefault().optional(),
  model: settings.shape.model.removeDefault().optional(),
  instructions: settings.shape.instructions.removeDefault().optional(),
  memory: settings.shape.memory.removeDefault().optional(),
}).strict();
const idParam = z.object({ id: z.string().uuid() });
const threadBody = z.object({ title: z.string().trim().min(1).max(120) }).strict();
const chatBody = z.object({
  prompt: z.string().trim().min(1).max(32_000),
  includeContext: z.boolean().default(false),
  useNexusDock: z.boolean().default(false),
}).strict();

function threadDetail(binding: NonNullable<ReturnType<typeof getWorkbenchThread>>) {
  const { conversationId, upstreamConversationId, model, thread } = binding;
  const nativePath = upstreamConversationId && /^[A-Za-z0-9_-]{1,128}$/.test(upstreamConversationId)
    ? `/c/${upstreamConversationId}` : "/";
  return {
    thread, upstreamConversationId, model,
    nativeChatUrl: process.env.MIRROR_WORKBENCH_ONLY === "1" ? `https://chatgpt.com${nativePath}` : nativePath,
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
): void {
  const prefix = "/api/workbench";
  app.get(`${prefix}/projects`, () => ({
    projects: listWorkbenchProjects(accountKey()),
    folderEnabled: workbenchFoldersEnabled(),
    nexusEnabled: workbenchNexusEnabled(),
    nativeNexusDockEnabled: process.env.MIRROR_WORKBENCH_ONLY === "1",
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

  app.post(`${prefix}/projects`, (req, reply) => {
    const project = settings.parse(req.body);
    if (project.folder) resolveWorkbenchFolder(project.folder);
    return reply.code(201).send(createWorkbenchProject(accountKey(), project));
  });

  app.patch(`${prefix}/projects/:id`, (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = accountKey();
    const existing = getWorkbenchProject(account, id);
    if (!existing) return reply.code(404).send({ error: "Project not found" });
    const patch = settingsPatch.parse(req.body);
    const project = { ...existing, ...patch };
    if (patch.folder) resolveWorkbenchFolder(patch.folder);
    return updateWorkbenchProject(account, project);
  });

  app.post(`${prefix}/projects/:id/threads`, (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { title } = threadBody.parse(req.body);
    const thread = createWorkbenchThread(accountKey(), id, title);
    if (!thread) return reply.code(404).send({ error: "Project not found" });
    return reply.code(201).send(thread);
  });

  app.get(`${prefix}/threads/:id`, (req, reply) => {
    const { id } = idParam.parse(req.params);
    const binding = getWorkbenchThread(accountKey(), id);
    if (!binding) return reply.code(404).send({ error: "Thread not found" });
    return threadDetail(binding);
  });

  app.post(`${prefix}/threads/:id/sync`, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const account = accountKey();
    const binding = getWorkbenchThread(account, id);
    if (!binding) return reply.code(404).send({ error: "Thread not found" });
    const imported = await syncWebConversation(binding.conversationId, account);
    return { ...threadDetail(binding), imported };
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
