import { open } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getWorkbenchBoard } from "./store.js";

const taskEvidence = z.object({
  id: z.string().regex(/^tsk_[a-f0-9]{16}$/),
  title: z.string().min(1).max(200),
  status: z.enum(["active", "completed", "blocked", "cancelled", "unknown"]),
  completedSteps: z.number().int().nonnegative(),
  totalSteps: z.number().int().nonnegative(),
  review: z.enum(["pass", "failed", "not_started", "unknown"]),
  observedAt: z.string().datetime(),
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

export function registerBoardNexusEvidence(app: FastifyInstance, accountKey: () => string): void {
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
