import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { readScheduledFollowConversation, runChat, workbenchConversationBusy } from "./chat-service.js";
import { bearerToken, configuredApiKeys, tokenMatches } from "./security.js";
import {
  enterWorkbenchFollow, findVerifiedWorkbenchThread, fingerprintValue, finishWorkbenchFollow, getSession,
  getWorkbenchFollowReceipt, listExternalWorkbenchFollows, markWorkbenchFollowDispatch, readWorkbenchFollowRecovery, recoverWorkbenchFollowReceipt,
  releaseWorkbenchFollowPreflight, type WorkbenchFollowReceipt,
} from "./store.js";
import { followReportedOutcomes, recoverWorkbenchNexusTurn, workbenchNexusPrompt, type NativeReceipt } from "./workbench-native.js";
import { nativeProjectId, projectConflict } from "./workbench-project.js";

export const followResumePath = "/api/workbench/follows/resume";
const preflightLeaseMs = 120_000;
const officialId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const taskReference = z.object({
  nexus_project: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  node_id: officialId,
  task_id: officialId,
  step_id: officialId,
}).strict();
const taskIdentity = taskReference.pick({ node_id: true, task_id: true });
const followScope = z.object({
  idempotency_key: z.string().regex(/^[a-f0-9]{64}$/),
  project_id: z.string().regex(nativeProjectId),
  conversation_id: z.string().uuid(),
  status_only: z.boolean().default(false),
});
const singleFollow = followScope.merge(taskReference).strict();
const sharedFollow = followScope.extend({
  tasks: z.array(taskReference).min(1).max(6).refine(
    tasks => new Set(tasks.map(officialTaskKey)).size === tasks.length,
    "Each official node and task pair may appear only once",
  ),
}).strict();
const inspectionFollow = followScope.extend({
  mode: z.literal("inspect"),
  tasks: z.array(taskIdentity).min(1).max(6).refine(
    tasks => new Set(tasks.map(officialTaskKey)).size === tasks.length,
    "Each official node and task pair may appear only once",
  ),
}).strict();
const requestBody = z.union([singleFollow, sharedFollow, inspectionFollow]);

export function loadWorkbenchFollowToken(enabled: boolean): string | undefined {
  const file = process.env.MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE;
  if (!enabled || !file) return;
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size > 4096) return;
    const token = readFileSync(fd, "utf8").trim();
    if (!/^[\x21-\x7e]+$/.test(token) || tokenMatches(token, configuredApiKeys())) return;
    return token;
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

type ResumeBody = z.infer<typeof requestBody>;
export type ScheduledFollowInput = z.infer<typeof sharedFollow>;
type InspectionFollowInput = z.infer<typeof inspectionFollow>;
type BatchFollowInput = ScheduledFollowInput | InspectionFollowInput;
type TaskIdentity = z.infer<typeof taskIdentity>;
export type OfficialTaskReference = z.infer<typeof taskReference>;
type Reason = "scope_mismatch" | "key_scope_mismatch" | "no_receipt" | "active_turn" | "preflight_rejected" | "outcome_unknown" | "verified_read_only";
type State = "completed" | "in_progress" | "uncertain" | "not_dispatched" | "preflight_resumable";
const followReport = z.object({ tasks: z.array(taskReference.extend({ outcome: z.enum(followReportedOutcomes) })).max(6) }).strict();

function result(body: ResumeBody, state: State, reason?: Reason) {
  return {
    state,
    project_id: body.project_id,
    conversation_id: body.conversation_id,
    receipt_id: body.idempotency_key,
    ...(reason ? { reason } : {}),
  };
}

function officialTaskKey(task: TaskIdentity): string {
  return `${task.node_id}/${task.task_id}`;
}

function canonicalTasks<T extends TaskIdentity>(tasks: T[]): T[] {
  return [...tasks].sort((a, b) => officialTaskKey(a).localeCompare(officialTaskKey(b), "en"));
}

function canonicalFollowScope(body: ResumeBody) {
  if ("mode" in body) {
    const { project_id, conversation_id, mode } = body;
    const tasks = canonicalTasks(body.tasks.map(({ node_id, task_id }) => ({ node_id, task_id })));
    return { project_id, conversation_id, mode, tasks };
  }
  const { idempotency_key: _key, status_only: _status, ...scope } = body;
  return "tasks" in scope
    ? { ...scope, tasks: canonicalTasks(scope.tasks) }
    : scope;
}

