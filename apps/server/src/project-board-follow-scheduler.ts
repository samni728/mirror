import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { assessBoardFollowTask, type BoardScheduleHold } from "./board-follow-readiness.js";
import { z } from "zod";
import { findVerifiedWorkbenchThread, fingerprintValue, getSession, getWorkbenchBoard } from "./store.js";
import { listLiveNexusTasks, readLiveBoardTasks } from "./workbench-nexus-task-sync.js";
import type { NativeReceipt } from "./workbench-native.js";
import { hasFollowProofForEachTask, hasVerifiedReadOnlyFollow, hasVerifiedUnsentFollow, readExternalWorkbenchFollows, readScheduledFollowProofs, recheckScheduledFollow, type FollowResult, type OfficialTaskReference,
  type ScheduledFollowInput, type WorkbenchFollowRunner } from "./workbench-follow.js";
import { nativeProjectId } from "./workbench-project.js";

const settingsSchema = z.object({
  accountId: z.string().min(1).max(250).refine((id) => id !== "default"),
  projectId: z.string().regex(nativeProjectId),
  conversationId: z.string().uuid(),
  intervalSeconds: z.number().int().min(60).max(86_400).default(3_600),
}).strict();
type Settings = z.infer<typeof settingsSchema>;
export type BoardFollowBinding = Pick<Settings, "accountId" | "projectId" | "conversationId">;
type ReportedOutcome = NonNullable<NativeReceipt["report"]>["outcome"];
export type BoardFollowAttention = {
  projectId: string; nodeId: string; taskId: string; coordinationPath: string | null;
  reason: "receipt_review" | Exclude<ReportedOutcome, "running" | "no_change">;
};
const schedulerPollMs = 10_000;

type Candidate = {
  projectId: string; nodeId: string; taskId: string; nexusProject: string;
  title: string; status: string; phase: string; stepId: string | null; stepStatus: string | null;
  checkpointVersion: string | null; checkpointAt?: string; enabled: boolean; observedAt: string;
  officialProjectVerified: boolean; requiresApproval?: boolean;
};
type Selected = Candidate & { stepId: string; checkpointVersion: string };

export function selectBoardFollowTasks(tasks: Candidate[], now: number, alreadyClaimed: (task: Selected) => boolean, stalledAfterMs = 0): Selected[] {
  return tasks.flatMap((task) => {
    if (!task.enabled) return [];
    const assessed = assessBoardFollowTask(task, now, stalledAfterMs > 0);
    if (assessed.hold) return [];
    if (stalledAfterMs) {
      const checkpointAge = now - Date.parse(task.checkpointAt ?? "");
      if (!Number.isFinite(checkpointAge) || checkpointAge < stalledAfterMs) return [];
    }
    const selected = { ...task, stepId: assessed.stepId, checkpointVersion: assessed.checkpointVersion };
    return alreadyClaimed(selected) ? [] : [selected];
  }).slice(0, 6);
}

