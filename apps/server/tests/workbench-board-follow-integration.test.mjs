import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { assistantAddFrame, stubBackend } from "./helpers/backend.mjs";

const directory = mkdtempSync(path.join(tmpdir(), "mirror-board-follow-chain-"));
process.env.MIRROR_DATA_DIR = directory;
process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE = path.join(directory, "nexus.json");
process.env.MIRROR_BOARD_FOLLOW_CONFIG_FILE = path.join(directory, "follow.json");
process.env.MIRROR_BOARD_DAILY_TIMEZONE = "America/Los_Angeles";
process.env.MIRROR_API_KEY = "board-chain-control-key";
delete process.env.MIRROR_WORKBENCH_ONLY;
const { buildApp } = await import("../dist/index.js");
const store = await import("../dist/store.js");
test.after(() => rmSync(directory, { recursive: true, force: true }));

const account = "chain-fixture-account";
const upstreamProjectId = "g-p-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const upstreamId = "a1a1a1a1-b2b2-4333-8444-1234567890ab";
const mirroredRoot = "/api/workbench/board";
const control = { host: "localhost", authorization: "Bearer board-chain-control-key" };
const issuer = "https://nexus-chain.example/mcp";
const stepId = "continue";
const projectSettings = { model: "model-a", folder: "", instructions: "", memory: "" };
const writePrivate = (filename, body) => writeFileSync(filename, JSON.stringify(body), { mode: 0o600 });

