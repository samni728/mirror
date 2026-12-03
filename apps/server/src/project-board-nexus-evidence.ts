import { open } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getWorkbenchBoard } from "./store.js";
import { nexusBoardAuthorization, readLiveBoardTasks } from "./workbench-nexus-task-sync.js";

const taskEvidence = z.object({
  id: z.string().regex(/^tsk_[a-f0-9]{16}$/),
  title: z.string().min(1).max(200),
  status: z.enum(["active", "completed", "blocked", "cancelled", "unknown"]),
  completedSteps: z.number().int().nonnegative(),
  totalSteps: z.number().int().nonnegative(),
  review: z.enum(["pass", "failed", "not_started", "unknown"]),
  observedAt: z.string().datetime(),
  updatedAt: z.string().datetime().optional(),
  requiresApproval: z.boolean().optional(),
}).refine((task) => task.completedSteps <= task.totalSteps);
const evidenceFile = z.array(z.object({ accountId: z.string().min(1), projectId: z.string().uuid(), tasks: z.array(taskEvidence).max(30) })).max(100);

async function loadEvidence(): Promise<z.infer<typeof evidenceFile>> {
  const filename = process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE?.trim();
  if (!filename) return [];
  const handle = await open(filename, "r").catch(() => null);
  if (!handle) return [];
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > 256 * 1024) return [];
    const parsed = evidenceFile.safeParse(JSON.parse(await handle.readFile("utf8")));
    return parsed.success ? parsed.data : [];
  } catch { return []; }
  finally { await handle.close(); }
}

export async function readOfficialBoardTasks(accountId: string, projects: ReturnType<typeof getWorkbenchBoard>["projects"]) {
  const allowed = new Set(projects.map(({ id }) => id));
  const history = await loadEvidence();
  const tasks = readLiveBoardTasks(accountId, projects);
  const live = new Set(tasks.map(({ projectId, taskId }) => `${projectId}/${taskId}`));
  const historical = history.filter((item) => item.accountId === accountId && allowed.has(item.projectId)).flatMap(({ projectId, tasks }) =>
    tasks.filter(({ id }) => !live.has(`${projectId}/${id}`)).map(({ id: taskId, ...task }) =>
      ({ ...task, projectId, taskId, available: false, enabled: false, officialProjectVerified: false, phase: undefined, threadId: null })));
  return [...tasks, ...historical];
}

export function registerBoardNexusEvidence(app: FastifyInstance, accountKey: () => string): void {
  app.get("/api/workbench/board/official", async (_request, reply) => {
    const accountId = accountKey();
    const tasks = await readOfficialBoardTasks(accountId, getWorkbenchBoard(accountId).projects);
    if (accountKey() !== accountId) return reply.code(409).send({ error: "账户已切换" });
    return reply.header("Cache-Control", "no-store").send({ tasks, authorization: nexusBoardAuthorization(accountId) });
  });
  app.get("/api/workbench/board/projects/:id/official", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const accountId = accountKey();
    if (!getWorkbenchBoard(accountId).projects.some((project) => project.id === id)) {
      return reply.code(404).send({ error: "Project not found" });
    }
    const observed = (await loadEvidence()).find((item) => item.accountId === accountId && item.projectId === id);
    reply.header("Cache-Control", "no-store");
    return { source: "nexusdock_snapshot", tasks: observed?.tasks ?? [] };
  });
}