function loadSettings(): Settings | undefined {
  const file = process.env.MIRROR_BOARD_FOLLOW_CONFIG_FILE?.trim();
  if (!file) return;
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const status = fstatSync(fd);
    if (!status.isFile() || (status.mode & 0o7777) !== 0o600 || status.size > 4096) return;
    const parsed = settingsSchema.safeParse(JSON.parse(readFileSync(fd, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function officialTask(task: Selected): OfficialTaskReference {
  return { nexus_project: task.nexusProject, node_id: task.nodeId, task_id: task.taskId, step_id: task.stepId };
}

function claimKey(accountId: string, task: Selected): string {
  return fingerprintValue([accountId, task.nodeId, task.taskId, task.stepId, task.checkpointVersion]);
}

interface BatchRow {
  id: string; request_json: string; state: string;
}

function canRetryBatch(batch: BatchRow): boolean {
  if (batch.state !== "not_dispatched" && batch.state !== "completed") return false;
  try {
    const input = JSON.parse(batch.request_json) as ScheduledFollowInput;
    return batch.id === input.idempotency_key &&
      (batch.state === "completed" ? hasVerifiedReadOnlyFollow(input) : hasVerifiedUnsentFollow(input));
  } catch { return false; }
}

function resolvesUncertainBatch(input: ScheduledFollowInput, result: FollowResult, proofs: NativeReceipt[]): boolean {
  return (result.state === "completed" && hasFollowProofForEachTask(input, proofs)) ||
    (result.state === "not_dispatched" && (result.reason === "active_turn" || result.reason === "preflight_rejected"));
}

function openLedger(dataDir: string): DatabaseSync {
  const database = new DatabaseSync(path.join(dataDir, "board-follow.db"));
  database.exec(`
    PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS mirror_follow_batches (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, native_project_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL, request_json TEXT NOT NULL, state TEXT NOT NULL,
      reason TEXT, native_verified INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mirror_follow_batches_scope ON mirror_follow_batches(account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS mirror_follow_members (
      id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, local_project_id TEXT NOT NULL, node_id TEXT NOT NULL,
      task_id TEXT NOT NULL, step_id TEXT NOT NULL, version TEXT NOT NULL, receipts_json TEXT NOT NULL DEFAULT '[]',
      FOREIGN KEY(batch_id) REFERENCES mirror_follow_batches(id)
    );
    CREATE INDEX IF NOT EXISTS mirror_follow_members_batch ON mirror_follow_members(batch_id);
    CREATE INDEX IF NOT EXISTS mirror_follow_members_checkpoint ON mirror_follow_members(node_id, task_id, step_id, version);
  `);
  return database;
}

export function registerBoardFollowScheduler(app: FastifyInstance, runFollow: WorkbenchFollowRunner, accountKey: () => string): {
  holdReason: (accountId: string) => BoardScheduleHold | undefined;
  readFollowAttention: (accountId: string) => BoardFollowAttention[];
  binding?: BoardFollowBinding;
} {
  const settings = loadSettings();
  const dataDir = process.env.MIRROR_DATA_DIR?.trim();
  const db = settings && dataDir && path.isAbsolute(dataDir) ? openLedger(dataDir) : undefined;
  const rechecks = new Map<string, Promise<{ state: string; verified: boolean }>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  function holdReason(accountId: string): BoardScheduleHold | undefined {
    if (closed || !db || !settings || settings.accountId !== accountId || getSession()?.accountId !== accountId) {
      return "scheduler_unconfigured";
    }
    if (!findVerifiedWorkbenchThread(accountId, settings.projectId, settings.conversationId)) return "coordination_unverified";
    if (db.prepare("SELECT 1 FROM mirror_follow_batches WHERE account_id=? AND state='uncertain' LIMIT 1").get(accountId)) {
      return "receipt_review";
    }
  }

  function save(batch: string, result: FollowResult, proofs: NativeReceipt[] = []): void {
    if (!db || closed) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = db.prepare("SELECT state, request_json FROM mirror_follow_batches WHERE id=?").get(batch) as
        Pick<BatchRow, "state" | "request_json"> | undefined;
      if (current?.state === "uncertain" && !resolvesUncertainBatch(JSON.parse(current.request_json), result, proofs)) {
        db.exec("COMMIT");
        return;
      }
      const update = db.prepare(`UPDATE mirror_follow_batches SET state=?, reason=?, native_verified=COALESCE(?, native_verified),
        updated_at=? WHERE id=? AND (state NOT IN ('completed','not_dispatched') OR state=?)`)
        .run(result.state, result.reason ?? null, typeof result.nexus_tool_verified === "boolean" ? Number(result.nexus_tool_verified) : null,
          Date.now(), batch, result.state);
      if (update.changes === 0) {
        db.exec("COMMIT");
        return;
      }
      for (const receipt of proofs) {
        if (receipt.tool !== "task_manage" || !receipt.taskId || !receipt.nodeId) continue;
        const member = db.prepare(`SELECT id, receipts_json FROM mirror_follow_members
          WHERE batch_id=? AND node_id=? AND task_id=?`).get(batch, receipt.nodeId, receipt.taskId) as { id: string; receipts_json: string } | undefined;
        if (!member) continue;
        const previous = JSON.parse(member.receipts_json) as NativeReceipt[];
        if (!previous.some((item) => item.resultId === receipt.resultId) && previous.length < 20) {
          db.prepare("UPDATE mirror_follow_members SET receipts_json=? WHERE id=?").run(JSON.stringify([...previous, receipt]), member.id);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function readBatchStatus(batch: BatchRow, input: ScheduledFollowInput): string {
    if (batch.state === "not_dispatched") return batch.state;
    const result = runFollow({ ...input, status_only: true });
    const proofs = result.state === "completed" ? readScheduledFollowProofs(input) : [];
    if (batch.state === "uncertain" && !resolvesUncertainBatch(input, result, proofs)) return batch.state;
    if (batch.state === "completed" && result.state !== "completed") return batch.state;
    if (result.reason === "no_receipt" || result.state === "preflight_resumable") {
      save(batch.id, { ...result, state: "not_dispatched", reason: "preflight_rejected" });
      return "not_dispatched";
    }
    save(batch.id, result, proofs);
    return result.state;
  }

  function tick() {
    if (closed || !db || !settings || accountKey() !== settings.accountId || getSession()?.accountId !== settings.accountId) return;
    const ongoingQuery = db.prepare(`SELECT id, request_json, state FROM mirror_follow_batches
      WHERE account_id=? AND state IN ('queued','in_progress','preflight_resumable','uncertain') ORDER BY created_at LIMIT 1`);
    const ongoing = ongoingQuery.get(settings.accountId) as BatchRow | undefined;
    const now = Date.now();
    if (ongoing) {
      const input = JSON.parse(ongoing.request_json) as ScheduledFollowInput;
      // Only read durable status. An uncertain batch keeps its hold until a matching terminal receipt exists.
      readBatchStatus(ongoing, input);
      return;
    }
    if (holdReason(settings.accountId)) return;

    db.exec("BEGIN IMMEDIATE");
    let input: ScheduledFollowInput | undefined;
    let selected: Selected[] = [];
    try {
      const latest = db.prepare(`SELECT MAX(created_at) AS started FROM mirror_follow_batches WHERE account_id=?`)
        .get(settings.accountId) as { started: number | null };
      if (!ongoingQuery.get(settings.accountId) && (latest.started === null || now - latest.started >= settings.intervalSeconds * 1_000)) {
        const history = db.prepare(`SELECT b.id, b.state, b.request_json FROM mirror_follow_members m
          JOIN mirror_follow_batches b ON b.id=m.batch_id
          WHERE b.account_id=? AND m.node_id=? AND m.task_id=? AND m.step_id=? AND m.version=?
          ORDER BY b.created_at DESC, b.id DESC`);
        const verified = new Map<string, boolean>();
        const previousBatch = new Map<string, string>();
        selected = selectBoardFollowTasks(listLiveNexusTasks(settings.accountId), now, (task) => {
          const rows = history.all(settings.accountId, task.nodeId, task.taskId, task.stepId, task.checkpointVersion) as unknown as BatchRow[];
          if (!rows.every((previous) => {
            if (!verified.has(previous.id)) verified.set(previous.id, canRetryBatch(previous));
            return verified.get(previous.id);
          })) return true;
          if (rows[0]) previousBatch.set(claimKey(settings.accountId, task), rows[0].id);
          return false;
        }, settings.intervalSeconds * 1_000);
        if (selected.length) {
          const claims = selected.map((task) => claimKey(settings.accountId, task)).sort();
          const previousAttempts = claims.flatMap((claim) => {
            const batchId = previousBatch.get(claim);
            return batchId ? [[claim, batchId]] : [];
          });
          const scope = [settings.accountId, settings.projectId, settings.conversationId, claims];
          const idempotency_key = fingerprintValue(previousAttempts.length ? [...scope, previousAttempts] : scope);
          input = { idempotency_key, project_id: settings.projectId, conversation_id: settings.conversationId, status_only: false, tasks: selected.map(officialTask) };
          db.prepare(`INSERT INTO mirror_follow_batches (id,account_id,native_project_id,conversation_id,request_json,state,created_at,updated_at)
            VALUES (?,?,?,?,?,'queued',?,?)`).run(idempotency_key, settings.accountId, settings.projectId, settings.conversationId, JSON.stringify(input), now, now);
          const member = db.prepare(`INSERT INTO mirror_follow_members (id,batch_id,local_project_id,node_id,task_id,step_id,version) VALUES (?,?,?,?,?,?,?)`);
          for (const task of selected) member.run(fingerprintValue([idempotency_key, claimKey(settings.accountId, task)]),
            idempotency_key, task.projectId, task.nodeId, task.taskId, task.stepId, task.checkpointVersion);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    if (!input) return;
    const batch = input.idempotency_key;
    // The claim deduplicates an official checkpoint across local projects.
    // The pending dispatch still needs the originally authorized project on both systems.
    const dispatchScope = (task: Selected) => `${task.projectId}/${task.nexusProject}/${claimKey(settings.accountId, task)}`;
    const expected = new Set(selected.map(dispatchScope));
    const stillEnabled = () => {
      if (closed || accountKey() !== settings.accountId || holdReason(settings.accountId) ||
        !db.prepare("SELECT 1 FROM mirror_follow_batches WHERE id=? AND state IN ('queued','in_progress')").get(batch)) return false;
      const current = selectBoardFollowTasks(listLiveNexusTasks(settings.accountId), Date.now(),
        (task) => !expected.has(dispatchScope(task)), settings.intervalSeconds * 1_000);
      return current.length === expected.size;
    };
    const result = runFollow(input, { stillEnabled, onFinish: (result, receipts) => save(batch, result, receipts) });
    save(batch, result);
  }

  app.post("/api/workbench/board/follow-status/recheck", { bodyLimit: 1024 }, async (request, reply) => {
    const { batchId } = z.object({ batchId: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(request.body);
    const account = accountKey();
    reply.header("Cache-Control", "no-store");
    if (!db || closed || !settings || settings.accountId !== account || getSession()?.accountId !== account) {
      return reply.code(404).send({ error: "找不到该调度回合" });
    }
    const batch = db.prepare(`SELECT id, request_json, state FROM mirror_follow_batches
      WHERE account_id=? AND id=?`).get(account, batchId) as BatchRow | undefined;
    if (!batch) return reply.code(404).send({ error: "找不到该调度回合" });
    const input = JSON.parse(batch.request_json) as ScheduledFollowInput;
    if (input.idempotency_key !== batchId) return reply.code(409).send({ error: "调度回执归属待核实" });
    let check = rechecks.get(batchId);
    if (!check) {
      check = (async () => {
        let state = readBatchStatus(batch, input);
        const verified = (state === "uncertain" || state === "completed") && await recheckScheduledFollow(input);
        if (verified) state = readBatchStatus({ ...batch, state }, input);
        return { state, verified };
      })().finally(() => rechecks.delete(batchId));
      rechecks.set(batchId, check);
    }
    try {
      const result = await check;
      if (accountKey() !== account || getSession()?.accountId !== account) return reply.code(409).send({ error: "账户已切换" });
      return result;
    } catch {
      return reply.code(409).send({ error: "暂时无法读取共享 Thread 的回执" });
    }
  });

  function readLocalFollowTasks(account: string) {
    if (closed || !db || !settings || settings.accountId !== account || getSession()?.accountId !== account) return [];
    const rows = db.prepare(`SELECT m.local_project_id AS projectId, m.node_id AS nodeId, m.task_id AS taskId,
      b.native_project_id AS nativeProjectId, b.conversation_id AS upstreamConversationId,
      m.step_id AS stepId, m.version AS checkpointVersion, m.receipts_json AS receiptsJson, b.id AS batchId, b.state, b.reason, b.updated_at AS updatedAt, b.request_json AS requestJson
      FROM mirror_follow_members m JOIN mirror_follow_batches b ON b.id=m.batch_id
      WHERE b.account_id=? ORDER BY b.created_at DESC LIMIT 160`).all(account) as Array<{
        projectId: string; nodeId: string; taskId: string; stepId: string; checkpointVersion: string; receiptsJson: string;
        batchId: string; state: string; reason: string | null; updatedAt: number;
        nativeProjectId: string; upstreamConversationId: string; requestJson: string;
      }>;
    const seen = new Set<string>();
    const links = new Map<string, string | null>();
    const retryableBatches = new Map<string, boolean>();
    const currentCheckpoints = new Map(listLiveNexusTasks(account).map((task) => [`${task.projectId}/${task.nodeId}/${task.taskId}`, task]));
    const base = process.env.MIRROR_WORKBENCH_ONLY === "1" ? "https://chatgpt.com" : "";
    return rows.flatMap(({ receiptsJson, nativeProjectId, upstreamConversationId, requestJson, checkpointVersion, ...row }) => {
      const key = `${row.projectId}/${row.nodeId}/${row.taskId}`;
      if (seen.has(key)) return [];
      seen.add(key);
      if (!links.has(row.batchId)) {
        const verified = findVerifiedWorkbenchThread(account, nativeProjectId, upstreamConversationId);
        links.set(row.batchId, verified ? `${base}/g/${encodeURIComponent(nativeProjectId)}/c/${encodeURIComponent(upstreamConversationId)}` : null);
      }
      if (row.state === "not_dispatched" && !retryableBatches.has(row.batchId)) {
        retryableBatches.set(row.batchId, canRetryBatch({ id: row.batchId, state: row.state, request_json: requestJson }));
      }
      const proofs = JSON.parse(receiptsJson) as NativeReceipt[];
      const current = currentCheckpoints.get(key);
      const reportedOutcome = row.state === "completed" && current?.status === "active" && current.stepId === row.stepId &&
        current.checkpointVersion === checkpointVersion ? proofs.find(({ report }) => report?.nexusProject === current.nexusProject)?.report?.outcome : undefined;
      return [{ ...row, coordinationPath: links.get(row.batchId), updatedAt: new Date(row.updatedAt).toISOString(),
        receipts: proofs.map(({ report: _reported, ...proof }) => proof), ...(reportedOutcome && { reportedOutcome }),
        ...(retryableBatches.get(row.batchId) && { retryable: true }) }];
    });
  }

  function readFollowTasks(account: string) {
    const local = readLocalFollowTasks(account);
    const external = readExternalWorkbenchFollows(account, runFollow);
    if (!external.length) return local;
    const official = new Map(readLiveBoardTasks(account, getWorkbenchBoard(account).projects)
      .filter((task) => task.officialProjectVerified)
      .map((task) => [`${task.nexusProject}/${task.nodeId}/${task.taskId}`, task.projectId]));
    const base = process.env.MIRROR_WORKBENCH_ONLY === "1" ? "https://chatgpt.com" : "";
    const externalTasks = external.flatMap(({ body, state, updatedAt, proofs }) => body.tasks.flatMap((task) => {
      const projectId = official.get(`${task.nexus_project}/${task.node_id}/${task.task_id}`);
      if (!projectId) return [];
      return [{ projectId, nodeId: task.node_id, taskId: task.task_id, stepId: task.step_id,
        batchId: body.idempotency_key, source: "nexus_core" as const, state: state.state, reason: state.reason ?? null, updatedAt,
        coordinationPath: `${base}/g/${encodeURIComponent(body.project_id)}/c/${encodeURIComponent(body.conversation_id)}`,
        receipts: proofs.filter((proof) => proof.nodeId === task.node_id && proof.taskId === task.task_id)
          .map(({ report: _reported, ...proof }) => proof),
        reportedOutcome: undefined,
      }];
    }));
    const seen = new Set<string>();
    return [...local, ...externalTasks].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).filter((row) => {
      const key = `${row.projectId}/${row.nodeId}/${row.taskId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function readFollowAttention(account: string): BoardFollowAttention[] {
    return readFollowTasks(account).flatMap<BoardFollowAttention>(({ projectId, nodeId, taskId, coordinationPath, state, receipts, reportedOutcome }) => {
      const scope = { projectId, nodeId, taskId, coordinationPath: coordinationPath ?? null };
      if (state === "uncertain" || (state === "completed" && !receipts.length)) {
        return [{ ...scope, reason: "receipt_review" }];
      }
      if (reportedOutcome && reportedOutcome !== "running" && reportedOutcome !== "no_change") {
        return [{ ...scope, reason: reportedOutcome }];
      }
      return [];
    });
  }

  app.get("/api/workbench/board/follow-status", (_req, reply) => {
    const account = accountKey();
    reply.header("Cache-Control", "no-store");
    if (!db || !settings || settings.accountId !== account) return { configured: false, tasks: readFollowTasks(account) };
    const hold = holdReason(account);
    return { configured: true, intervalSeconds: settings.intervalSeconds, conversationId: settings.conversationId, tasks: readFollowTasks(account),
      ...(hold && { holdReason: hold }) };
  });

  if (!db || !settings) return { holdReason, readFollowAttention };
  app.addHook("onReady", async () => {
    timer = setInterval(() => { try { tick(); } catch { app.log.error("Mirror scheduled task follow failed"); } }, schedulerPollMs);
    timer.unref();
  });
  app.addHook("onClose", async () => {
    closed = true;
    clearInterval(timer);
    db.close();
  });
  return { holdReason, readFollowAttention, binding: settings };
}
