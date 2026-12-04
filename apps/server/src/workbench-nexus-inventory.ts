import { randomUUID } from "node:crypto";
import { lstat, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { boardEvidenceLimit, boardEvidenceSchema, inventoryNode, inventoryTaskSummary, loadBoardEvidence,
  type BoardInventorySource } from "./project-board-nexus-evidence.js";
import { NexusDockStatusError, parseNexusConnection, parseNexusEndpoint, readNexusTaskInventories,
  type NexusInventoryPages, type NexusTaskAuthorization } from "./workbench-nexus.js";
import { readNexusOAuthConnection } from "./workbench-nexus-oauth.js";
import { readPrivateJson, sourceVersion } from "./workbench-nexus-task-sync.js";

const configSchema = z.object({
  accountId: z.string().min(1).max(250).refine((id) => id !== "default"),
  url: z.string().min(1).max(2048),
  token: z.string().min(1).max(4096).optional(),
  oauthSessionFile: z.string().max(4096).refine(path.isAbsolute).optional(),
  nodes: z.array(inventoryNode.strict()).min(1).max(40),
  intervalMinutes: z.union([z.literal(60), z.literal(120)]).default(60),
}).strict().refine(({ token, oauthSessionFile, nodes }) => Boolean(token) !== Boolean(oauthSessionFile) &&
  new Set(nodes.map(({ nodeId }) => nodeId)).size === nodes.length);

const label = z.string().transform((value) => value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 200)).pipe(z.string().min(1));
const wireTask = z.object({
  id: inventoryTaskSummary.shape.id, node_id: inventoryNode.shape.nodeId.optional(), title: label,
  status: inventoryTaskSummary.shape.status, phase: inventoryTaskSummary.shape.phase.nullish(),
  updated_at: z.string().datetime().regex(/^.{19}(?:\.\d{1,9})?Z$/),
  completed_step_count: inventoryTaskSummary.shape.completedSteps, step_count: inventoryTaskSummary.shape.totalSteps,
  review_status: inventoryTaskSummary.shape.review, approval_required: z.boolean().nullish(),
  current_step: z.object({ title: label.optional(), approval_required: z.boolean().nullish() }).nullish(),
}).refine((row) => row.completed_step_count <= row.step_count);
const wirePage = z.object({ action: z.literal("list"), node_id: inventoryNode.shape.nodeId.optional(),
  count: z.number().int().min(0).max(100), tasks: z.array(wireTask).max(100),
}).refine(({ count, tasks }) => tasks.length === count && new Set(tasks.map(({ id }) => id)).size === count);

function configFor(accountId: string) {
  const filename = process.env.MIRROR_BOARD_NEXUS_INVENTORY_CONFIG_FILE?.trim();
  if (!filename || !path.isAbsolute(filename)) return;
  const parsed = configSchema.safeParse(readPrivateJson(filename, 64 * 1024));
  if (parsed.success && parsed.data.accountId === accountId) return parsed.data;
}

function collectSource(node: z.infer<typeof inventoryNode>, prior: BoardInventorySource | undefined,
  response: NexusInventoryPages | undefined,
  observedAt: string): BoardInventorySource {
  const latest = new Map(prior?.tasks.map((task) => [task.id, task]));
  const taskWatchdog = new Map(response?.watchdog?.flatMap(({ observed_at, tasks }) => tasks.map((task) => [
    `${task.task_id}/${sourceVersion(task.task_updated_at)}`,
    { state: task.state, reason: task.reason, observedAt: observed_at },
  ] as const)));
  let read = false;
  for (const value of response?.pages ?? []) {
    const page = wirePage.safeParse(value);
    if (!page.success || (page.data.node_id && page.data.node_id !== node.nodeId) ||
      page.data.tasks.some((task) => task.node_id && task.node_id !== node.nodeId)) continue;
    read = true;
    for (const row of page.data.tasks) {
      const previous = latest.get(row.id)?.updatedAt;
      if (previous && sourceVersion(previous) > sourceVersion(row.updated_at)) continue;
      const watchdog = taskWatchdog.get(`${row.id}/${sourceVersion(row.updated_at)}`);
      latest.set(row.id, { id: row.id, title: row.title, status: row.status, phase: row.phase ?? undefined,
        updatedAt: row.updated_at, observedAt, completedSteps: row.completed_step_count, totalSteps: row.step_count,
        review: row.review_status, stepTitle: row.current_step?.title,
        requiresApproval: Boolean(row.approval_required || row.current_step?.approval_required), watchdog });
    }
  }
  const tasks = [...latest.values()];
  const priority = (task: typeof tasks[number]) => task.status === "active" || task.status === "blocked" ? 1 : 0;
  tasks.sort((left, right) => priority(right) - priority(left) || Date.parse(right.observedAt) - Date.parse(left.observedAt));
  return { ...node, observedAt, state: read ? "read" : response?.offline ? "offline" : "unavailable", authorization: response?.authorization,
    limitReached: Boolean(response?.limited || (!read && prior?.limitReached) || tasks.length > 300),
    tasks: tasks.slice(0, 300) };
}