function scopedFollowProofs(body: ResumeBody, proofs: NativeReceipt[]): NativeReceipt[] {
  const targets = new Map(("tasks" in body ? body.tasks : [body]).map((task) => [officialTaskKey(task), 0]));
  const seen = new Set<string>();
  return proofs.filter((proof) => {
    if (proof?.tool !== "task_manage" || typeof proof.callId !== "string" || typeof proof.resultId !== "string" ||
      !proof.callId || !proof.resultId || seen.has(proof.resultId)) return false;
    const key = `${proof.nodeId}/${proof.taskId}`;
    const count = targets.get(key);
    if (count === undefined || count >= 20) return false;
    targets.set(key, count + 1);
    seen.add(proof.resultId);
    return true;
  });
}

export function readExternalWorkbenchFollows(accountId: string, runFollow: WorkbenchFollowRunner) {
  if (getSession()?.accountId !== accountId) return [];
  return listExternalWorkbenchFollows(accountId).flatMap(({ scope, updatedAt }) => {
    let value: unknown;
    try { value = JSON.parse(scope); }
    catch { return []; }
    const parsed = sharedFollow.safeParse(value);
    if (!parsed.success) return [];
    const body = parsed.data;
    if (!findVerifiedWorkbenchThread(accountId, body.project_id, body.conversation_id)) return [];
    const state = runFollow({ ...body, status_only: true }, { observeOnly: true });
    if (state.reason === "key_scope_mismatch" || state.reason === "no_receipt") return [];
    const proofs = readScheduledFollowProofs(body);
    return [{ body, state, updatedAt, proofs }];
  });
}

function attachFollowReport(tasks: OfficialTaskReference[], text: string, proofs: NativeReceipt[]): NativeReceipt[] {
  if (!text || text.length > 8_192 || !proofs.length) return proofs;
  const trimmed = text.trim();
  const json = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed)?.[1] ?? trimmed;
  let value: unknown;
  try { value = JSON.parse(json); }
  catch { return proofs; }
  const report = followReport.safeParse(value);
  if (!report.success) return proofs;
  const scope = new Map(tasks.map((task) => [officialTaskKey(task), task]));
  const outcomes = new Map<string, NativeReceipt["report"]>();
  for (const item of report.data.tasks) {
    const key = officialTaskKey(item);
    const task = scope.get(key);
    if (!task || item.nexus_project !== task.nexus_project || item.step_id !== task.step_id) continue;
    if (outcomes.has(key)) outcomes.set(key, undefined);
    else outcomes.set(key, { outcome: item.outcome, nexusProject: item.nexus_project });
  }
  return proofs.map((proof) => {
    const scopedReport = outcomes.get(`${proof.nodeId}/${proof.taskId}`);
    return scopedReport && proof.action === "get" ? { ...proof, report: scopedReport } : proof;
  });
}

export function readScheduledFollowProofs(body: BatchFollowInput): NativeReceipt[] {
  const account = getSession()?.accountId;
  if (!account) return [];
  const scopeHash = fingerprintValue([account, canonicalFollowScope(body)]);
  const stored = readWorkbenchFollowRecovery(body.idempotency_key, scopeHash);
  return scopedFollowProofs(body, stored?.proofs ?? []);
}

export function hasFollowProofForEachTask(body: Pick<BatchFollowInput, "tasks">, proofs: NativeReceipt[]): boolean {
  const verified = new Set(proofs.map((proof) => `${proof.nodeId}/${proof.taskId}`));
  return body.tasks.every((task) => verified.has(officialTaskKey(task)));
}

export function hasVerifiedUnsentFollow(body: ScheduledFollowInput): boolean {
  const account = getSession()?.accountId;
  if (!account) return false;
  const scopeHash = fingerprintValue([account, canonicalFollowScope(body)]);
  const state = getWorkbenchFollowReceipt(body.idempotency_key);
  if (state?.scopeHash !== scopeHash || state.state !== "not_dispatched" ||
    (state.reason !== "active_turn" && state.reason !== "preflight_rejected")) return false;
  const evidence = readWorkbenchFollowRecovery(body.idempotency_key, scopeHash);
  return evidence?.userMessageId === null && evidence.proofs.length === 0;
}

