import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";

const data = await mkdtemp(path.join(tmpdir(), "mirror-board-follow-"));
process.env.MIRROR_DATA_DIR = data;
const { selectBoardFollowTasks, registerBoardFollowScheduler } = await import("../dist/project-board-follow-scheduler.js");
const { isVerifiedReadOnlyNexusTurn, readWorkbenchNexusReceipts, workbenchNexusReceipts, workbenchNexusTurnReceipts,
  recoverWorkbenchNexusTurn } = await import("../dist/workbench-native.js");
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

  test("recovers only the completed turn with the recorded upstream user message ID", () => {
    const done = "finished_successfully";
    const link = "link_" + "a".repeat(32);
    const app = "asdk_app_" + "b".repeat(32);
    const nodes = (suffix, parent) => {
      const entry = (id, ancestor, message) => [id + suffix, { parent: ancestor, message: { id: id + suffix, status: done, ...message } }];
      const turn_id = "turn-" + suffix;
      return [
        entry("user", parent, { author: { role: "user" } }),
        entry("call", "user" + suffix, { author: { role: "assistant" }, recipient: "api_tool.call_tool", metadata: { turn_id },
          content: { content_type: "code", text: JSON.stringify({ path: `/nexusdock/${link}/task_manage`,
            args: { node_id: "node", task_id: "task-" + suffix, action: "get" } }) } }),
        entry("result", "call" + suffix, { author: { role: "tool", name: "api_tool.call_tool" },
          metadata: { turn_id, invoked_resource: { app_name: "nexusdock", resource_uri: `/${app}/${link}/task_manage` } } }),
        entry("reply", "result" + suffix, { author: { role: "assistant" }, recipient: "all", end_turn: true,
          content: { content_type: "text", parts: ["done"] } }),
      ];
    };
    const snapshot = { current_node: "reply2", mapping: Object.fromEntries([...nodes("1", null), ...nodes("2", "reply1")]) };
    const { receipts, text } = recoverWorkbenchNexusTurn(snapshot, "user1");
    assert.deepEqual(receipts.map(({ taskId, resultId }) => ({ taskId, resultId })), [{ taskId: "task-1", resultId: "result1" }]);
    assert.equal(text, "done");
    assert.equal(recoverWorkbenchNexusTurn(snapshot, "wrong"), undefined);
    assert.equal(recoverWorkbenchNexusTurn({ ...snapshot, current_node: "result1" }, "user1"), undefined);
  });

  test("requires the entire native turn to consist of paired reads before it can be repeated", () => {
    const bridge = "api_tool.call_tool";
    const resource = "/asdk_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/link_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/task_manage";
    const entry = (id, parent, children, role, fields = {}) => ({
      parent, children, message: { id, author: { role, ...(role === "tool" ? { name: bridge } : {}) },
        status: "finished_successfully", recipient: "all", ...fields },
    });
    const snapshot = { current_node: "reply", mapping: {
      user: entry("user", null, ["call"], "user"),
      call: entry("call", "user", ["result"], "assistant", { recipient: bridge,
        metadata: { turn_id: "same", connector_tool_payload: { path: resource, args: { node_id: "node", task_id: "task", action: "get" } } } }),
      result: entry("result", "call", ["reply"], "tool", { metadata: { turn_id: "same",
        invoked_resource: { app_name: "nexusdock", resource_uri: resource } } }),
      reply: entry("reply", "result", [], "assistant", { end_turn: true, content: { content_type: "text" } }),
    } };
    const verified = (value) => isVerifiedReadOnlyNexusTurn(value, "reply", "user",
      readWorkbenchNexusReceipts(workbenchNexusTurnReceipts(value, "reply", "user")));
    assert.equal(verified(snapshot), true);
    const withObservation = structuredClone(snapshot);
    const observationResource = resource.replace("task_manage", "session_observe");
    withObservation.mapping.result.children = ["observe"];
    withObservation.mapping.observe = entry("observe", "result", ["observed"], "assistant", { recipient: bridge,
      metadata: { turn_id: "same", connector_tool_payload: { path: observationResource,
        args: { node_id: "node", action: "status", session_id: "session-1234567890abcdef12345678" } } } });
    withObservation.mapping.observed = entry("observed", "observe", ["reply"], "tool", { metadata: { turn_id: "same",
      invoked_resource: { app_name: "nexusdock", resource_uri: observationResource } } });
    withObservation.mapping.reply.parent = "observed";
    assert.equal(verified(withObservation), true);
    for (const patch of [{ node_id: "other-node" }, { action: "list" }, { session_id: undefined }]) {
      const foreign = structuredClone(withObservation);
      Object.assign(foreign.mapping.observe.message.metadata.connector_tool_payload.args, patch);
      assert.equal(verified(foreign), false);
    }
    const mismatchedObservation = structuredClone(withObservation);
    mismatchedObservation.mapping.observed.message.metadata.turn_id = "other-turn";
    assert.equal(verified(mismatchedObservation), false);
    const sideBranch = structuredClone(snapshot);
    sideBranch.mapping.other = entry("other", "user", [], "assistant", { recipient: "other_tool" });
    assert.equal(verified(sideBranch), false);
    const unknownTool = structuredClone(snapshot);
    unknownTool.mapping.result.children = ["other"];
    unknownTool.mapping.other = entry("other", "result", ["reply"], "assistant", { recipient: "other_tool" });
    unknownTool.mapping.reply.parent = "other";
    assert.equal(verified(unknownTool), false);
    const missingResult = structuredClone(snapshot);
    delete missingResult.mapping.result;
    assert.equal(verified(missingResult), false);
  });

  test("recovers separate durable task receipts after an uncertain two-task batch without another dispatch", async (t) => {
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
    const saveTargets = (entries) => writeFile(process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE,
      JSON.stringify({ url, token: "fixture-token", accountId: account, targets: entries }), { mode: 0o600 });
    await saveTargets(targets);
    await writeFile(process.env.MIRROR_BOARD_FOLLOW_CONFIG_FILE, JSON.stringify({ accountId: account, projectId: upstreamProjectId, conversationId: conversation, intervalSeconds: 60 }), { mode: 0o600 });

    const app = Fastify();
    const sends = [];
    let durableResult;
    const { readFollowAttention } = registerBoardFollowScheduler(app, (body, options) => {
      const response = { state: "in_progress", receipt_id: body.idempotency_key, project_id: body.project_id, conversation_id: body.conversation_id };
      if (body.status_only) return durableResult ?? { ...response, state: "uncertain", reason: "outcome_unknown" };
      assert.equal(options.stillEnabled(), true);
      sends.push({ body, finish: options.onFinish, stillEnabled: options.stillEnabled, response });
      return response;
    }, () => account);
    try {
      await app.ready();
      t.mock.timers.tick(10_000);
      assert.equal(sends.length, 1);
      const [{ body, finish, stillEnabled, response }] = sends;
      assert.equal(body.conversation_id, conversation);
      assert.deepEqual(body.tasks.map(({ task_id }) => task_id), targets.map(({ taskId }) => taskId));
      const other = store.createWorkbenchProject(account, { name: "Reassigned", model: "auto", instructions: "", memory: "", folder: "" });
      const moved = { ...targets[0], projectId: other.id, nexusProject: "other-project" };
      const movedScope = { ...moved, endpointFingerprint: store.fingerprintValue(url) };
      assert(store.storeLiveNexusTask(account, movedScope, {
        title: moved.taskId, status: "active", phase: "execute", stepId: "observe", stepStatus: "in_progress",
        checkpointVersion: observedAt, checkpointAt: new Date(now - 61_000).toISOString(), officialProjectVerified: true,
        completedSteps: 0, totalSteps: 1, progress: 0, review: "not_started", observedAt, updatedAt: observedAt,
      }, "version-1"));
      assert.equal(store.setLiveNexusTaskFollow(account, movedScope, true).enabled, true);
      await saveTargets([moved, targets[1]]);
      assert.equal(stillEnabled(), false, "the queued turn must not follow the same checkpoint under a changed project");
      await saveTargets(targets);
      assert.equal(stillEnabled(), true);
      finish({ ...response, state: "uncertain", reason: "outcome_unknown" });
      const recheck = () => app.inject({ method: "POST", url: "/api/workbench/board/follow-status/recheck",
        payload: { batchId: body.idempotency_key } });
      assert.deepEqual((await recheck()).json(), { state: "uncertain", verified: false });
      assert.equal((await app.inject({ url: "/api/workbench/board/follow-status" })).json().holdReason, "receipt_review");
      assert.deepEqual(readFollowAttention(account).map(({taskId, reason}) => [taskId, reason]).sort(),
        targets.map(({taskId}) => [taskId, "receipt_review"]).sort());
      assert.deepEqual(readFollowAttention("unrelated-account"), []);
      const { idempotency_key, status_only, ...scope } = body;
      const scopeHash = store.fingerprintValue([account, scope]);
      assert(store.enterWorkbenchFollow(idempotency_key, scopeHash));
      store.finishWorkbenchFollow(idempotency_key, { state: "completed", nexusToolVerified: true }, undefined, targets.map(({ taskId, nodeId }, index) => ({
        tool: "task_manage", taskId, nodeId, action: "get", callId: `call-${index}`, resultId: `result-${index}`,
        report: { nexusProject: "nexusdock", outcome: index === 0 ? "executor_unknown" : "running" },
      })));
      durableResult = { ...response, state: "completed", nexus_tool_verified: true };
      assert.deepEqual((await recheck()).json(), { state: "completed", verified: true });
      t.mock.timers.tick(61_000);
      assert.equal(sends.length, 1);
      const result = await app.inject({ url: "/api/workbench/board/follow-status" });
      const receipts = result.json().tasks;
      assert.equal(receipts.length, 2);
      assert.ok(receipts.every((task) => task.batchId === body.idempotency_key && task.state === "completed"));
      assert.deepEqual(receipts.map((task) => task.receipts[0].resultId).sort(), ["result-0", "result-1"]);
      assert.deepEqual(readFollowAttention(account).map(({taskId, reason}) => [taskId, reason]), [[targets[0].taskId, "executor_unknown"]]);
      store.setWorkbenchVerifiedProject(conversationId, null);
      const withoutThread = await app.inject({ url: "/api/workbench/board/follow-status" });
      assert.equal(withoutThread.json().holdReason, "coordination_unverified");
      assert.equal(withoutThread.json().tasks.length, 2);
    } finally { await app.close(); t.mock.timers.reset(); }
  });

  for (const confirmed of [true, false]) {
    test(`reconsiders a busy shared Thread only when the unsent batch is durable (${confirmed ? "confirmed" : "unconfirmed"})`, async (t) => {
      const now = Date.parse("2026-12-03T14:00:00Z");
      t.mock.timers.enable({ apis: ["setInterval", "Date"], now });
      const account = "owner-retry-" + confirmed;
      store.saveVerifiedSession("fixture-session", account);
      const upstreamProject = "g-p-" + "e".repeat(32);
      const upstreamConversation = "11111111-4444-4333-8444-555555555555";
      const project = store.createWorkbenchProject(account, { name: "Task", model: "auto", folder: "",
        instructions: "", memory: "", upstreamProjectId: upstreamProject });
      const thread = store.createWorkbenchThread(account, project.id, "Existing shared Task Thread");
      const { conversationId } = store.getWorkbenchThread(account, thread.id);
      store.updateConversation({ ...store.getConversation(conversationId), conversationId: upstreamConversation, initialized: true });
      store.setWorkbenchVerifiedProject(conversationId, upstreamProject);
      const url = "https://nexus.example/mcp";
      const targets = ["tsk_4370000000000001", "tsk_4370000000000002"].map((taskId, index) => ({
        projectId: project.id, nodeId: `node_retry${index}`, taskId, nexusProject: "nexusdock",
      }));
      for (const target of targets) {
        const scope = { ...target, endpointFingerprint: store.fingerprintValue(url) };
        const observedAt = new Date(now).toISOString();
        assert(store.storeLiveNexusTask(account, scope, {
          title: target.taskId, status: "active", phase: "execute", stepId: "continue", stepStatus: "in_progress",
          checkpointVersion: "same-checkpoint", checkpointAt: new Date(now - 61_000).toISOString(),
          officialProjectVerified: true, completedSteps: 0, totalSteps: 1, progress: 0, review: "not_started",
          observedAt, updatedAt: observedAt,
        }, "version-1"));
        assert.equal(store.setLiveNexusTaskFollow(account, scope, true).enabled, true);
      }
      process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE = path.join(data, "retry-nexus.json");
      process.env.MIRROR_BOARD_FOLLOW_CONFIG_FILE = path.join(data, "retry-follow.json");
      await writeFile(process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE,
        JSON.stringify({ url, token: "fixture-token", accountId: account, targets }), { mode: 0o600 });
      await writeFile(process.env.MIRROR_BOARD_FOLLOW_CONFIG_FILE,
        JSON.stringify({ accountId: account, projectId: upstreamProject, conversationId: upstreamConversation, intervalSeconds: 60 }), { mode: 0o600 });
      const attempted = [];
      function start() {
        const app = Fastify();
        registerBoardFollowScheduler(app, (body, options) => {
          const result = { receipt_id: body.idempotency_key, project_id: body.project_id, conversation_id: body.conversation_id };
          if (body.status_only) return { ...result, state: "uncertain", reason: "outcome_unknown" };
          assert.equal(options.stillEnabled(), true);
          attempted.push(body);
          if (attempted.length > 1) return { ...result, state: "uncertain", reason: "outcome_unknown" };
          if (confirmed) {
            const { idempotency_key, status_only, ...scope } = body;
            assert(store.enterWorkbenchFollow(idempotency_key, store.fingerprintValue([account, scope])));
            store.finishWorkbenchFollow(idempotency_key, { state: "not_dispatched", reason: "active_turn" });
          }
          return { ...result, state: "not_dispatched", reason: "active_turn" };
        }, () => account);
        return app;
      }
      let app = start();
      try {
        await app.ready();
        t.mock.timers.tick(10_000);
        assert.equal(attempted.length, 1);
        const first = attempted[0];
        const displayed = (await app.inject({ url: "/api/workbench/board/follow-status" })).json().tasks;
        assert.equal(displayed.length, 2);
        assert(displayed.every((task) => Boolean(task.retryable) === confirmed && task.batchId === first.idempotency_key));
        await app.close();
        app = start();
        await app.ready();
        t.mock.timers.tick(50_000);
        assert.equal(attempted.length, 1);
        t.mock.timers.tick(10_000);
        assert.equal(attempted.length, confirmed ? 2 : 1);
        if (confirmed) {
          const retry = attempted[1];
          assert.notEqual(retry.idempotency_key, first.idempotency_key);
          assert.deepEqual({ ...retry, idempotency_key: first.idempotency_key }, first);
          const status = (await app.inject({ url: "/api/workbench/board/follow-status" })).json();
          assert.equal(status.holdReason, "receipt_review");
          assert(status.tasks.every((task) => task.batchId === retry.idempotency_key));
          t.mock.timers.tick(60_000);
          assert.equal(attempted.length, 2);
        }
      } finally {
        await app.close();
        t.mock.timers.reset();
      }
    });
  }
});
