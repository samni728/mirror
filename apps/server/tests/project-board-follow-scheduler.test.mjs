import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";

const data = await mkdtemp(path.join(tmpdir(), "mirror-board-follow-"));
process.env.MIRROR_DATA_DIR = data;
const { selectBoardFollowTasks, registerBoardFollowScheduler } = await import("../dist/project-board-follow-scheduler.js");
const { readWorkbenchNexusReceipts, workbenchNexusReceipts } = await import("../dist/workbench-native.js");
const store = await import("../dist/store.js");

test.describe("Mirror board follow scheduling", () => {
  test("selects at most six fresh, explicitly enabled and officially verified checkpoints", () => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    const task = (id, extra = {}) => ({
      projectId: "local-project", nodeId: "node_123", taskId: id, nexusProject: "nexusdock",
      title: id, status: "active", phase: "execute", stepId: "work-1", stepStatus: "in_progress",
      checkpointVersion: "version-1", enabled: true, observedAt: new Date(now - 1_000).toISOString(),
      officialProjectVerified: true, ...extra,
    });
    const tasks = [task("disabled", { enabled: false }), task("review", { phase: "final_review" }),
      task("unverified", { officialProjectVerified: false }), task("stale", { observedAt: new Date(now - 130_000).toISOString() }),
      task("closed", { status: "completed" }), ...Array.from({ length: 8 }, (_, i) => task(`task-${i}`))];
    const eligible = selectBoardFollowTasks(tasks, now, (candidate) => candidate.taskId === "task-0");
    assert.deepEqual(eligible.map(({ taskId }) => taskId), Array.from({ length: 6 }, (_, i) => `task-${i + 1}`));
  });

  test("hourly follow skips checkpoints with progress in the past hour", () => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    const task = (id, checkpointAt) => ({
      projectId: "local-project", nodeId: "node_123", taskId: id, nexusProject: "nexusdock",
      status: "active", phase: "execute", stepId: "work-1", stepStatus: "in_progress",
      checkpointVersion: id, enabled: true, observedAt: new Date(now - 1_000).toISOString(),
      officialProjectVerified: true, checkpointAt,
    });
    const eligible = selectBoardFollowTasks([
      task("fresh-progress", "2026-12-03T11:59:00.000Z"),
      task("unchanged", "2026-12-03T11:00:00.000Z"),
      task("unknown-time", undefined),
    ], now, () => false, 3_600_000);
    assert.deepEqual(eligible.map(({ taskId }) => taskId), ["unchanged"]);
  });

  test("keeps two task-specific tool replies separate in the shared turn", () => {
    const turn_id = "turn-1";
    const link = "link_" + "a".repeat(32);
    const source = "asdk_app_" + "b".repeat(32);
    const done = "finished_successfully";
    const nodes = ["task-one", "task-two"].flatMap((id, i) => [
      { message: { id: `call-${i}`, author: { role: "assistant" }, recipient: "api_tool.call_tool", status: done,
        metadata: { turn_id }, content: { content_type: "code", text: JSON.stringify({ path: `/nexusdock/${link}/task_manage`, args: { node_id: `node-${i}`, task_id: id, action: "get" } }) } } },
      { parent: `call-${i}`, message: { id: `result-${i}`, author: { role: "tool", name: "api_tool.call_tool" }, status: done,
        metadata: { turn_id, invoked_resource: { app_name: "nexusdock", resource_uri: `/${source}/${link}/task_manage` } } } },
    ]);
    const receipts = readWorkbenchNexusReceipts(workbenchNexusReceipts([
      { message: { id: "user", author: { role: "user" }, status: done } }, ...nodes,
      { message: { id: "assistant", author: { role: "assistant" }, status: done } },
    ]));
    assert.deepEqual(receipts, [
      { tool: "task_manage", callId: "call-0", resultId: "result-0", taskId: "task-one", nodeId: "node-0", action: "get" },
      { tool: "task_manage", callId: "call-1", resultId: "result-1", taskId: "task-two", nodeId: "node-1", action: "get" },
    ]);
  });

  test("records one two-task batch, exposes separate receipts, and does not repeat the checkpoint", async (t) => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now });
    const account = "owner-scheduler-fixture";
    store.saveVerifiedSession("fixture-session", account);
    const upstreamProjectId = "g-p-" + "a".repeat(32);
    const conversation = "11111111-2222-4333-8444-555555555555";
    const project = store.createWorkbenchProject(account, { name: "Shared Task", model: "auto", instructions: "", memory: "", folder: "", upstreamProjectId });
    const thread = store.createWorkbenchThread(account, project.id, "Shared Task Thread");
    const { conversationId } = store.getWorkbenchThread(account, thread.id);
    store.updateConversation({ ...store.getConversation(conversationId), conversationId: conversation, initialized: true });
    store.setWorkbenchVerifiedProject(conversationId, upstreamProjectId);

    const url = "https://nexus.example/mcp";
    const targets = ["tsk_1234000000000001", "tsk_1234000000000002"].map((taskId, index) => ({
      projectId: project.id, nodeId: `node_fixture${index}`, taskId, nexusProject: "nexusdock",
    }));
    const observedAt = new Date(now).toISOString();
    for (const target of targets) {
      const scope = { ...target, endpointFingerprint: store.fingerprintValue(url) };
      assert.equal(store.storeLiveNexusTask(account, scope, {
        title: target.taskId, status: "active", phase: "execute", stepId: "observe", stepStatus: "in_progress",
        checkpointVersion: observedAt, checkpointAt: new Date(now - 61_000).toISOString(), officialProjectVerified: true, completedSteps: 0, totalSteps: 1, progress: 0, review: "not_started",
        observedAt, updatedAt: observedAt,
      }, "version-1"), true);
      assert.equal(store.setLiveNexusTaskFollow(account, scope, true).enabled, true);
    }
    process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE = path.join(data, "nexus.json");
    process.env.MIRROR_BOARD_FOLLOW_CONFIG_FILE = path.join(data, "follow.json");
    await writeFile(process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE, JSON.stringify({ url, token: "fixture-token", accountId: account, targets }), { mode: 0o600 });
    await writeFile(process.env.MIRROR_BOARD_FOLLOW_CONFIG_FILE, JSON.stringify({ accountId: account, projectId: upstreamProjectId, conversationId: conversation, intervalSeconds: 60 }), { mode: 0o600 });

    const app = Fastify();
    const sends = [];
    registerBoardFollowScheduler(app, (body, options) => {
      assert.equal(body.status_only, false);
      assert.equal(options.stillEnabled(), true);
      const response = { state: "in_progress", receipt_id: body.idempotency_key, project_id: body.project_id, conversation_id: body.conversation_id };
      sends.push({ body, finish: options.onFinish, response });
      return response;
    }, () => account);
    try {
      await app.ready();
      t.mock.timers.tick(10_000);
      assert.equal(sends.length, 1);
      const [{ body, finish, response }] = sends;
      assert.equal(body.conversation_id, conversation);
      assert.deepEqual(body.tasks.map(({ task_id }) => task_id), targets.map(({ taskId }) => taskId));
      finish({ ...response, state: "completed", nexus_tool_verified: true }, targets.map(({ taskId, nodeId }, index) => ({
        tool: "task_manage", taskId, nodeId, action: "get", callId: `call-${index}`, resultId: `result-${index}`,
      })));
      t.mock.timers.tick(61_000);
      assert.equal(sends.length, 1);
      const result = await app.inject({ url: "/api/workbench/board/follow-status" });
      const receipts = result.json().tasks;
      assert.equal(receipts.length, 2);
      assert.ok(receipts.every((task) => task.batchId === body.idempotency_key && task.state === "completed"));
      assert.deepEqual(receipts.map((task) => task.receipts[0].resultId).sort(), ["result-0", "result-1"]);
      store.setWorkbenchVerifiedProject(conversationId, null);
      const withoutThread = await app.inject({ url: "/api/workbench/board/follow-status" });
      assert.equal(withoutThread.json().holdReason, "coordination_unverified");
      assert.equal(withoutThread.json().tasks.length, 2);
    } finally { await app.close(); t.mock.timers.reset(); }
  });
});