function verifiedReadOnlyFollowProofs(body: BatchFollowInput, scopeHash: string): boolean {
  const evidence = readWorkbenchFollowRecovery(body.idempotency_key, scopeHash);
  if (!evidence?.userMessageId) return false;
  const verified = scopedFollowProofs(body, evidence.proofs);
  return verified.length === evidence.proofs.length && verified.every(({ action, readOnlyTurn }) => action === "get" && readOnlyTurn === true) &&
    hasFollowProofForEachTask(body, verified);
}

export function hasVerifiedReadOnlyFollow(body: ScheduledFollowInput): boolean {
  const account = getSession()?.accountId;
  if (!account) return false;
  const scopeHash = fingerprintValue([account, canonicalFollowScope(body)]);
  const state = getWorkbenchFollowReceipt(body.idempotency_key);
  return state?.scopeHash === scopeHash && state.state === "completed" && state.nexusToolVerified === true &&
    verifiedReadOnlyFollowProofs(body, scopeHash);
}

export async function recheckScheduledFollow(body: ScheduledFollowInput): Promise<boolean> {
  const account = getSession()?.accountId;
  if (!account) return false;
  const key = body.idempotency_key;
  const scopeHash = fingerprintValue([account, canonicalFollowScope(body)]);
  const state = getWorkbenchFollowReceipt(key);
  if (!state || state.scopeHash !== scopeHash || state.state === "not_dispatched" ||
    (state.state === "entered" && state.dispatchPhase !== "sending")) return false;
  const stored = readWorkbenchFollowRecovery(key, scopeHash);
  if (state.state === "completed" && hasFollowProofForEachTask(body, scopedFollowProofs(body, stored?.proofs ?? []))) return true;
  if (!stored?.userMessageId) return false;
  const snapshot = await readScheduledFollowConversation(account, body.project_id, body.conversation_id);
  const recovered = recoverWorkbenchNexusTurn(snapshot, stored.userMessageId);
  const found = attachFollowReport(body.tasks, recovered?.text ?? "", scopedFollowProofs(body, recovered?.receipts ?? []));
  if (!hasFollowProofForEachTask(body, found)) return false;
  return recoverWorkbenchFollowReceipt(key, scopeHash, stored.userMessageId, scopedFollowProofs(body, [...found, ...stored.proofs]));
}

const executorCheck = "Before continuing a listed step, verify its original executor or Workflow run through NexusDock. For a recorded command session, call session_observe with action=status and its exact session_id and node_id. A missing session after restart, an unlinked executor, or an unreadable state is unknown. If the executor is running, the step has an active owner, or the status is unknown, report the state and leave the step unchanged. Continue only when NexusDock confirms a terminal executor or confirms no active executor, and the step is still authorized.";

function followPrompt(body: OfficialTaskReference): string {
  return [
    "This scheduled NexusDock Follow authorizes continuing one specific AgentDock Task step.",
    "First call the selected NexusDock App's agentdock_context tool. Verify that the result identifies the requested node. Stop if the native App cannot confirm it.",
    "Then use NexusDock to read the official Task and its current checkpoint with these exact identifiers:",
    `Nexus project: ${body.nexus_project}`,
    `Node ID: ${body.node_id}`,
    `Task ID: ${body.task_id}`,
    `Step ID: ${body.step_id}`,
    "Verify all four identifiers and confirm this is the current authorized step before taking action.",
    "If the official record is unavailable, conflicts, has changed, or is already complete, report the condition and stop.",
    executorCheck,
    "Continue only this step and within its existing authorizations. Do not start other steps, change scope, approve a review, deploy, or bypass approvals.",
    "If the step needs review, deployment, or an approval, leave it for a human. Leave the result in AgentDock for the normal Final Review.",
  ].join("\n");
}

function sharedFollowPrompt(tasks: OfficialTaskReference[]): string {
  return [
    "This NexusDock Follow contains several separately authorized AgentDock Task checkpoints in one turn.",
    "Call the selected NexusDock App's agentdock_context tool once. For each entry, use NexusDock to verify its listed node, the official Task, its project, and its current pending Step before acting.",
    JSON.stringify(tasks),
    executorCheck,
    "Dispatch each approved step through NexusDock in its own authorized AgentDock project workspace. Let that workspace load its project files, instructions, and memory. Keep raw file contents, instructions, and memory out of this shared coordination chat.",
    "Continue only the listed pending step. If it is unavailable, has changed, is blocked, or needs approval or Final Review, leave it at its current checkpoint and report the reason for that task.",
    "Record progress on each official Task through NexusDock. Leave official acceptance to Final Review.",
    `Return only JSON with a tasks array. Include one object per listed Task with the same nexus_project, node_id, task_id and step_id, plus outcome. Allowed outcomes: ${followReportedOutcomes.join(", ")}. Use executor_unknown if the executor cannot be verified, and no_change if you only verified the checkpoint.`,
  ].join("\n");
}

