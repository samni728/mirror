import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { runChat, workbenchConversationBusy } from "./chat-service.js";
import { bearerToken, configuredApiKeys, tokenMatches } from "./security.js";
import {
  enterWorkbenchFollow, findVerifiedWorkbenchThread, fingerprintValue, finishWorkbenchFollow, getSession,
  getWorkbenchFollowReceipt, markWorkbenchFollowDispatch, releaseWorkbenchFollowPreflight, type WorkbenchFollowReceipt,
} from "./store.js";
import { workbenchNexusPrompt } from "./workbench-native.js";
import { nativeProjectId, projectConflict } from "./workbench-project.js";

export const followResumePath = "/api/workbench/follows/resume";
const preflightLeaseMs = 120_000;
const officialId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const requestBody = z.object({
  idempotency_key: z.string().regex(/^[a-f0-9]{64}$/),
  project_id: z.string().regex(nativeProjectId),
  conversation_id: z.string().uuid(),
  nexus_project: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  node_id: officialId,
  task_id: officialId,
  step_id: officialId,
  status_only: z.boolean().default(false),
}).strict();

export function loadWorkbenchFollowToken(workbenchOnly: boolean): string | undefined {
  const file = process.env.MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE;
  if (!workbenchOnly || !file) return;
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
type Reason = "scope_mismatch" | "key_scope_mismatch" | "no_receipt" | "active_turn" | "preflight_rejected" | "outcome_unknown";
type State = "completed" | "in_progress" | "uncertain" | "not_dispatched" | "preflight_resumable";

function result(body: ResumeBody, state: State, reason?: Reason) {
  return {
    state,
    project_id: body.project_id,
    conversation_id: body.conversation_id,
    receipt_id: body.idempotency_key,
    ...(reason ? { reason } : {}),
  };
}

function followPrompt(body: ResumeBody): string {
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
    "Continue only this step and within its existing authorizations. Do not start other steps, change scope, approve a review, deploy, or bypass approvals.",
    "If the step needs review, deployment, or an approval, leave it for a human. Leave the result in AgentDock for the normal Final Review.",
  ].join("\n");
}

export function registerWorkbenchFollowRoute(app: FastifyInstance, serviceToken?: string): void {
  const active = new Set<string>();
  function readResult(body: ResumeBody, scopeHash: string, receipt?: WorkbenchFollowReceipt) {
    if (!receipt) return result(body, "not_dispatched", "no_receipt");
    if (receipt.scopeHash !== scopeHash) return result(body, "not_dispatched", "key_scope_mismatch");
    if (receipt.state === "entered") {
      if (receipt.dispatchPhase === "released") return result(body, "preflight_resumable");
      return active.has(body.idempotency_key) || receipt.dispatchPhase === "preflight"
        ? result(body, "in_progress") : result(body, "uncertain", "outcome_unknown");
    }
    const response = result(body, receipt.state, "reason" in receipt ? receipt.reason : undefined);
    return receipt.state === "completed" && typeof receipt.nexusToolVerified === "boolean"
      ? { ...response, nexus_tool_verified: receipt.nexusToolVerified } : response;
  }

  app.post(followResumePath, {
    bodyLimit: 4096,
    preHandler: async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!serviceToken) return reply.code(404).send({ error: "follow_unavailable" });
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
    const body = parsed.data;
    const { idempotency_key: key, status_only: statusOnly, ...scope } = body;
    const accountId = getSession()?.accountId;
    if (!accountId) return result(body, "not_dispatched", "scope_mismatch");
    const scopeHash = fingerprintValue([accountId, scope]);
    const prior = getWorkbenchFollowReceipt(key);
    if (statusOnly) {
      if (prior?.scopeHash === scopeHash && prior.state === "entered" && prior.dispatchPhase === "preflight" && !active.has(key)) {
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
    if (prior && workbenchConversationBusy(conversationId)) return readResult(body, scopeHash, prior);
    const owner = randomUUID();
    if (!enterWorkbenchFollow(key, scopeHash, owner)) return readResult(body, scopeHash, getWorkbenchFollowReceipt(key));
    if (workbenchConversationBusy(conversationId)) {
      finishWorkbenchFollow(key, { state: "not_dispatched", reason: "active_turn" }, owner);
      return result(body, "not_dispatched", "active_turn");
    }

    active.add(key);
    let dispatched = false;
    const prompt = followPrompt(body);
    void runChat({
      conversationId, prompt, upstreamPrompt: workbenchNexusPrompt(prompt, true), useNexusDock: true,
      scheduledFollow: {
        projectId: body.project_id, upstreamId: body.conversation_id, onDispatch: () => {
          if (!markWorkbenchFollowDispatch(key, owner, accountId)) throw projectConflict("The Follow authorization changed before sending");
          dispatched = true;
        },
      },
    }).then(({ result: turn, nexusToolVerified }) => {
      finishWorkbenchFollow(key, turn.status === "finished_successfully" || turn.status === "done"
        ? { state: "completed", nexusToolVerified: nexusToolVerified === true }
        : { state: "uncertain", reason: "outcome_unknown" }, owner);
    }, () => finishWorkbenchFollow(key, dispatched
      ? { state: "uncertain", reason: "outcome_unknown" }
      : { state: "not_dispatched", reason: "preflight_rejected" }, owner))
      .catch(() => req.log.error("Could not persist scheduled Follow outcome"))
      .finally(() => active.delete(key));
    return result(body, "in_progress");
  });
}