export async function refreshBoardInventory(accountKey: () => string, signal?: AbortSignal): Promise<boolean> {
  const accountId = accountKey();
  const config = configFor(accountId);
  const file = process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE?.trim();
  if (!config || !file || !path.isAbsolute(file) || signal?.aborted) return false;
  const url = parseNexusEndpoint(config.url);
  if (!url || url.pathname !== "/mcp") return false;
  if ((await stat(path.dirname(file))).mode & 0o022) return false;
  const original = await lstat(file);
  if (!original.isFile() || (original.mode & 0o7777) !== 0o600) return false;
  const evidence = await loadBoardEvidence();
  if (!evidence) return false;

  const prior = evidence.find((entry) => entry.accountId === accountId && entry.projectId === null);
  const sources = new Map(prior && prior.projectId === null ? prior.sources.map((source) => [source.nodeId, source]) : []);
  let results: Awaited<ReturnType<typeof readNexusTaskInventories>> | undefined;
  let authorization: NexusTaskAuthorization | undefined;
  try {
    const connection = config.oauthSessionFile ? await readNexusOAuthConnection(config.oauthSessionFile, url, accountId)
      : parseNexusConnection(config.url, config.token ?? "");
    if (connection) results = await readNexusTaskInventories(connection, config.nodes.map(({ nodeId }) => nodeId), signal);
  } catch (error) {
    if (error instanceof NexusDockStatusError) authorization = error.authorization;
  }
  if (signal?.aborted || accountKey() !== accountId || JSON.stringify(configFor(accountId)) !== JSON.stringify(config) ||
    process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE?.trim() !== file) return false;
  const observedAt = new Date().toISOString();
  for (const node of config.nodes) sources.set(node.nodeId, collectSource(node, sources.get(node.nodeId),
    results?.get(node.nodeId) ?? { pages: [], limited: false, authorization }, observedAt));
  const next = boardEvidenceSchema.safeParse([...evidence.filter((item) => item !== prior), {
    accountId, projectId: null, sources: [...sources.values()],
  }]);
  if (!next.success) return false;
  const serialized = JSON.stringify(next.data) + "\n";
  if (Buffer.byteLength(serialized) > boardEvidenceLimit) return false;

  const temporary = path.join(path.dirname(file), `.mirror-inventory-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, serialized, { mode: 0o600, flag: "wx", flush: true });
    const current = await lstat(file);
    if (signal?.aborted || accountKey() !== accountId || !current.isFile() || current.ino !== original.ino ||
      current.mtimeMs !== original.mtimeMs || current.size !== original.size) return false;
    await rename(temporary, file);
    return true;
  } finally {
    await rm(temporary, { force: true });
  }
}

export function startNexusInventorySync(accountKey: () => string): () => void {
  const stop = new AbortController();
  let running = false;
  let lastAccount: string | undefined;
  let lastAttempt = 0;
  async function tick() {
    if (running || stop.signal.aborted) return;
    const account = accountKey();
    const config = configFor(account);
    if (!config || (lastAccount === account && Date.now() - lastAttempt < config.intervalMinutes * 60_000)) return;
    running = true;
    lastAccount = account;
    lastAttempt = Date.now();
    try { await refreshBoardInventory(accountKey, stop.signal); }
    catch { /* A failed local write leaves the prior snapshot intact. */ }
    finally { running = false; }
  }
  if (!process.env.MIRROR_BOARD_NEXUS_INVENTORY_CONFIG_FILE?.trim()) return () => stop.abort();
  const timer = setInterval(() => void tick(), 60_000);
  timer.unref();
  void tick();
  return () => { stop.abort(); clearInterval(timer); };
}