function inspectionPrompt(tasks: TaskIdentity[]): string {
  return [
    "This is a read-only scheduled NexusDock inspection. It authorizes reading the selected tasks.",
    "Use the selected NexusDock App to call agentdock_context once. Then call task_manage with action=get for each exact node_id and task_id below.",
    JSON.stringify(tasks),
    "Report the official status, current checkpoint, and review status for each task as JSON. Use unknown for an unavailable record.",
    "Do not execute, resume, modify, close, approve, deploy, or add anything. Use no other app tools.",
  ].join("\n");
}

export type FollowResult = ReturnType<typeof result> & { nexus_tool_verified?: boolean };
type RunOptions = {
  stillEnabled?: () => boolean;
  onFinish?: (response: FollowResult, receipts: NativeReceipt[]) => void;
  external?: boolean;
  observeOnly?: boolean;
};

function createWorkbenchFollowRunner(logError: () => void) {
  const active = new Set<string>();
  function readResult(body: ResumeBody, scopeHash: string, receipt?: WorkbenchFollowReceipt): FollowResult {
    if (!receipt) return result(body, "not_dispatched", "no_receipt");
    if (receipt.scopeHash !== scopeHash) return result(body, "not_dispatched", "key_scope_mismatch");
    if (receipt.state === "entered") {
      if (receipt.dispatchPhase === "released") return result(body, "preflight_resumable");
      return active.has(body.idempotency_key) || receipt.dispatchPhase === "preflight"
        ? result(body, "in_progress") : result(body, "uncertain", "outcome_unknown");
    }
    const readOnly = receipt.state === "completed" && receipt.nexusToolVerified === true &&
      "tasks" in body && verifiedReadOnlyFollowProofs(body, scopeHash);
    const response = result(body, receipt.state, readOnly ? "verified_read_only" : "reason" in receipt ? receipt.reason : undefined);
    return receipt.state === "completed" && typeof receipt.nexusToolVerified === "boolean"
      ? { ...response, nexus_tool_verified: receipt.nexusToolVerified } : response;
  }

  return function runFollow(body: ResumeBody, options?: RunOptions): FollowResult {
    const { idempotency_key: key, status_only: statusOnly } = body;
    const accountId = getSession()?.accountId;
    if (!accountId) return result(body, "not_dispatched", "scope_mismatch");
    const canonicalScope = canonicalFollowScope(body);
    const scopeHash = fingerprintValue([accountId, canonicalScope]);
    const prior = getWorkbenchFollowReceipt(key);
    if (statusOnly) {
      if (!options?.observeOnly && prior?.scopeHash === scopeHash && prior.state === "entered" && prior.dispatchPhase === "preflight" && !active.has(key)) {
        // The fence makes an expired worker unable to start the provider request.
        releaseWorkbenchFollowPreflight(key, scopeHash, new Date(Date.now() - preflightLeaseMs).toISOString());
        return readResult(body, scopeHash, getWorkbenchFollowReceipt(key));
      }
      return readResult(body, scopeHash, prior);
    }
    if (prior && (prior.scopeHash !== scopeHash || prior.state !== "entered" || prior.dispatchPhase !== "released")) {
      return readResult(body, scopeHash, prior);
    }
    const conversationId = findVerifiedWorkbenchThread(accountId, body.project_id, body.conversation_id);
    if (!conversationId) return result(body, "not_dispatched", "scope_mismatch");
    if (options?.stillEnabled && !options.stillEnabled()) return result(body, "not_dispatched", "preflight_rejected");
    if (prior && workbenchConversationBusy(conversationId)) return readResult(body, scopeHash, prior);
    const owner = randomUUID();
    const inspection = "mode" in body;
    const external = options?.external && !inspection && "tasks" in body ? { accountId, scope: JSON.stringify(body) } : undefined;
    if (!enterWorkbenchFollow(key, scopeHash, owner, external)) return readResult(body, scopeHash, getWorkbenchFollowReceipt(key));
    if (workbenchConversationBusy(conversationId)) {
      finishWorkbenchFollow(key, { state: "not_dispatched", reason: "active_turn" }, owner);
      return result(body, "not_dispatched", "active_turn");
    }

    active.add(key);
    let dispatched = false;
    const prompt = inspection ? inspectionPrompt(canonicalTasks(body.tasks))
      : "tasks" in body ? sharedFollowPrompt(canonicalTasks(body.tasks)) : followPrompt(body);
    void runChat({
      conversationId, prompt, upstreamPrompt: workbenchNexusPrompt(prompt, true), useNexusDock: true,
      scheduledFollow: {
        projectId: body.project_id, upstreamId: body.conversation_id, onDispatch: (userMessageId) => {
          if ((options?.stillEnabled && !options.stillEnabled()) || !markWorkbenchFollowDispatch(key, owner, accountId, userMessageId)) {
            throw projectConflict("The Follow authorization changed before sending");
          }
          dispatched = true;
        },
      },
    }).then(({ result: turn, nexusToolVerified, nexusToolReceipts, nexusReadOnlyTurn }) => {
      const complete = turn.status === "finished_successfully" || turn.status === "done";
      const matched = scopedFollowProofs(body, nexusToolReceipts ?? []);
      const proofs = complete && !inspection && "tasks" in body ? attachFollowReport(body.tasks, turn.text, matched) : matched;
      const readOnly = complete && "tasks" in body && nexusReadOnlyTurn &&
        proofs.length === nexusToolReceipts?.filter(({ tool }) => tool === "task_manage").length && hasFollowProofForEachTask(body, proofs);
      const persisted = readOnly ? proofs.map((proof) => ({ ...proof, readOnlyTurn: true as const })) : proofs;
      finishWorkbenchFollow(key, complete && (!inspection || readOnly)
        ? { state: "completed", nexusToolVerified: nexusToolVerified === true }
        : { state: "uncertain", reason: "outcome_unknown" }, owner, persisted);
      options?.onFinish?.(readResult(body, scopeHash, getWorkbenchFollowReceipt(key)), persisted);
    }, () => {
      finishWorkbenchFollow(key, dispatched ? { state: "uncertain", reason: "outcome_unknown" }
        : { state: "not_dispatched", reason: "preflight_rejected" }, owner);
      options?.onFinish?.(readResult(body, scopeHash, getWorkbenchFollowReceipt(key)), []);
    })
      .catch(logError)
      .finally(() => active.delete(key));
    return result(body, "in_progress");
  };
}

