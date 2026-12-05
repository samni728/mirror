import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assistantAddFrame, stubBackend } from "./helpers/backend.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "mirror-workbench-follow-"));
const tokenFile = path.join(dir, "follow-token");
const serviceToken = "offline-follow-credential-with-a-long-secret";
const apiKey = "ordinary-test-control-key";
const account = "workbench-follow-account";
const projectId = "g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const upstreamId = "f6629c83-5502-440f-93cb-c7b507c8edf9";
const route = "/api/workbench/follows/resume";
const auth = { host: "localhost", authorization: `Bearer ${serviceToken}` };
const control = { host: "localhost", authorization: `Bearer ${apiKey}` };
process.env.MIRROR_DATA_DIR = path.join(dir, "state");
process.env.MIRROR_API_KEY = apiKey;

const store = await import("../dist/store.js");
const { buildApp } = await import("../dist/index.js");
const { readScheduledFollowProofs, recheckScheduledFollow } = await import("../dist/workbench-follow.js");
const payload = (key = "a", overrides = {}) => ({
  idempotency_key: key.repeat(64), project_id: projectId, conversation_id: upstreamId,
  nexus_project: "nexusdock", node_id: "node_fixture", task_id: "tsk_demo", step_id: "step_02", ...overrides,
});
const post = (app, body = payload(), headers = auth, url = route) => app.inject({ method: "POST", url, payload: body, headers });
const status = (app, body) => post(app, { ...body, status_only: true });
async function unusedLoopbackPort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}
function reply(body, state, reason) {
  return { state, project_id: body.project_id, conversation_id: body.conversation_id, receipt_id: body.idempotency_key, ...(reason ? { reason } : {}) };
}

async function terminal(app, body) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const response = (await status(app, body)).json();
    if (response.state !== "in_progress") return response;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for the scheduled receipt");
}

let seededConversation;
function seed() {
  if (seededConversation) store.deleteConversation(seededConversation);
  store.saveVerifiedSession("test-session", account, "test-device");
  store.updateMintedToken("test-access", Date.now() + 3_600_000, null);
  const project = store.createWorkbenchProject(account, {
    name: "Bound Project", model: "model-a", folder: "../../never-read", instructions: "local-project-secret",
    memory: "local-memory-secret", upstreamProjectId: projectId,
  });
  const thread = store.createWorkbenchThread(account, project.id, "Bound Thread");
  const { conversationId } = store.getWorkbenchThread(account, thread.id);
  seededConversation = conversationId;
  store.updateConversation({ ...store.getConversation(conversationId), conversationId: upstreamId, currentNodeId: "known-tip", initialized: true, gizmoId: projectId });
  store.setWorkbenchVerifiedProject(conversationId, projectId);
  return conversationId;
}

function installBackend({ sent = [], wait, wrongMembership, failAfterDispatch, nativeTool, batchTasks = [], completeChain }) {
  const saved = globalThis.fetch;
  const stub = stubBackend(account, { sent, turnFrames: () => [assistantAddFrame(upstreamId, "new-tip", "private-model-response"), "[DONE]"] });
  let userId;
  globalThis.fetch = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith(`/gizmos/${projectId}`)) return Response.json({ id: projectId });
    if (pathname.endsWith(`/conversation/${upstreamId}`) && userId && nativeTool) {
      const bridge = "api_tool.call_tool";
      const resource = "/asdk_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/link_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/agentdock_context";
      const node = (id, parent, role, fields = {}) => ({
        parent, message: { id, author: { role, ...(role === "tool" ? { name: bridge } : {}) }, status: "finished_successfully", ...fields },
      });
      const mapping = {
        [userId]: node(userId, "known-tip", "user"),
        call: node("call", userId, "assistant", { recipient: bridge, metadata: { turn_id: "turn-a", connector_tool_payload: { path: resource } } }),
        response: node("response", "call", "tool", { metadata: {
          turn_id: nativeTool === "paired" ? "turn-a" : "different-turn", invoked_resource: { app_name: "nexusdock", resource_uri: resource },
        } }),
      };
      let parent = "response";
      for (const [index, task] of batchTasks.entries()) {
        const call = `task-call-${index}`, response = `task-result-${index}`;
        const taskResource = resource.replace("agentdock_context", "task_manage");
        mapping[call] = node(call, parent, "assistant", { recipient: bridge, metadata: { turn_id: "turn-a",
          connector_tool_payload: { path: taskResource, args: { action: "get", ...task } },
        } });
        mapping[response] = node(response, call, "tool", { metadata: { turn_id: "turn-a",
          invoked_resource: { app_name: "nexusdock", resource_uri: taskResource },
        } });
        parent = response;
      }
      mapping["new-tip"] = node("new-tip", parent, "assistant");
      if (completeChain) {
        mapping[userId].message.recipient = "all";
        Object.assign(mapping["new-tip"].message, { recipient: "all", end_turn: true,
          content: { content_type: "text", parts: ["Checked"] } });
        for (const item of Object.values(mapping)) item.children = [];
        for (const [id, item] of Object.entries(mapping)) mapping[item.parent]?.children.push(id);
      }
      return Response.json({ conversation_id: upstreamId, gizmo_id: projectId, current_node: "new-tip", mapping });
    }
    if (pathname.endsWith(`/conversation/${upstreamId}`)) return Response.json({
      conversation_id: upstreamId, gizmo_id: wrongMembership ? null : projectId, current_node: "known-tip", mapping: {},
    });
    if (pathname.endsWith("/f/conversation")) {
      await wait?.();
      if (failAfterDispatch) return new Response("private-upstream-error", { status: 500 });
      userId = JSON.parse(init.body).messages[0].id;
    }
    return stub(url, init);
  };
  return () => { globalThis.fetch = saved; };
}