async function readBoard(app, endpoint) {
  const response = await app.inject({ url: mirroredRoot + endpoint, headers: control });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

async function waitFor(read, predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await read();
    if (predicate(result)) return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("The integration did not reach the expected board state");
}

test.describe("server / Mirror board automatic follow integration", () => {
  test("two selected tasks share a turn, repeat only verified observations, and complete through official review", async (t) => {
    const now = Date.parse("2026-12-03T17:59:40Z");
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
    store.saveVerifiedSession("fixture-session", account, "fixture-device");
    store.updateMintedToken("fixture-provider-access", now + 3_600_000, null);
    const coordination = store.createWorkbenchProject(account, {
      ...projectSettings, upstreamProjectId, name: "Task", instructions: "local-project-instructions", memory: "local-project-memory",
    });
    const thread = store.createWorkbenchThread(account, coordination.id, "Existing shared conversation");
    const { conversationId } = store.getWorkbenchThread(account, thread.id);
    store.updateConversation({ ...store.getConversation(conversationId), conversationId: upstreamId,
      currentNodeId: "known-tip", initialized: true, gizmoId: upstreamProjectId });
    store.setWorkbenchVerifiedProject(conversationId, upstreamProjectId);
    store.addMessage({ conversationId, upstreamNodeId: "known-tip", role: "assistant",
      content: "Existing project history", status: "done", events: [] });

    const targets = ["first", "second", "unselected"].map((name, index) => ({
      projectId: store.createWorkbenchProject(account, { ...projectSettings, name }).id,
      nexusProject: name, nodeId: `node_${name}`, taskId: `tsk_100000000000000${index + 1}`,
    }));
    const [first, second, unselected] = targets;
    const selected = [first, second];
    const oauthSessionFile = path.join(directory, "oauth.json");
    writePrivate(oauthSessionFile, { accountId: account, url: issuer, clientId: "batch-fixture",
      accessToken: "fixture-nexus-access", refreshToken: "fixture-nexus-refresh", expiresAt: now + 3_600_000 });
    writePrivate(process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE, { accountId: account, url: issuer, oauthSessionFile, targets });
    writePrivate(process.env.MIRROR_BOARD_FOLLOW_CONFIG_FILE, { accountId: account,
      projectId: upstreamProjectId, conversationId: upstreamId, intervalSeconds: 60 });

    const lastCheckpoint = new Date(now - 120_000).toISOString();
    const officialTasks = new Map(targets.map((target) => [target.taskId, {
      id: target.taskId, project: target.nexusProject, title: target.nexusProject, status: "active", phase: "execute",
      updated_at: lastCheckpoint, steps: [{ id: stepId, status: "in_progress", phase: "execute", updated_at: lastCheckpoint }],
    }]));
    const calls = [];
    const sent = [];
    const wire = ({ nodeId, taskId, nexusProject }) => ({
      nexus_project: nexusProject, node_id: nodeId, task_id: taskId, step_id: stepId,
    });
    const report = JSON.stringify({ tasks: [
      { ...wire(first), outcome: "running" }, { ...wire(second), outcome: "executor_unknown" },
      { ...wire(unselected), outcome: "waiting_approval" },
    ] });
    const provider = stubBackend(account, { turnFrames: (_body, iteration) => [
      assistantAddFrame(upstreamId, `tip-${iteration}`, iteration === 1 ? `\`\`\`json\n${report}\n\`\`\`` : report), "[DONE]",
    ] });
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (String(url) === issuer) {
        assert.equal(init.headers.get("authorization"), "Bearer fixture-nexus-access");
        const request = JSON.parse(init.body);
        if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
        const response = (result) => Response.json({ jsonrpc: "2.0", id: request.id, result });
        if (request.method === "initialize") return response({ protocolVersion: "2025-11-25", capabilities: { tools: {} } });
        assert.equal(request.method, "tools/call");
        const { name, arguments: args } = request.params;
        const target = targets.find(({ taskId }) => taskId === args.task_id);
        assert.ok(target);
        assert.equal(name, "task_manage");
        assert.deepEqual(args, { action: "get", node_id: target.nodeId, task_id: target.taskId });
        calls.push(target.taskId);
        return response({ structuredContent: { action: "get", node_id: target.nodeId, task: officialTasks.get(target.taskId) } });
      }
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith(`/gizmos/${upstreamProjectId}`)) return Response.json({ id: upstreamProjectId });
      if (pathname.endsWith(`/conversation/${upstreamId}`)) {
        const mapping = {};
        const bridge = "api_tool.call_tool";
        const resource = "/asdk_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/link_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/task_manage";
        const add = (id, parent, role, extra = {}) => {
          mapping[id] = { parent, children: [], message: { id, author: { role, ...(role === "tool" ? { name: bridge } : {}) },
            recipient: "all", status: "finished_successfully", ...extra } };
          mapping[parent]?.children.push(id);
        };
        for (const [index, submission] of sent.entries()) {
          const iteration = index + 1;
          const userId = submission.messages[0].id;
          add(userId, index === 0 ? "known-tip" : `tip-${index}`, "user");
          let parent = userId;
          for (const [position, target] of selected.entries()) {
            const callId = `call-${iteration}-${position}`;
            const resultId = `result-${iteration}-${position}`;
            const action = iteration === 2 && position === 1 ? "checkpoint" : "get";
            add(callId, parent, "assistant", { recipient: bridge, metadata: {
              turn_id: `shared-turn-${iteration}`, connector_tool_payload: { path: resource, args: { ...wire(target), action } },
            } });
            add(resultId, callId, "tool", { metadata: {
              turn_id: `shared-turn-${iteration}`, invoked_resource: { app_name: "nexusdock", resource_uri: resource },
            } });
            parent = resultId;
          }
          const observation = resource.replace("task_manage", "session_observe");
          const observeId = `observe-${iteration}`;
          const observedId = `observed-${iteration}`;
          add(observeId, parent, "assistant", { recipient: bridge, metadata: {
            turn_id: `shared-turn-${iteration}`, connector_tool_payload: { path: observation,
              args: { action: "status", node_id: selected[0].nodeId, session_id: "session-1234567890abcdef12345678" } },
          } });
          add(observedId, observeId, "tool", { metadata: {
            turn_id: `shared-turn-${iteration}`, invoked_resource: { app_name: "nexusdock", resource_uri: observation },
          } });
          parent = observedId;
          add(`tip-${iteration}`, parent, "assistant", { end_turn: true, content: { content_type: "text", parts: ["done"] } });
        }
        return Response.json({ conversation_id: upstreamId, gizmo_id: upstreamProjectId,
          current_node: sent.length ? `tip-${sent.length}` : "known-tip", mapping });
      }
      if (pathname.endsWith("/f/conversation")) sent.push(JSON.parse(init.body));
      return provider(url, init);
    });

    let app = await buildApp();
    try {
      const readOfficial = () => readBoard(app, "/official");
      const readFollow = () => readBoard(app, "/follow-status");
      await waitFor(readOfficial, ({ tasks }) => tasks.length === 3 && tasks.every(({ available }) => available));
      assert.deepEqual(new Set(calls), new Set(targets.map(({ taskId }) => taskId)));
      assert.equal(sent.length, 0);

      const enabled = await app.inject({ method: "PATCH", url: mirroredRoot + "/official/follow", headers: control,
        payload: { enabled: true, tasks: selected.map(({ projectId, taskId }) => ({ projectId, taskId })) } });
      assert.equal(enabled.statusCode, 204, enabled.body);
      assert.equal((await readOfficial()).tasks.find(({ taskId }) => taskId === unselected.taskId).enabled, false);
      t.mock.timers.tick(9_999);
      assert.equal(sent.length, 0);
      t.mock.timers.tick(1);
      const readback = await waitFor(readFollow, ({ tasks }) => tasks.length === 2 &&
        tasks.every(({ state, receipts }) => state === "completed" && receipts.length === 1));
      assert.equal(sent.length, 1);
      const [turn] = sent;
      assert.equal(turn.conversation_id, upstreamId);
      assert.equal(turn.parent_message_id, "known-tip");
      assert.equal(turn.conversation_mode?.gizmo_id, upstreamProjectId);
      const prompt = turn.messages[0].content.parts[0];
      assert.match(prompt, /^@nexusdock /);
      assert.match(prompt, /session_observe/);
      assert.match(prompt, /missing session/);
      assert.match(prompt, /Return only JSON/);
      assert.deepEqual(JSON.parse(prompt.split("\n").find((line) => line.startsWith("[{"))), selected.map(wire));
      assert.doesNotMatch(prompt, /local-project-(instructions|memory)/);
      const readReceipts = ({ tasks }) => Object.fromEntries(tasks.map(({ taskId, receipts }) =>
        [taskId, receipts.map(({ resultId }) => resultId)]));
      assert.deepEqual(readReceipts(readback), { [first.taskId]: ["result-1-0"], [second.taskId]: ["result-1-1"] });
      const outcomes = ({ tasks }) => Object.fromEntries(tasks.map(({ taskId, reportedOutcome }) => [taskId, reportedOutcome]));
      assert.deepEqual(outcomes(readback), { [first.taskId]: "running", [second.taskId]: "executor_unknown" });
      assert.equal(new Set(readback.tasks.map(({ batchId }) => batchId)).size, 1);
      assert.ok(readback.tasks.every(({ coordinationPath }) => coordinationPath === `/g/${upstreamProjectId}/c/${upstreamId}`));
      assert.ok(readback.tasks.every(({ reason }) => reason === "verified_read_only"));
      assert.ok((await readOfficial()).tasks.every(({ status }) => status === "active"));

      // The original checkpoint and its source version are unchanged on the next tick.
      await app.close();
      t.mock.timers.setTime(now + 20_000);
      app = await buildApp();
      assert.ok((await readFollow()).tasks.every(({ reason }) => reason === "verified_read_only"));
      assert.deepEqual(outcomes(await readFollow()), outcomes(readback));
      const morning = await waitFor(() => readBoard(app, "/daily-brief"), ({ brief }) => Boolean(brief));
      assert.equal(morning.brief.generatedAt, "2026-12-03T18:00:00.000Z");
      assert.deepEqual(morning.brief.attention.map(({ id, followReason, coordinationPath }) => [id, followReason, coordinationPath]), [
        [`${second.nodeId}/${second.taskId}`, "executor_unknown", `/g/${upstreamProjectId}/c/${upstreamId}`],
      ]);
      assert.ok(morning.brief.inProgress.some(({ id }) => id === `${first.nodeId}/${first.taskId}`));
      assert.equal(sent.length, 1);
      t.mock.timers.tick(60_000);
      const next = await waitFor(readFollow, ({ tasks }) => tasks.length === 2 &&
        tasks.every(({ state, batchId }) => state === "completed" && batchId !== readback.tasks[0].batchId));
      assert.equal(sent.length, 2);
      assert.equal(sent[1].conversation_id, upstreamId);
      assert.equal(sent[1].parent_message_id, "tip-1");
      assert.deepEqual(readReceipts(next), { [first.taskId]: ["result-2-0"], [second.taskId]: ["result-2-1"] });
      assert.deepEqual(outcomes(next), { [first.taskId]: "running", [second.taskId]: undefined });
      assert.ok(next.tasks.every(({ reason }) => reason === null));

      const beforeCheckpointRefresh = calls.length;
      t.mock.timers.tick(60_000);
      await waitFor(readOfficial, ({ tasks }) =>
        calls.length >= beforeCheckpointRefresh + 3 && tasks.every(({ status }) => status === "active"));
      assert.ok((await readFollow()).tasks.every(({ batchId }) => batchId === next.tasks[0].batchId));
      assert.equal(sent.length, 2);

      const completed = (target, review) => ({ ...officialTasks.get(target.taskId), phase: "closeout", status: "completed",
        updated_at: new Date().toISOString(), steps: [{ id: stepId, phase: "execute", status: "completed" }], final_review: { status: review } });
      officialTasks.set(first.taskId, completed(first, "pass"));
      officialTasks.set(second.taskId, completed(second, "not_started"));
      t.mock.timers.tick(60_000);
      const authoritative = await waitFor(readOfficial, ({ tasks }) =>
        tasks.some(({ taskId, status }) => taskId === first.taskId && status === "completed") &&
        tasks.some(({ taskId, phase }) => taskId === second.taskId && phase === "review"));
      const byId = new Map(authoritative.tasks.map((task) => [task.taskId, task]));
      assert.equal(byId.get(first.taskId).review, "pass");
      assert.deepEqual([byId.get(second.taskId).status, byId.get(second.taskId).phase], ["unknown", "review"]);
      assert.equal(byId.get(unselected.taskId).status, "active");

      await app.close();
      app = await buildApp();
      assert.deepEqual(readReceipts(await readFollow()), readReceipts(next));
      assert.ok((await readFollow()).tasks.every(({ reportedOutcome }) => reportedOutcome === undefined));
      const restoredOfficial = new Map((await readOfficial()).tasks.map((task) => [task.taskId, task]));
      assert.equal(restoredOfficial.get(first.taskId).status, "completed");
      assert.equal(restoredOfficial.get(second.taskId).phase, "review");
      assert.equal((await readBoard(app, "")).coordination.threadId, thread.id);
      assert.equal(store.listMessages(conversationId)[0].content, "Existing project history");
      assert.equal(store.listMessages(conversationId).length, 5);
      const previousReads = calls.length;
      t.mock.timers.tick(60_000);
      await waitFor(readOfficial, () => calls.length >= previousReads + 3);
      assert.equal(sent.length, 2);
    } finally {
      await app.close();
      t.mock.timers.reset();
    }
  });
});
