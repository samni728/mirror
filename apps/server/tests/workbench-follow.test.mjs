import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
const payload = (key = "a", overrides = {}) => ({
  idempotency_key: key.repeat(64), project_id: projectId, conversation_id: upstreamId,
  nexus_project: "nexusdock", node_id: "node_fixture", task_id: "tsk_demo", step_id: "step_02", ...overrides,
});
const post = (app, body = payload(), headers = auth, url = route) => app.inject({ method: "POST", url, payload: body, headers });
const status = (app, body) => post(app, { ...body, status_only: true });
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

function installBackend({ sent = [], wait, wrongMembership, failAfterDispatch }) {
  const saved = globalThis.fetch;
  const stub = stubBackend(account, { sent, turnFrames: () => [assistantAddFrame(upstreamId, "new-tip", "private-model-response"), "[DONE]"] });
  globalThis.fetch = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith(`/gizmos/${projectId}`)) return Response.json({ id: projectId });
    if (pathname.endsWith(`/conversation/${upstreamId}`)) return Response.json({
      conversation_id: upstreamId, gizmo_id: wrongMembership ? null : projectId, current_node: "known-tip", mapping: {},
    });
    if (pathname.endsWith("/f/conversation")) {
      await wait?.();
      if (failAfterDispatch) return new Response("private-upstream-error", { status: 500 });
    }
    return stub(url, init);
  };
  return () => { globalThis.fetch = saved; };
}

test.after(() => rmSync(dir, { recursive: true, force: true }));

test.describe("server / workbench scheduled continuation", () => {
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
      assert.deepEqual((await post(app, body)).json(), reply(body, "in_progress"));
      assert.deepEqual((await status(secondRunner, body)).json(), reply(body, "uncertain", "outcome_unknown"));
      assert.deepEqual((await post(secondRunner, body)).json(), reply(body, "uncertain", "outcome_unknown"));
      const differentStep = { ...body, step_id: "different" };
      assert.deepEqual((await post(app, differentStep)).json(), reply(differentStep, "not_dispatched", "key_scope_mismatch"));
      const busy = { ...differentStep, idempotency_key: "2".repeat(64) };
      assert.deepEqual((await post(app, busy)).json(), reply(busy, "not_dispatched", "active_turn"));
      release();
      assert.deepEqual(await terminal(app, body), reply(body, "completed"));
      assert.deepEqual((await post(app, body)).json(), reply(body, "completed"));
      assert.deepEqual((await status(secondRunner, body)).json(), reply(body, "completed"));
      assert.deepEqual((await status(app, busy)).json(), reply(busy, "not_dispatched", "active_turn"));
      assert.doesNotMatch(JSON.stringify(store.getWorkbenchFollowReceipt(body.idempotency_key)), /private-model-response|tsk_demo|step_02/);
      const turns = sent.filter(({ pathname }) => pathname.endsWith("/f/conversation"));
      assert.equal(turns.length, 1);
      assert.equal(turns[0].body.conversation_id, upstreamId);
      assert.equal(turns[0].body.conversation_mode.gizmo_id, projectId);
      assert.equal(turns[0].body.parent_message_id, "known-tip");
      assert.equal(sent.some(({ pathname }) => pathname.endsWith("/conversation/init")), false);
      const prompt = turns[0].body.messages[0].content.parts[0];
      assert.match(prompt, /^@nexusdock /);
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
});
