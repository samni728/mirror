import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";

const temp = mkdtempSync(path.join(tmpdir(), "mirror-live-task-sync-"));
const file = path.join(temp, "nexus.json");
process.env.MIRROR_DATA_DIR = path.join(temp, "db");
delete process.env.MIRROR_WORKBENCH_ONLY;
process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE = file;
const { createWorkbenchProject, createWorkbenchThread, saveWorkbenchBoardTask } = await import("../dist/store.js");
const live = await import("../dist/workbench-nexus-task-sync.js");
const { registerBoardNexusEvidence } = await import("../dist/project-board-nexus-evidence.js");
const account = "live-official-account";
const project = createWorkbenchProject(account, { name: "Board", model: "auto", folder: "", instructions: "", memory: "" });
const target = { projectId: project.id, nodeId: "node_fixture", taskId: "tsk_abcd0123abcd0123", nexusProject: "nexusdock" };
const route = `/api/workbench/board/projects/${project.id}/live`;
const config = { url: "https://fixture.nexus.example/mcp", token: "fixture_mcp_secret", accountId: account, targets: [target] };
const upstreamAt = "2026-12-03T10:30:02.482638Z";
const official = (patch = {}) => ({
  id: target.taskId, project: target.nexusProject, title: "Verified migration", status: "active", phase: "execute", updated_at: upstreamAt,
  steps: [{ id: "plan", phase: "execute", status: "completed" }, { id: "follow", phase: "execute", status: "in_progress" }],
  events: [{ type: "checkpoint", summary: "raw official notes must stay private" }], ...patch,
});

function writeConfig(value = config) { writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); }

function installMcp(task, events = [], scopedTarget = target) {
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    assert.equal(String(url), config.url);
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.get("authorization"), `Bearer ${config.token}`);
    const rpc = JSON.parse(request.body);
    events.push(rpc);
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = rpc.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} } }
      : { structuredContent: { action: "get", task: task() } };
    if (rpc.method !== "initialize") assert.deepEqual(rpc.params, { name: "task_manage",
      arguments: { action: "get", node_id: scopedTarget.nodeId, task_id: scopedTarget.taskId } });
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  };
  return () => { globalThis.fetch = saved; };
}

let currentAccount = account;
let schedulerHold;
const app = Fastify();
live.registerLiveNexusBoard(app, () => currentAccount, () => schedulerHold);
registerBoardNexusEvidence(app, () => currentAccount);
test.after(async () => { await app.close(); rmSync(temp, { recursive: true, force: true }); });
const get = async () => (await app.inject({ url: route })).json();
const update = (enabled) => app.inject({ method: "PATCH", url: `${route}/${target.taskId}`, payload: { enabled } });

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    const snapshot = await get();
    if (predicate(snapshot)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for official task evidence");
}