test.after(() => rmSync(dir, { recursive: true, force: true }));

test.describe("server / workbench scheduled continuation", () => {
  test("an interrupted shared turn is recovered from the verified Thread only after every task has its own tool reply", async () => {
    const localId = seed();
    const key = "9e".repeat(32);
    const userId = "11111111-2222-4333-8444-555555555559";
    const tasks = [payload().task_id, "tsk_next"].map((task_id) => ({
      nexus_project: "nexusdock", node_id: "node_fixture", task_id, step_id: "step_02",
    }));
    const scope = { project_id: projectId, conversation_id: upstreamId, tasks };
    const body = { ...scope, idempotency_key: key, status_only: true };
    const scopeHash = store.fingerprintValue([account, scope]);
    assert(store.enterWorkbenchFollow(key, scopeHash, "recovery-owner"));
    assert(store.markWorkbenchFollowDispatch(key, "recovery-owner", account, userId));
    store.finishWorkbenchFollow(key, { state: "uncertain", reason: "outcome_unknown" }, "recovery-owner");
    const bridge = "api_tool.call_tool";
    const resource = "/asdk_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/link_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/task_manage";
    const sent = [];
    const saved = globalThis.fetch;
    const fallback = stubBackend(account, { sent });
    let includeSecond = false;
    let reads = 0;
    globalThis.fetch = async (url, init) => {
      if (!new URL(String(url)).pathname.endsWith(`/conversation/${upstreamId}`)) return fallback(url, init);
      reads++;
      assert.equal(init?.method ?? "GET", "GET");
      const node = (id, parent, role, fields = {}) => ({
        parent, message: { id, author: { role, ...(role === "tool" ? { name: bridge } : {}) }, status: "finished_successfully", ...fields },
      });
      const mapping = { [userId]: node(userId, "known-tip", "user") };
      let parent = userId;
      for (const [index, task] of (includeSecond ? tasks : tasks.slice(0, 1)).entries()) {
        const call = `call-${index}`, result = `result-${index}`;
        mapping[call] = node(call, parent, "assistant", { recipient: bridge, metadata: {
          turn_id: "same-turn", connector_tool_payload: { path: resource, args: { ...task, action: "get" } },
        } });
        mapping[result] = node(result, call, "tool", { metadata: { turn_id: "same-turn",
          invoked_resource: { app_name: "nexusdock", resource_uri: resource } } });
        parent = result;
      }
      mapping.reply = node("reply", parent, "assistant", { recipient: "all", end_turn: true, content: { content_type: "text", parts: ["done"] } });
      return Response.json({ conversation_id: upstreamId, gizmo_id: projectId, current_node: "reply", mapping });
    };
    try {
      assert.equal(await recheckScheduledFollow(body), false);
      assert.equal(store.getWorkbenchFollowReceipt(key).state, "uncertain");
      includeSecond = true;
      assert.equal(await recheckScheduledFollow(body), true);
      assert.equal(store.getWorkbenchFollowReceipt(key).state, "completed");
      assert.deepEqual(readScheduledFollowProofs(body).map(({ taskId, resultId }) => ({ taskId, resultId })),
        [{ taskId: "tsk_demo", resultId: "result-0" }, { taskId: "tsk_next", resultId: "result-1" }]);
      assert.equal(await recheckScheduledFollow(body), true);
      assert.equal(reads, 2);
      assert.equal(sent.some(({ pathname }) => pathname.endsWith("/f/conversation")), false);
      assert.equal(store.getConversation(localId).currentNodeId, "known-tip");
    } finally { globalThis.fetch = saved; }
  });

  test("the dedicated bearer is scoped to a private exact route and the endpoint defaults off", async () => {
    delete process.env.MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE;
    process.env.MIRROR_WORKBENCH_ONLY = "1";
    const disabled = await buildApp();
    try {
      assert.equal((await post(disabled)).statusCode, 404);
    } finally {
      await disabled.close();
    }

    writeFileSync(tokenFile, `${serviceToken}\n`, { mode: 0o600 });
    process.env.MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE = tokenFile;
    delete process.env.MIRROR_WORKBENCH_ONLY;
    const nonDedicated = await buildApp();
    try {
      assert.equal((await post(nonDedicated)).statusCode, 404);
    } finally {
      await nonDedicated.close();
    }

    process.env.MIRROR_WORKBENCH_ONLY = "1";
    chmodSync(tokenFile, 0o644);
    const badMode = await buildApp();
    try {
      assert.equal((await post(badMode)).statusCode, 404);
    } finally {
      await badMode.close();
      chmodSync(tokenFile, 0o600);
    }

    const app = await buildApp();
    try {
      assert.equal((await post(app, payload(), { host: "localhost" })).statusCode, 401);
      assert.equal((await post(app, payload(), control)).statusCode, 401);
      assert.equal((await post(app, payload(), { ...auth, origin: "http://localhost" })).statusCode, 403);
      assert.equal((await post(app, payload(), { ...auth, cookie: "browser-cookie=1" })).statusCode, 403);
      assert.equal((await post(app, payload(), auth, `${route}?ignored=1`)).statusCode, 401);
      assert.equal((await app.inject({ url: "/api/workbench/projects", headers: auth })).statusCode, 401);
      assert.equal((await app.inject({ url: "/v1/models", headers: auth })).statusCode, 401);
    } finally {
      await app.close();
    }
  });

  test("only the active account's exact verified Project and conversation are eligible", async () => {
    const app = await buildApp();
    const localId = seed();
    try {
      for (const body of [
        payload("b", { project_id: "g-p-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }),
        payload("c", { conversation_id: "3b43b06d-3424-4984-a802-32dcbd44260a" }),
      ]) {
        const result = await post(app, body);
        assert.equal(result.statusCode, 200);
        assert.deepEqual(result.json(), reply(body, "not_dispatched", "scope_mismatch"));
      }
      const unverified = payload("d");
      store.saveVerifiedSession("different-test-session", "another-account", "test-device");
      assert.deepEqual((await post(app, unverified)).json(), reply(unverified, "not_dispatched", "scope_mismatch"));
      store.saveVerifiedSession("test-session", account, "test-device");
      store.setWorkbenchVerifiedProject(localId, null);
      assert.deepEqual((await post(app, unverified)).json(), reply(unverified, "not_dispatched", "scope_mismatch"));
      assert.deepEqual(store.listMessages(localId), []);
      const legacyProject = store.createWorkbenchProject("default", {
        name: "Unclaimed", model: "model-a", folder: "", instructions: "", memory: "", upstreamProjectId: projectId,
      });
      const legacyThread = store.createWorkbenchThread("default", legacyProject.id, "Unclaimed");
      const legacyId = store.getWorkbenchThread("default", legacyThread.id).conversationId;
      store.updateConversation({ ...store.getConversation(legacyId), conversationId: upstreamId, currentNodeId: "legacy" });
      store.setWorkbenchVerifiedProject(legacyId, projectId);
      store.saveVerifiedSession("unscoped-test-session", undefined, "test-device");
      assert.deepEqual((await post(app, unverified)).json(), reply(unverified, "not_dispatched", "scope_mismatch"));
      assert.equal(store.getWorkbenchThread("default", legacyThread.id).conversationId, legacyId);
      assert.deepEqual(store.listMessages(legacyId), []);
    } finally {
      await app.close();
    }
  });

  test("concurrent and later duplicates preserve the receipt and send one scoped turn", async () => {
    const app = await buildApp();
    const secondRunner = await buildApp();
    const localId = seed();
    const sent = [];
    let started;
    let release;
    const dispatched = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    const restore = installBackend({ sent, wait: () => { started(); return blocked; } });
    const body = payload("e");
    try {
      assert.deepEqual((await status(app, body)).json(), reply(body, "not_dispatched", "no_receipt"));
      assert.deepEqual((await post(app, body)).json(), reply(body, "in_progress"));
      await dispatched;
      const { idempotency_key, ...scope } = body;
      const fenced = store.readWorkbenchFollowRecovery(idempotency_key, store.fingerprintValue([account, scope]));
      assert.match(fenced?.userMessageId ?? "", /^[a-f0-9-]{36}$/);
      assert.deepEqual((await post(app, body)).json(), reply(body, "in_progress"));
      assert.deepEqual((await status(secondRunner, body)).json(), reply(body, "uncertain", "outcome_unknown"));
      assert.deepEqual((await post(secondRunner, body)).json(), reply(body, "uncertain", "outcome_unknown"));
      const differentStep = { ...body, step_id: "different" };
      assert.deepEqual((await post(app, differentStep)).json(), reply(differentStep, "not_dispatched", "key_scope_mismatch"));
      const busy = { ...differentStep, idempotency_key: "2".repeat(64) };
      assert.deepEqual((await post(app, busy)).json(), reply(busy, "not_dispatched", "active_turn"));
      release();
      const completed = { ...reply(body, "completed"), nexus_tool_verified: false };
      assert.deepEqual(await terminal(app, body), completed);
      assert.deepEqual((await post(app, body)).json(), completed);
      assert.deepEqual((await status(secondRunner, body)).json(), completed);
      assert.deepEqual((await status(app, busy)).json(), reply(busy, "not_dispatched", "active_turn"));
      assert.doesNotMatch(JSON.stringify(store.getWorkbenchFollowReceipt(body.idempotency_key)), /private-model-response|tsk_demo|step_02/);
      const turns = sent.filter(({ pathname }) => pathname.endsWith("/f/conversation"));
      assert.equal(turns.length, 1);
      assert.equal(turns[0].body.conversation_id, upstreamId);
      assert.equal(turns[0].body.messages[0].id, fenced.userMessageId);
      assert.equal(turns[0].body.conversation_mode.gizmo_id, projectId);
      assert.equal(turns[0].body.parent_message_id, "known-tip");
      assert.equal(sent.some(({ pathname }) => pathname.endsWith("/conversation/init")), false);
      const prompt = turns[0].body.messages[0].content.parts[0];
      assert.match(prompt, /^@nexusdock /);
      assert.match(prompt, /agentdock_context/);
      assert.match(prompt, /session_observe/);
      assert.match(prompt, /missing session/);
      for (const value of [body.nexus_project, body.node_id, body.task_id, body.step_id]) assert.ok(prompt.includes(value));
      assert.doesNotMatch(prompt, /local-project-secret|local-memory-secret/);
      assert.equal(store.getConversation(localId).currentNodeId, "new-tip");
    } finally {
      release();
      restore();
      await secondRunner.close();
      await app.close();
    }
  });

  test("several official tasks use one verified Thread turn and one batch receipt", async () => {
    seed();
    writeFileSync(tokenFile, serviceToken, { mode: 0o600 });
    process.env.MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE = tokenFile;
    process.env.MIRROR_WORKBENCH_ONLY = "1";
    const app = await buildApp();
    const sent = [];
    const restore = installBackend({ sent, nativeTool: "paired" });
    const tasks = [
      { nexus_project: "mirror", node_id: "node_h200", task_id: "tsk_mirror", step_id: "step_02" },
      { nexus_project: "nexusdock", node_id: "node_mac_m2", task_id: "tsk_board", step_id: "step_07" },
    ];
    const body = { idempotency_key: "b".repeat(64), conversation_id: upstreamId, project_id: projectId, tasks };
    try {
      assert.equal((await post(app, { ...body, tasks: [tasks[0], { ...tasks[0], step_id: "step_03" }] })).statusCode, 400);
      const tooMany = Array.from({ length: 7 }, (_, slot) => ({ ...tasks[0], task_id: `tsk_${slot}` }));
      assert.equal((await post(app, { ...body, tasks: tooMany })).statusCode, 400);
      const wrongThread = { ...body, conversation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
      assert.deepEqual((await post(app, wrongThread)).json(), reply(wrongThread, "not_dispatched", "scope_mismatch"));
      const accepted = await post(app, body);
      assert.equal(accepted.statusCode, 200);
      assert.deepEqual(accepted.json(), reply(body, "in_progress"));
      const completed = { ...reply(body, "completed"), nexus_tool_verified: true };
      assert.deepEqual(await terminal(app, body), completed);
      assert.deepEqual((await post(app, { ...body, tasks: [...tasks].reverse() })).json(), completed);
      const revised = { ...body, tasks: [tasks[0], { ...tasks[1], step_id: "changed" }] };
      assert.deepEqual((await post(app, revised)).json(), reply(revised, "not_dispatched", "key_scope_mismatch"));
      const turns = sent.filter(({ pathname }) => pathname.endsWith("/f/conversation"));
      assert.equal(turns.length, 1);
      assert.equal(turns[0].body.conversation_id, upstreamId);
      assert.equal(turns[0].body.conversation_mode.gizmo_id, projectId);
      const prompt = turns[0].body.messages[0].content.parts[0];
      assert.match(prompt, /^@nexusdock /);
      for (const task of tasks) for (const value of Object.values(task)) assert.ok(prompt.includes(value));
      assert.doesNotMatch(prompt, /local-project-secret|local-memory-secret/);
    } finally {
      restore();
      await app.close();
    }
  });

  test("a scheduled inspection verifies two read-only task receipts without authorizing continuation", async () => {
    seed();
    writeFileSync(tokenFile, serviceToken, { mode: 0o600 });
    process.env.MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE = tokenFile;
    process.env.MIRROR_WORKBENCH_ONLY = "1";
    const app = await buildApp();
    const tasks = [
      { node_id: "node_h200", task_id: "tsk_mirror" },
      { node_id: "node_mac_m2", task_id: "tsk_board" },
    ];
    const sent = [];
    const restore = installBackend({ sent, nativeTool: "paired", batchTasks: tasks, completeChain: true });
    const body = { idempotency_key: "de".repeat(32), conversation_id: upstreamId, project_id: projectId, mode: "inspect", tasks };
    try {
      assert.equal((await post(app, body)).statusCode, 200);
      const complete = { ...reply(body, "completed", "verified_read_only"), nexus_tool_verified: true };
      assert.deepEqual(await terminal(app, body), complete);
      assert.deepEqual((await post(app, { ...body, tasks: tasks.slice().reverse() })).json(), complete);
      const { mode: _mode, ...other } = body;
      const resume = { ...other, tasks: tasks.map(task => ({ ...task, nexus_project: "mirror", step_id: "step_01" })) };
      assert.deepEqual((await post(app, resume)).json(), reply(resume, "not_dispatched", "key_scope_mismatch"));
      const turns = sent.filter(({ pathname }) => pathname.endsWith("/f/conversation"));
      assert.equal(turns.length, 1);
      const prompt = turns[0].body.messages[0].content.parts[0];
      assert.match(prompt, /action=get/);
      assert.doesNotMatch(prompt, /Dispatch each approved step/);
      assert.deepEqual(readScheduledFollowProofs(body).map(({nodeId,taskId,readOnlyTurn}) => [nodeId,taskId,readOnlyTurn]),
        tasks.map(({node_id,task_id}) => [node_id,task_id,true]));
    } finally {
      restore();
      await app.close();
    }
  });

  test("a scheduled inspection holds a batch that is missing a second task reply", async () => {
    seed();
    writeFileSync(tokenFile, serviceToken, { mode: 0o600 });
    process.env.MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE = tokenFile;
    process.env.MIRROR_WORKBENCH_ONLY = "1";
    const app = await buildApp();
    const tasks = [{ node_id: "node_h200", task_id: "tsk_mirror" }, { node_id: "node_h213", task_id: "tsk_h213" }];
    const sent = [];
    const restore = installBackend({ sent, nativeTool: "paired", batchTasks: tasks.slice(0, 1), completeChain: true });
    const body = { idempotency_key: "df".repeat(32), conversation_id: upstreamId, project_id: projectId, mode: "inspect", tasks };
    try {
      assert.equal((await post(app, body)).statusCode, 200);
      const uncertain = reply(body, "uncertain", "outcome_unknown");
      assert.deepEqual(await terminal(app, body), uncertain);
      assert.deepEqual((await post(app, body)).json(), uncertain);
      assert.equal(sent.filter(({ pathname }) => pathname.endsWith("/f/conversation")).length, 1);
    } finally {
      restore();
      await app.close();
    }
  });

  test("the board restores Core batch receipts without starting its own scheduler", async () => {
    const localId = seed();
    writeFileSync(tokenFile, serviceToken, { mode: 0o600 });
    process.env.MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE = tokenFile;
    delete process.env.MIRROR_WORKBENCH_ONLY;
    const port = await unusedLoopbackPort();
    process.env.MIRROR_WORKBENCH_FOLLOW_PORT = String(port);
    const officialProject = store.createWorkbenchProject(account, {
      name: "Official project", model: "model-a", folder: "", instructions: "", memory: "",
    });
    const task = { nexus_project: "mirror", node_id: "node_h200", task_id: "tsk_1234567890abcdef", step_id: "step_02" };
    const unlinked = { ...task, task_id: "tsk_ffffffffffffffff" };
    const body = { idempotency_key: "c".repeat(64), conversation_id: upstreamId, project_id: projectId, tasks: [task, unlinked] };
    const nexusConfig = path.join(dir, "official-task-config");
    const endpoint = "https://nexus-follow.example/mcp";
    const oauthSessionFile = path.join(dir, "board-oauth");
    const observedAt = new Date().toISOString();
    const target = { projectId: officialProject.id, nexusProject: task.nexus_project, nodeId: task.node_id, taskId: task.task_id };
    const targetScope = { ...target, endpointFingerprint: store.fingerprintValue([endpoint, oauthSessionFile]) };
    store.storeLiveNexusTask(account, targetScope, { title: "Official task", status: "active", phase: "execute",
      stepId: task.step_id, stepStatus: "pending", checkpointVersion: observedAt, officialProjectVerified: true,
      completedSteps: 1, totalSteps: 2, progress: 50, review: "not_started", observedAt, updatedAt: observedAt }, observedAt);
    const writeConfig = (nexusProject) => writeFileSync(nexusConfig, JSON.stringify({
      accountId: account, url: endpoint, oauthSessionFile, targets: [{ ...target, nexusProject }],
    }), { mode: 0o600 });
    writeConfig(target.nexusProject);
    process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE = nexusConfig;
    const sent = [];
    const restore = installBackend({ sent, nativeTool: "paired", batchTasks: [task, unlinked] });
    let app = await buildApp();
    function privateRequest(body, headers = auth, url = route) {
      return new Promise((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, method: "POST", path: url,
          headers: { "Content-Type": "application/json", ...headers } }, (res) => {
          let received = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { received += chunk; });
          res.on("error", reject);
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(received) }));
        });
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
    }
    const readBoard = async () => {
      const response = await app.inject({ url: "/api/workbench/board/follow-status", headers: control });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    try {
      assert.equal((await post(app, body)).statusCode, 404);
      assert.deepEqual(await readBoard(), { configured: false, tasks: [] });
      assert.equal((await privateRequest(body, control)).status, 401);
      assert.equal((await privateRequest(body, { ...auth, origin: "http://localhost" })).status, 403);
      assert.equal((await privateRequest(body, auth, "/api/workbench/projects")).status, 404);
      assert.deepEqual(await privateRequest(body), { status: 200, body: reply(body, "in_progress") });
      const deadline = Date.now() + 5000;
      let result;
      do {
        result = (await privateRequest({ ...body, status_only: true })).body;
        if (result.state !== "in_progress") break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      } while (Date.now() < deadline);
      assert.equal(result.state, "completed");
      await app.close();
      app = await buildApp();
      const { configured, tasks } = await readBoard();
      assert.equal(configured, false);
      assert.deepEqual(tasks.map(({ projectId, nodeId, taskId, stepId, state, batchId, source, coordinationPath, receipts }) =>
        [projectId, nodeId, taskId, stepId, state, batchId, source, coordinationPath, receipts.map(({ resultId }) => resultId)]), [
          [target.projectId, task.node_id, task.task_id, task.step_id, "completed", body.idempotency_key, "nexus_core",
            `/g/${projectId}/c/${upstreamId}`, ["task-result-0"]],
        ]);
      assert.equal(sent.filter(({ pathname }) => pathname.endsWith("/f/conversation")).length, 1);
      writeConfig("different-official-project");
      assert.deepEqual(await readBoard(), { configured: false, tasks: [] });
      writeConfig(target.nexusProject);
      store.setWorkbenchVerifiedProject(localId, null);
      assert.deepEqual(await readBoard(), { configured: false, tasks: [] });
    } finally {
      delete process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE;
      delete process.env.MIRROR_WORKBENCH_FOLLOW_PORT;
      process.env.MIRROR_WORKBENCH_ONLY = "1";
      restore();
      await app.close();
    }
  });

  test("board opt-ins read and update the Core selection in one authorized batch", async (t) => {
    const shared = seed();
    writeFileSync(tokenFile, serviceToken, { mode: 0o600 });
    process.env.MIRROR_WORKBENCH_FOLLOW_TOKEN_FILE = tokenFile;
    delete process.env.MIRROR_WORKBENCH_ONLY;
    process.env.MIRROR_WORKBENCH_FOLLOW_PORT = String(await unusedLoopbackPort());
    const endpoint = "https://nexus-board-operator.example/mcp";
    const token = "board-operator-oauth-credential";
    const configFile = path.join(dir, "core-selection-config.json");
    const oauthFile = path.join(dir, "core-selection-oauth.json");
    process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE = configFile;
    const observedAt = new Date().toISOString();
    const stalledVersion = new Date(Date.now() - 30 * 60_000).toISOString();
    const targets = ["official-first", "official-second"].map((nexusProject, index) => ({
      projectId: store.createWorkbenchProject(account, { name: nexusProject, model: "model-a", folder: "", memory: "", instructions: "" }).id,
      nexusProject, nodeId: `node_partition_${index}`, taskId: `tsk_1234567890abcde${index}`,
    }));
    const scope = ({ projectId, nexusProject, nodeId, taskId }) => ({
      projectId, nexusProject, nodeId, taskId, endpointFingerprint: store.fingerprintValue([endpoint, oauthFile]),
    });
    let taskVersion = stalledVersion;
    function seedTask(target) {
      const working = target === targets[0];
      const updatedAt = working ? taskVersion : observedAt;
      store.storeLiveNexusTask(account, scope(target), { title: target.nexusProject, status: "active", phase: "execute",
        stepId: "next", stepStatus: working ? "in_progress" : "pending", checkpointVersion: updatedAt, checkpointAt: updatedAt, officialProjectVerified: true,
        completedSteps: 0, totalSteps: 1, progress: 0, review: "not_started", observedAt, updatedAt }, updatedAt);
    }
    targets.forEach(seedTask);
    store.setLiveNexusTaskFollow(account, scope(targets[0]), true);
    writeFileSync(oauthFile, JSON.stringify({ accountId: account, url: endpoint, clientId: "operator-client",
      accessToken: token, refreshToken: "operator-refresh", expiresAt: Date.now() + 3_600_000 }), { mode: 0o600 });
    writeFileSync(configFile, JSON.stringify({ accountId: account, url: endpoint, oauthSessionFile: oauthFile, targets }), { mode: 0o600 });
    const selections = new Set();
    const writes = [];
    let rejectWrites = false;
    let tamperReads = false;
    const wire = ({ nexusProject, nodeId, taskId }) => ({ project_id: nexusProject, node_id: nodeId, task_id: taskId });
    const coordination = `https://chatgpt.com/g/${projectId}/c/${upstreamId}`;
    t.mock.method(globalThis, "fetch", async (url, settings) => {
      assert.equal(String(url), endpoint);
      assert.equal(settings.headers.get("authorization"), `Bearer ${token}`);
      const request = JSON.parse(settings.body);
      if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
      const response = (result) => Response.json({ jsonrpc: "2.0", id: request.id, result });
      if (request.method === "initialize") return response({ protocolVersion: "2025-11-25", capabilities: { tools: {} } });
      assert.equal(request.method, "tools/call");
      const args = request.params.arguments;
      if (request.params.name === "task_manage") {
        const target = targets.find(({ nodeId, taskId }) => nodeId === args.node_id && taskId === args.task_id);
        assert.ok(target);
        const working = target === targets[0];
        const updatedAt = working ? taskVersion : observedAt;
        return response({ structuredContent: { action: "get", node_id: target.nodeId, task: {
          id: target.taskId, project: target.nexusProject, title: target.nexusProject, status: "active", phase: "execute",
          updated_at: updatedAt, steps: [{ id: "next", phase: "execute", status: working ? "in_progress" : "pending", updated_at: updatedAt }],
        } } });
      }
      assert.equal(request.params.name, "project_follow_selection");
      assert.deepEqual(args.tasks.map(({ task_updated_at: _version, ...scope }) => scope), targets.map(wire));
      if (typeof args.enabled === "boolean") {
        assert.deepEqual(args.tasks, targets.map(wire));
        writes.push(args);
        if (rejectWrites) return response({ isError: true, content: [{ type: "text", text: "FOLLOW_CHANGED: binding changed" }] });
        for (const task of args.tasks) args.enabled ? selections.add(task.task_id) : selections.delete(task.task_id);
      }
      return response({ structuredContent: { coordination_url: coordination, tasks: args.tasks.map(({ task_updated_at, ...task }, index) => ({
        ...task, node_id: tamperReads && index === 1 ? "different_node" : task.node_id, enabled: selections.has(task.task_id),
        ...(index === 0 && selections.has(task.task_id) && task_updated_at === stalledVersion ? { executor_check_at: observedAt } : {}),
      })) } });
    });
    const app = await buildApp();
    const route = "/api/workbench/board/official";
    const get = async () => {
      const result = await app.inject({ url: route, headers: control });
      assert.equal(result.statusCode, 200, result.body);
      return result.json();
    };
    const set = (enabled, entries = targets) => app.inject({ method: "PATCH", url: route + "/follow", headers: control,
      payload: { enabled, tasks: entries.map(({ projectId, taskId }) => ({ projectId, taskId })) } });
    try {
      const before = await get();
      assert.deepEqual(before.coreFollow, { configured: true });
      assert.deepEqual(before.tasks.map(({ enabled, followBlockedBy }) => [enabled, followBlockedBy]), [[false, null], [false, null]]);
      assert.equal((await set(true, [...targets, { ...targets[0], projectId: "99999999-9999-4999-8999-999999999999" }])).statusCode, 404);
      assert.equal(writes.length, 0);
      assert.equal((await set(true)).statusCode, 204);
      assert.deepEqual(writes, [{ enabled: true, tasks: targets.map(wire) }]);
      assert.deepEqual((await get()).tasks.map(({ enabled }) => enabled), [true, true]);
      assert.deepEqual((await get()).tasks.map(({ executorCheckAt }) => executorCheckAt), [observedAt, undefined]);
      taskVersion = observedAt;
      seedTask(targets[0]);
      assert.deepEqual((await get()).tasks.map(({ executorCheckAt }) => executorCheckAt), [undefined, undefined]);
      assert.equal(store.getStoredLiveNexusTask(account, scope(targets[1])).enabled, false);
      tamperReads = true;
      assert.deepEqual((await get()).coreFollow, { configured: false, holdReason: "core_selection_unverified" });
      assert.equal((await set(true)).statusCode, 409);
      assert.equal(writes.length, 1);
      tamperReads = false;
      rejectWrites = true;
      assert.equal((await set(false)).statusCode, 409);
      assert.deepEqual((await get()).tasks.map(({ enabled }) => enabled), [true, true]);
      rejectWrites = false;
      store.setWorkbenchVerifiedProject(shared, null);
      assert.deepEqual((await get()).coreFollow, { configured: true, holdReason: "coordination_unverified" });
      assert.equal((await set(false)).statusCode, 204, "revocation still works with a missing local coordination binding");
      assert.deepEqual((await get()).tasks.map(({ enabled }) => enabled), [false, false]);
      assert.equal(store.getStoredLiveNexusTask(account, scope(targets[0])).enabled, true);
    } finally {
      delete process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE;
      delete process.env.MIRROR_WORKBENCH_FOLLOW_PORT;
      process.env.MIRROR_WORKBENCH_ONLY = "1";
      await app.close();
    }
  });

  test("only an actual same-turn native tool pair sets the durable verification flag", async () => {
    const app = await buildApp();
    try {
      for (const [key, nativeTool, verified] of [["3", "different_turn", false], ["4", "paired", true]]) {
        seed();
        const restore = installBackend({ nativeTool });
        const body = payload(key);
        try {
          assert.deepEqual((await post(app, body)).json(), reply(body, "in_progress"));
          const completed = { ...reply(body, "completed"), nexus_tool_verified: verified };
          assert.deepEqual(await terminal(app, body), completed);
          assert.deepEqual((await status(app, body)).json(), completed);
        } finally {
          restore();
        }
      }
      const oldBody = payload("5");
      const { idempotency_key, ...scope } = oldBody;
      store.enterWorkbenchFollow(idempotency_key, store.fingerprintValue([account, scope]));
      store.finishWorkbenchFollow(idempotency_key, { state: "completed" });
      assert.deepEqual((await status(app, oldBody)).json(), reply(oldBody, "completed"));
    } finally {
      await app.close();
    }
  });

  test("membership failure is not dispatched and a failed request after entry is uncertain", async () => {
    const app = await buildApp();
    seed();
    let restore = installBackend({ wrongMembership: true });
    try {
      const rejected = payload("f");
      assert.deepEqual((await post(app, rejected)).json(), reply(rejected, "in_progress"));
      assert.deepEqual(await terminal(app, rejected), reply(rejected, "not_dispatched", "preflight_rejected"));
      restore();
      seed();
      let attempted = 0;
      restore = installBackend({ failAfterDispatch: true, wait: () => { attempted++; } });
      const unknown = payload("1");
      assert.deepEqual((await post(app, unknown)).json(), reply(unknown, "in_progress"));
      assert.deepEqual(await terminal(app, unknown), reply(unknown, "uncertain", "outcome_unknown"));
      assert.deepEqual((await post(app, unknown)).json(), reply(unknown, "uncertain", "outcome_unknown"));
      assert.equal(attempted, 1);
    } finally {
      restore();
      await app.close();
    }
  });

  test("an expired unsubmitted preflight can be recovered with the same receipt and Thread", async () => {
    const localId = seed();
    const app = await buildApp();
    const old = payload("7");
    const legacy = payload("8");
    const fenced = payload("9");
    const firstOwner = "1ab126b9-af57-4169-b410-381380d12022";
    const sent = [];
    const restore = installBackend({ sent });
    const hash = ({ idempotency_key: _, ...scope }) => store.fingerprintValue([account, scope]);
    const db = new DatabaseSync(path.join(dir, "state", "mirror.db"));
    try {
      assert.equal(store.enterWorkbenchFollow(old.idempotency_key, hash(old), firstOwner), true);
      assert.deepEqual((await status(app, old)).json(), reply(old, "in_progress"));
      assert.equal(store.enterWorkbenchFollow(legacy.idempotency_key, hash(legacy)), true);
      assert.equal(store.enterWorkbenchFollow(fenced.idempotency_key, hash(fenced), firstOwner), true);
      store.saveVerifiedSession("after-preflight-different-session", "different-verified-account", "test-device");
      assert.equal(store.markWorkbenchFollowDispatch(fenced.idempotency_key, firstOwner, account), false);
      store.saveVerifiedSession("test-session", account, "test-device");
      store.updateMintedToken("test-access", Date.now() + 3_600_000, null);
      assert.equal(store.markWorkbenchFollowDispatch(fenced.idempotency_key, firstOwner, account), true);
      db.prepare("UPDATE workbench_follow_receipts SET updated_at=? WHERE state='entered'").run("2020-01-01T00:00:00.000Z");
      assert.deepEqual((await status(app, legacy)).json(), reply(legacy, "uncertain", "outcome_unknown"));
      assert.deepEqual((await status(app, fenced)).json(), reply(fenced, "uncertain", "outcome_unknown"));
      assert.deepEqual((await status(app, { ...old, step_id: "step_else" })).json(), reply(old, "not_dispatched", "key_scope_mismatch"));
      assert.deepEqual((await status(app, old)).json(), reply(old, "preflight_resumable"));
      assert.equal(store.markWorkbenchFollowDispatch(old.idempotency_key, firstOwner, account), false);
      assert.deepEqual((await post(app, old)).json(), reply(old, "in_progress"));
      store.finishWorkbenchFollow(old.idempotency_key, { state: "not_dispatched", reason: "preflight_rejected" }, firstOwner);
      const completed = { ...reply(old, "completed"), nexus_tool_verified: false };
      assert.deepEqual(await terminal(app, old), completed);
      assert.deepEqual((await post(app, old)).json(), completed);
      const turns = sent.filter(({ pathname }) => pathname.endsWith("/f/conversation"));
      assert.equal(turns.length, 1);
      assert.equal(turns[0].body.conversation_id, upstreamId);
      assert.equal(turns[0].body.parent_message_id, "known-tip");
      assert.equal(store.listMessages(localId).length, 2);
    } finally {
      db.close();
      restore();
      await app.close();
    }
  });
});