export type WorkbenchFollowRunner = ReturnType<typeof createWorkbenchFollowRunner>;

export function registerWorkbenchFollowRoute(app: FastifyInstance, serviceToken?: string,
  privateIngress?: (request: IncomingMessage) => boolean): WorkbenchFollowRunner {
  const runFollow = createWorkbenchFollowRunner(() => app.log.error("Could not persist scheduled Follow outcome"));
  app.post(followResumePath, {
    bodyLimit: 4096,
    preHandler: async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!serviceToken || (privateIngress && !privateIngress(req.raw))) return reply.code(404).send({ error: "follow_unavailable" });
      if (req.headers.origin !== undefined || req.headers.cookie !== undefined || req.headers["sec-fetch-site"] !== undefined) {
        return reply.code(403).send({ error: "browser_request_rejected" });
      }
      if (req.url !== followResumePath || !tokenMatches(bearerToken(req.headers.authorization), [serviceToken])) {
        return reply.code(401).send({ error: "follow_auth_required" });
      }
    },
  }, async (req, reply) => {
    const parsed = requestBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    return runFollow(parsed.data, { external: true });
  });
  return runFollow;
}

export function servePrivateWorkbenchFollow(app: FastifyInstance, port: number) {
  const privateRequests = new WeakSet<IncomingMessage>();
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, response) => {
    if (request.method !== "POST" || request.url !== followResumePath) {
      response.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    privateRequests.add(request);
    app.routing(request, response);
  });
  app.addHook("onReady", () => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  }));
  app.addHook("onClose", () => new Promise<void>((resolve, reject) => {
    if (!server.listening) { resolve(); return; }
    server.close((error) => error ? reject(error) : resolve());
  }));
  return (request: IncomingMessage) => privateRequests.has(request);
}