test.describe("server / live Workbench Nexus task evidence", () => {
  test("finds unassigned official tasks and attaches an exact node and task to a local project", async () => {
    const inventory = path.join(temp, "inventory.json");
    const originalEvidence = process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE;
    const nodeId = "node_" + "a".repeat(32);
    const otherNode = "node_" + "b".repeat(32);
    const taskId = target.taskId;
    const reviewed = { id: "tsk_1414141414141414", title: "Already registered", status: "completed",
      completedSteps: 1, totalSteps: 1, review: "pass", observedAt: upstreamAt };
    const task = { id: taskId, title: "Blocked outside the project board", status: "blocked",
      completedSteps: 2, totalSteps: 4, review: "unknown", observedAt: upstreamAt, stepTitle: "Confirm owner" };
    const awaiting = { ...task, id: "tsk_1515151515151515", title: "Awaiting review outside the project board",
      status: "active", phase: "execute", completedSteps: 4 };
    const source = (id, name, tasks) => ({ nodeId: id, name, observedAt: upstreamAt, state: "read", limitReached: true, tasks });
    writeFileSync(inventory, JSON.stringify([
      { accountId: account, projectId: project.id, tasks: [{ ...reviewed, nodeId }] },
      { accountId: account, projectId: null, sources: [source(nodeId, "Mac fixture", [task, reviewed, awaiting]), source(otherNode, "Linux fixture", [{ ...task, title: "Different task on another node" }])] },
      { accountId: "other-inventory-account", projectId: null, sources: [source(otherNode, "Other account", [{ ...task, title: "Outside account" }])] },
    ]), { mode: 0o600 });
    const overview = "/api/workbench/board/official";
    process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE = inventory;
    try {
      const initial = (await app.inject({ url: overview })).json();
      assert.deepEqual(initial.unassigned.map(({ nodeId, taskId }) => [nodeId, taskId]), [[nodeId, taskId], [nodeId, awaiting.id], [otherNode, taskId]]);
      assert.equal(initial.unassigned[0].stepTitle, "Confirm owner");
      assert.equal(initial.unassigned[1].phase, "review");
      assert.equal(initial.unassigned[1].observedAt, upstreamAt);
      assert.equal(initial.tasks.length, 1);
      assert.equal(initial.inventorySources.length, 2);
      assert(!JSON.stringify(initial).includes("Outside account"));
      const assign = (payload) => app.inject({ method: "POST", url: overview + "/assign", payload });
      assert.equal((await assign({ nodeId, taskId: task.id, projectId: "d1000000-0000-4000-8000-000000000001" })).statusCode, 404);
      const payload = { nodeId, taskId, projectId: project.id };
      const saves = await Promise.all([assign(payload), assign(payload)]);
      assert(saves.every(({ statusCode }) => statusCode === 200));
      assert.deepEqual(saves[0].json(), saves[1].json());
      const assignedReview = await assign({ nodeId, taskId: awaiting.id, projectId: project.id });
      assert.equal(assignedReview.statusCode, 200);
      assert.equal(assignedReview.json().state, "review");
      const final = (await app.inject({ url: overview })).json();
      assert.deepEqual(final.unassigned.map(x => x.nodeId), [otherNode]);
      const pendingReview = final.tasks.find(x => x.taskId === awaiting.id);
      assert.equal(pendingReview.phase, "review");
      assert.equal(pendingReview.available, false);
      const linked = final.tasks.find(x => x.taskId === taskId);
      assert.equal(linked.localTaskId, saves[0].json().id);
      assert.equal(linked.projectId, project.id);
      assert.equal(linked.available, false);
      assert.equal(linked.officialProjectVerified, false);
      assert.equal(linked.enabled, false);
      assert.equal(linked.status, "blocked");
      assert.deepEqual(live.listLiveNexusTasks(account), []);
      currentAccount = "outside-account";
      assert.equal((await assign(payload)).statusCode, 404);
    } finally {
      currentAccount = account;
      if (originalEvidence === undefined) delete process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE;
      else process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE = originalEvidence;
    }
  });
  test("a task without a NexusDock project can be freshly read under its configured node and task IDs", async () => {
    const { nexusProject, ...readOnlyTarget } = target;
    writeConfig({ ...config, targets: [readOnlyTarget] });
    const restore = installMcp(() => official({ project: null, title: "Verified legacy task" }));
    const stop = live.startNexusTaskSync(() => account);
    try {
      assert.equal((await get()).configured, true);
      const state = await waitFor(({ tasks }) => tasks[0]?.available === true);
      assert.equal(state.tasks[0].title, "Verified legacy task");
      assert.equal(state.tasks[0].officialProjectVerified, false);
      const overview = (await app.inject({ url: "/api/workbench/board/official" })).json();
      assert.equal(overview.tasks[0].followBlockedBy, "project_unverified");
      assert.deepEqual(live.listLiveNexusTasks(account), []);
      assert.equal((await update(true)).statusCode, 409);
    } finally {
      stop();
      restore();
      writeConfig();
    }
  });

  test("preserves project task history and conversation links on the matching node", async () => {
    const board = createWorkbenchProject(account, { name: "Replicated tasks", model: "auto", folder: "", instructions: "", memory: "" });
    const original = createWorkbenchThread(account, board.id, "Original device conversation");
    const replica = createWorkbenchThread(account, board.id, "Other device conversation");
    const replicaNode = "node_replica";
    const evidenceFile = path.join(temp, "node-scoped-history.json");
    const oldEvidenceFile = process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE;
    const scopedTarget = { ...target, projectId: board.id, taskId: "tsk_abcd00330033abcd" };
    const history = { id: scopedTarget.taskId, title: "Old task", status: "blocked", review: "unknown",
      completedSteps: 0, totalSteps: 2, observedAt: upstreamAt };
    const saveHistory = (tasks) => writeFileSync(evidenceFile, JSON.stringify([{ accountId: account, projectId: board.id, tasks }]), { mode: 0o600 });
    const readBoard = async () => (await app.inject({ url: "/api/workbench/board/official" })).json().tasks
      .filter(({ projectId }) => projectId === board.id);
    process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE = evidenceFile;
    writeConfig({ ...config, targets: [scopedTarget] });
    const restore = installMcp(() => official({ id: scopedTarget.taskId }), [], scopedTarget);
    try {
      saveHistory([
        { ...history, nodeId: target.nodeId, threadId: original.id },
        { ...history, nodeId: replicaNode, threadId: replica.id },
      ]);
      const response = await app.inject({ method: "POST", url: `/api/workbench/board/projects/${board.id}/live/refresh` });
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual((await readBoard()).map(({ nodeId, threadId, status }) => [nodeId, threadId, status]), [
        [target.nodeId, original.id, "active"],
        [replicaNode, replica.id, "blocked"],
      ]);

      saveHistory([{ ...history, threadId: original.id }, { ...history, nodeId: replicaNode, threadId: replica.id }]);
      const ambiguous = await readBoard();
      assert.equal(ambiguous.find(({ nodeId }) => nodeId === target.nodeId).threadId, null);
      assert.equal(ambiguous.find(({ nodeId }) => nodeId === replicaNode).threadId, replica.id);

      saveHistory([{ ...history, threadId: original.id }]);
      assert.deepEqual((await readBoard()).map(({ nodeId, threadId }) => [nodeId, threadId]), [[target.nodeId, original.id]]);
    } finally {
      restore();
      writeConfig();
      if (oldEvidenceFile === undefined) delete process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE;
      else process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE = oldEvidenceFile;
    }
  });

  test("a private scoped configuration reads and stores only the official task projection", async () => {
    writeConfig();
    chmodSync(file, 0o644);
    const off = await app.inject({ url: route });
    assert.equal(off.statusCode, 200, off.body);
    assert.deepEqual(off.json(), { source: "nexusdock_live", configured: false, tasks: [] });
    chmodSync(file, 0o600);
    writeConfig({ ...config, url: "http://fixture.nexus.example/mcp" });
    assert.equal((await get()).configured, false);
    writeConfig();
    assert.deepEqual(await get(), { source: "nexusdock_live", configured: true, tasks: [] });

    const requests = [];
    const restore = installMcp(official, requests);
    try {
      const refreshed = await app.inject({ method: "POST", url: `${route}/refresh` });
      assert.equal(refreshed.statusCode, 200, refreshed.body);
      const task = refreshed.json().tasks[0];
      assert.equal(task.enabled, false);
      assert.equal(task.officialProjectVerified, true);
      assert.equal(task.stepId, "follow");
      assert.equal(task.stepStatus, "in_progress");
      assert.equal(task.checkpointVersion, upstreamAt);
      assert.equal(task.progress, 50);
      assert.equal(task.review, "unknown");
      const throttled = await app.inject({ method: "POST", url: `${route}/refresh` });
      assert.equal(throttled.statusCode, 429);
      assert.ok(Number(throttled.headers["retry-after"]) > 0);
      assert.deepEqual(requests.map(({ method }) => method), ["initialize", "notifications/initialized", "tools/call"]);
      assert.doesNotMatch(JSON.stringify(refreshed.json()), /notes must stay private|fixture_mcp_secret/);
      assert.equal((await update(true)).json().enabled, true);
      assert.equal(live.listLiveNexusTasks(account)[0].enabled, true);
      const thread = createWorkbenchThread(account, project.id, "Original Project Thread");
      writeConfig({ ...config, targets: [{ ...target, threadId: thread.id }] });
      const overview = "/api/workbench/board/official";
      assert.equal((await app.inject({ url: overview })).json().tasks[0].threadId, thread.id);
      const plan = saveWorkbenchBoardTask(account, { projectId: project.id, fields: {
        title: "Migration date", state: "planned", progress: 0, dueDate: "2026-12-04", threadId: thread.id,
      } });
      writeConfig({ ...config, targets: [{ ...target, localTaskId: plan.id }] });
      const [linked] = (await app.inject({ url: overview })).json().tasks;
      assert.deepEqual([linked.localTaskId, linked.threadId, linked.dueDate], [plan.id, thread.id, "2026-12-04"]);
      const setSelection = (enabled, tasks) => app.inject({ method: "PATCH", url: overview + "/follow", payload: { enabled, tasks } });
      const targetRef = { projectId: project.id, taskId: target.taskId };
      assert.equal((await setSelection(false, [targetRef, { ...targetRef, taskId: "tsk_0000000000000000" }])).statusCode, 404);
      assert.equal((await get()).tasks[0].enabled, true);
      assert.equal((await setSelection(false, [targetRef])).statusCode, 204);
      assert.equal((await get()).tasks[0].enabled, false);
      schedulerHold = "coordination_unverified";
      const blocked = await setSelection(true, [targetRef]);
      assert.equal(blocked.statusCode, 409);
      assert.equal(blocked.json().reason, "coordination_unverified");
      const blockedSingle = await update(true);
      assert.equal(blockedSingle.statusCode, 409);
      assert.equal(blockedSingle.json().reason, blocked.json().reason);
      assert.equal((await get()).tasks[0].enabled, false);
      schedulerHold = undefined;
      assert.equal((await setSelection(true, [targetRef])).statusCode, 204);
      schedulerHold = "receipt_review";
      assert.equal((await update(false)).json().enabled, false);
      schedulerHold = undefined;
      assert.equal((await setSelection(true, [targetRef])).statusCode, 204);
      writeConfig({ ...config, url: "https://different.nexus.example/mcp" });
      assert.deepEqual((await get()).tasks, []);
      assert.deepEqual(live.listLiveNexusTasks(account), []);
      writeConfig();
      currentAccount = "another-account";
      assert.equal((await app.inject({ url: route })).statusCode, 404);
      assert.equal((await update(false)).statusCode, 404);
    } finally {
      schedulerHold = undefined;
      currentAccount = account;
      restore();
    }
  });

  test("one task and a batch both refuse approval on the current official step", async () => {
    writeConfig();
    const stored = (await get()).tasks[0];
    const updatedAt = "2026-12-03T10:30:03Z";
    const restore = installMcp(() => official({ updated_at: updatedAt, steps: [
      ...official().steps.slice(0, 1), { ...official().steps[1], approval_required: true },
    ] }));
    const stop = live.startNexusTaskSync(() => account);
    try {
      const snapshot = await waitFor(({ tasks }) => tasks[0]?.checkpointVersion === updatedAt);
      assert.equal(snapshot.tasks[0].requiresApproval, true);
      const reply = await update(true);
      assert.equal(reply.statusCode, 409);
      assert.equal(reply.json().reason, "approval_required");
      const batch = await app.inject({ method: "PATCH", url: "/api/workbench/board/official/follow",
        payload: { enabled: true, tasks: [{ projectId: project.id, taskId: target.taskId }] } });
      assert.equal(batch.statusCode, 409);
      assert.equal(batch.json().reason, "approval_required");
      assert.equal((await get()).tasks[0].enabled, stored?.enabled ?? false);
    } finally {
      stop();
      restore();
    }
  });

  test("a failed checkpoint refresh retains evidence and holds scheduling until an authoritative task returns", async () => {
    let next = official({ id: "tsk_0000000000000000", title: "Wrong task" });
    const restore = installMcp(() => next);
    const poll = () => live.startNexusTaskSync(() => account);
    try {
      const stop = poll();
      const stale = await waitFor(({ tasks }) => tasks[0]?.available === false);
      stop();
      assert.equal(stale.tasks[0].title, "Verified migration");
      assert.equal(stale.tasks[0].enabled, true);
      assert.deepEqual(live.listLiveNexusTasks(account), []);

      next = official({ project: undefined, status: "completed", final_review: undefined, updated_at: "2026-12-03T10:30:04Z" });
      const stopLegacy = poll();
      const legacy = await waitFor(({ tasks }) => tasks[0]?.officialProjectVerified === false);
      stopLegacy();
      assert.notEqual(legacy.tasks[0].status, "completed");
      assert.deepEqual(live.listLiveNexusTasks(account), []);
      assert.equal((await update(false)).json().enabled, false);
      assert.equal((await update(true)).statusCode, 409);

      next = official({ status: "completed", phase: "closeout", updated_at: "2026-12-03T10:30:05Z", final_review: { status: "pass" },
        steps: [{ id: "plan", status: "completed" }, { id: "follow", status: "completed" }] });
      const stopComplete = poll();
      const completed = await waitFor(({ tasks }) => tasks[0]?.status === "completed");
      stopComplete();
      assert.equal(completed.tasks[0].review, "pass");
      assert.equal(completed.tasks[0].progress, 100);
      assert.equal(completed.tasks[0].stepId, null);
    } finally {
      restore();
    }
  });

  test("OAuth rotation feeds the task read and an unverifiable refresh pauses the existing observation", async () => {
    const oauthSessionFile = path.join(temp, "grant.json");
    const { token, ...base } = config;
    const initial = { url: config.url, accountId: account, clientId: "mirror-fixture", accessToken: "old-access",
      refreshToken: "first-refresh", expiresAt: Date.now() - 1_000 };
    writeFileSync(oauthSessionFile, JSON.stringify(initial), { mode: 0o600 });
    writeConfig({ ...base, oauthSessionFile });
    const mcpRequests = [];
    const restore = installMcp(() => official(), mcpRequests);
    const mockedMcp = globalThis.fetch;
    let exchanges = 0;
    globalThis.fetch = async (url, request) => {
      if (String(url) !== "https://fixture.nexus.example/oauth/token") return mockedMcp(url, request);
      exchanges++;
      if (exchanges > 1) throw new Error("upstream disconnected");
      return Response.json({ access_token: token, refresh_token: "second-refresh", expires_in: 3600, token_type: "Bearer", scope: "mcp" });
    };
    let stop;
    try {
      stop = live.startNexusTaskSync(() => account);
      const ready = await waitFor(({ tasks }) => tasks[0]?.available === true);
      assert.equal(ready.tasks[0].officialProjectVerified, true);
      assert.equal(exchanges, 1);
      assert.equal(mcpRequests.at(-1).params.name, "task_manage");
      assert.equal((await update(true)).statusCode, 200);
      stop();

      writeFileSync(oauthSessionFile, JSON.stringify({ ...initial, refreshToken: "second-refresh" }));
      stop = live.startNexusTaskSync(() => account);
      await waitFor(() => exchanges === 2);
      const held = await waitFor(({ tasks }) => tasks[0]?.available === false);
      assert.equal(held.tasks[0].enabled, true);
      assert.deepEqual(live.listLiveNexusTasks(account), []);
      assert.equal((await app.inject({ url: "/api/workbench/board/official" })).json().authorization, "authorization_required");
    } finally {
      stop?.();
      restore();
      writeConfig();
    }
  });

  test("the last AgentDock checkpoint moves an active task to review before official closeout", async () => {
    const updatedAt = "2026-12-03T10:30:06Z";
    const restore = installMcp(() => official({ updated_at: updatedAt, steps: [
      { id: "plan", phase: "execute", status: "completed" },
      { id: "follow", phase: "execute", status: "completed" },
    ] }));
    const stop = live.startNexusTaskSync(() => account);
    try {
      await waitFor(({ tasks }) => tasks[0]?.updatedAt === updatedAt);
      const board = (await app.inject({ url: "/api/workbench/board/official" })).json();
      const task = board.tasks.find(({ taskId }) => taskId === target.taskId);
      assert.equal(task.status, "active");
      assert.equal(task.phase, "review");
      assert.equal(task.progress, 100);
      assert.equal(task.stepId, null);
      assert.equal(task.review, "unknown");
      assert.equal((await update(true)).json().reason, "checkpoint_unavailable");
    } finally {
      stop();
      restore();
    }
  });
});
