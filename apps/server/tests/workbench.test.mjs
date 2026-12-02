import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { stubBackend } from "./helpers/backend.mjs";

Writable.prototype.setNoDelay ??= () => {};
const dir = mkdtempSync(path.join(tmpdir(), "mirror-workbench-"));
process.env.MIRROR_DATA_DIR = path.join(dir, "state");
process.env.MIRROR_WORKBENCH_ONLY = "1";
process.env.MIRROR_WORKBENCH_ROOT = path.join(dir, "projects");
process.env.MIRROR_API_KEY = "workbench-key";
mkdirSync(path.join(dir, "projects", "demo"), { recursive: true });
writeFileSync(path.join(dir, "projects", "demo", "AGENTS.md"), "folder instructions");
writeFileSync(path.join(dir, "outside"), "do not send");
symlinkSync(path.join(dir, "outside"), path.join(dir, "projects", "demo", "MEMORY.md"));
symlinkSync(dir, path.join(dir, "projects", "escape"));

const store = await import("../dist/store.js");
const { buildApp } = await import("../dist/index.js");
const app = await buildApp();
const headers = { host: "localhost", authorization: "Bearer workbench-key" };
const request = (method, suffix, payload, auth = headers) =>
  app.inject({ method, url: "/api/workbench" + suffix, headers: auth, payload });
function useAccount(id) {
  store.saveVerifiedSession("workbench-session-token-" + id, id, "test-device");
  store.updateMintedToken("test-access", Date.now() + 3600000, null);
}
test.after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

test.describe("Mirror project workbench", () => {
test("projects and threads use existing Mirror access control and account isolation", async () => {
  useAccount("workspace-owner");
  assert.equal((await request("GET", "/projects", undefined, { host: "localhost" })).statusCode, 401);
  const created = await request("POST", "/projects", { name: "Demo", folder: "demo", model: "gpt-test" });
  assert.equal(created.statusCode, 201);
  const project = created.json();
  const result = await request("POST", `/projects/${project.id}/threads`, { title: "Plan" });
  assert.equal(result.statusCode, 201);
  const thread = result.json();
  assert.equal((await request("GET", `/threads/${thread.id}`)).json().model, "gpt-test");
  await request("PATCH", `/projects/${project.id}`, { model: "other-model", memory: "project memory" });
  assert.equal((await request("GET", `/threads/${thread.id}`)).json().model, "gpt-test");
  assert.equal((await request("GET", "/projects")).json().projects[0].threads[0].id, thread.id);
  useAccount("separate-account");
  assert.deepEqual((await request("GET", "/projects")).json().projects, []);
  assert.equal((await request("GET", `/threads/${thread.id}`)).statusCode, 404);
  assert.equal((await request("PATCH", `/projects/${project.id}`, { name: "Cross account" })).statusCode, 404);
});

test("folder bindings and file context reject escapes before sending", async () => {
  useAccount("workspace-folders");
  for (const folder of ["../projects/demo", "/tmp", "escape"]) {
    assert.equal((await request("POST", "/projects", { name: "Escapes", folder })).statusCode, 400);
  }
  const project = (await request("POST", "/projects", { name: "Demo", folder: "demo" })).json();
  const thread = (await request("POST", `/projects/${project.id}/threads`, { title: "Plan" })).json();
  const response = await request("POST", `/threads/${thread.id}/chat`, { prompt: "hello", includeContext: true });
  assert.equal(response.statusCode, 400);
  assert.deepEqual((await request("GET", `/threads/${thread.id}`)).json().messages, []);
});

test("streaming turns preserve the same upstream conversation and send context only with consent", async () => {
  const account = "workspace-streaming";
  useAccount(account);
  mkdirSync(path.join(dir, "projects", "stream"));
  writeFileSync(path.join(dir, "projects", "stream", "AGENTS.md"), "folder guidance");
  writeFileSync(path.join(dir, "projects", "stream", "MEMORY.md"), "folder memory");
  const project = (await request("POST", "/projects", {
    name: "Streams", folder: "stream", instructions: "project guidance", memory: "project memory",
  })).json();
  const thread = (await request("POST", `/projects/${project.id}/threads`, { title: "Plan" })).json();
  const sent = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = stubBackend(account, { sent });
  try {
    const route = `/threads/${thread.id}/chat`;
    assert.match((await request("POST", route, { prompt: "first" })).body, /event: done/);
    assert.match((await request("POST", route, { prompt: "second", includeContext: true })).body, /event: done/);
  } finally {
    globalThis.fetch = savedFetch;
  }
  const turns = sent.filter(({ pathname }) => pathname.endsWith("/f/conversation")).map(({ body }) => body);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].messages[0].content.parts[0], "first");
  for (const text of ["folder guidance", "folder memory", "project guidance", "project memory", "second"]) {
    assert.ok(turns[1].messages[0].content.parts[0].includes(text), text);
  }
  assert.equal(turns[1].conversation_id, "upstream-1");
  assert.equal(turns[1].parent_message_id, "assistant-1");
  const binding = store.getWorkbenchThread(account, thread.id);
  assert.notEqual(binding.conversationId, thread.id);
  store.syncRemoteConversations([{
    id: "upstream-1",
    title: "Upstream title",
    gizmoId: null,
    currentNodeId: "assistant-2",
    createTime: new Date().toISOString(),
    updateTime: new Date().toISOString(),
  }], account);
  const restored = (await request("GET", `/threads/${thread.id}`)).json();
  assert.equal(restored.thread.title, "Plan");
  assert.deepEqual(restored.messages.map(({ content }) => content), ["first", "reply-1", "second", "reply-2"]);
  assert.equal(restored.nativeChatUrl, "https://chatgpt.com/c/upstream-1");
});

test("dedicated workbench serves its permalink and does not forward unowned paths", async () => {
  const page = await app.inject({
    url: "/mirror/workbench?thread=placeholder",
    headers: { host: "localhost", accept: "text/html", "sec-fetch-site": "none" },
  });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers["set-cookie"]), /^mirror_control=/);
  assert.equal((await app.inject({ url: "/backend-api/other", headers })).statusCode, 404);
});

test("sync saves only a paired NexusDock tool response on its original turn", async () => {
  const account = "native-receipt";
  useAccount(account);
  const project = (await request("POST", "/projects", { name: "Receipts" })).json();
  const { id } = (await request("POST", `/projects/${project.id}/threads`, { title: "Receipts" })).json();
  const route = `/threads/${id}`;
  const binding = store.getWorkbenchThread(account, id);
  const conversation = store.getConversation(binding.conversationId);
  store.updateConversation({ ...conversation, conversationId: "receipt-upstream", currentNodeId: "local-tip" });

  const bridge = "api_tool.call_tool";
  const resource = "/asdk_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/link_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/agentdock_context";
  const other = resource.replace("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccccccccccccccc");
  const node = (id, parent, author, extra = {}) => ({
    parent, message: { id, author, status: "finished_successfully", ...extra },
  });
  const say = (id, parent, role, text) =>
    node(id, parent, { role }, { content: { parts: [text] } });
  const call = (id, parent, path, turn_id) =>
    node(id, parent, { role: "assistant" }, {
      recipient: bridge,
      metadata: { turn_id, connector_tool_payload: JSON.stringify({ path, args: {} }) },
    });
  const result = (id, parent, resource_uri, turn_id, app_name = "nexusdock") =>
    node(id, parent, { role: "tool", name: bridge }, {
      recipient: "all",
      metadata: { turn_id, invoked_resource: { app_name, resource_uri } },
    });
  const mapping = {
    "user-one": say("user-one", "local-tip", "user", "Use your NexusDock app"),
    "chat-status": say("chat-status", "user-one", "assistant", "Checking the device status"),
    "call-one": call("call-one", "chat-status", resource, "turn-one"),
    "wrong-resource": result("wrong-resource", "call-one", other, "turn-one"),
    "wrong-app": result("wrong-app", "wrong-resource", resource, "turn-one", "not-nexusdock"),
    "wrong-turn": result("wrong-turn", "wrong-app", resource, "turn-two"),
    "result-one": result("result-one", "wrong-turn", resource, "turn-one"),
    "reply-one": say("reply-one", "result-one", "assistant", "The tool replied"),
    "user-two": say("user-two", "reply-one", "user", "Reply normally"),
    "reply-two": say("reply-two", "user-two", "assistant", "agentdock_context replied"),
    "other-branch": result("off-branch-result", "call-one", resource, "turn-one"),
  };
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(String(url)).pathname.endsWith("/conversation/receipt-upstream"))
      return Response.json({ current_node: "reply-two", mapping });
    return stubBackend(account)(url, init);
  };
  try {
    const synced = await request("POST", route + "/sync");
    assert.equal(synced.statusCode, 200, synced.body);
    const read = () => request("GET", route);
    const persisted = (await read()).json().messages;
    const expected = [{ tool: "agentdock_context", callId: "call-one", resultId: "result-one" }];
    assert.deepEqual(persisted.find(message => message.content === "The tool replied").nativeReceipts, expected);
    assert.equal(persisted.find(message => message.content === "Checking the device status").nativeReceipts, undefined);
    assert.equal(persisted.find(message => message.content === "agentdock_context replied").nativeReceipts, undefined);
    assert.equal((await request("POST", route + "/sync")).json().imported, 0);
    assert.deepEqual((await read()).json().messages, persisted);
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test("sync imports only finished native messages on the bound branch and advances its next parent", async () => {
  const account = "native-sync";
  useAccount(account);
  const project = store.createWorkbenchProject(account, {
    name: "Native sync", model: "auto", folder: "", instructions: "", memory: "",
  });
  const thread = store.createWorkbenchThread(account, project.id, "Native thread");
  const route = `/threads/${thread.id}`;
  const binding = store.getWorkbenchThread(account, thread.id);
  const conversation = store.getConversation(binding.conversationId);
  assert.equal((await request("POST", route + "/sync")).statusCode, 409);
  store.updateConversation({ ...conversation, conversationId: "real-web", currentNodeId: "local-answer" });
  store.addMessage({
    conversationId: binding.conversationId, upstreamNodeId: "local-user",
    role: "user", content: "Local question", status: "done", events: [],
  });
  store.addMessage({
    conversationId: binding.conversationId, upstreamNodeId: "local-answer",
    role: "assistant", content: "Local history", status: "done", events: [],
  });
  store.saveOpenAiTranscript(binding.conversationId, account, store.fingerprintValue([
    { role: "user", content: "Local question" },
    { role: "assistant", content: "Local history" },
  ]));
  const entry = (id, parent, role, text, status = "finished_successfully") => ({
    parent, message: { id, author: { role }, content: { parts: [text] }, status },
  });
  const mapping = {
    "local-answer": entry("local-answer", "root", "assistant", "Duplicated local history"),
    "native-user": entry("native-user", "local-answer", "user", "Native request"),
    "tool-result": entry("tool-result", "native-user", "tool", "Tool output"),
    "native-answer": entry("native-answer", "tool-result", "assistant", "Native answer"),
    branch: entry("branch", "root", "assistant", "Different branch"),
  };
  let tip = "native-answer";
  const sent = [];
  const previousFetch = globalThis.fetch;
  const backend = stubBackend(account, { sent });
  let delay;
  globalThis.fetch = async (url, init) => {
    if (new URL(String(url)).pathname.endsWith("/conversation/real-web")) {
      if (delay) await delay;
      return Response.json({ current_node: tip, mapping });
    }
    return backend(url, init);
  };
  try {
    mapping["native-answer"].message.status = "in_progress";
    assert.equal((await request("POST", route + "/sync")).statusCode, 409);
    mapping["native-answer"].message.status = "finished_successfully";
    tip = "branch";
    assert.equal((await request("POST", route + "/sync")).statusCode, 409);
    assert.equal(store.getConversation(binding.conversationId).currentNodeId, "local-answer");
    tip = "native-answer";
    const synced = await request("POST", route + "/sync");
    assert.equal(synced.statusCode, 200, synced.body);
    assert.equal(synced.json().imported, 2);
    assert.deepEqual(synced.json().messages.map(({ content }) => content), ["Local question", "Local history", "Native request", "Native answer"]);
    assert.equal(store.getOpenAiTranscript(binding.conversationId), store.fingerprintValue(
      synced.json().messages.map(({ role, content }) => ({ role, content })),
    ));
    assert.equal((await request("POST", route + "/sync")).json().imported, 0);

    let release, started;
    delay = new Promise((resolve) => { release = resolve; });
    const pendingFetch = new Promise((resolve) => { started = resolve; });
    const fixture = globalThis.fetch;
    globalThis.fetch = (url, init) => { started(); return fixture(url, init); };
    const pending = request("POST", route + "/sync");
    await pendingFetch;
    try {
      assert.match((await request("POST", route + "/chat", { prompt: "Concurrent" })).body, /synchroniz/i);
      const edit = await app.inject({
        method: "POST", url: "/v1/chat/completions", headers, payload: {
          model: "auto", metadata: { conversation_id: binding.conversationId }, messages: [
            { role: "user", content: "Unexpected edit" },
            { role: "assistant", content: "Local history" },
            { role: "user", content: "Native request" },
            { role: "assistant", content: "Native answer" },
            { role: "user", content: "Continue prematurely" },
          ],
        },
      });
      assert.equal(edit.statusCode, 409);
      assert.equal(store.getConversation(binding.conversationId).currentNodeId, "native-answer");
      assert.equal(store.listMessages(binding.conversationId)[0].content, "Local question");
    } finally { release(); }
    assert.equal((await pending).statusCode, 200);
    assert.match((await request("POST", route + "/chat", { prompt: "Continue" })).body, /event: done/);
    const turn = sent.find(({ pathname }) => pathname.endsWith("/f/conversation")).body;
    assert.equal(turn.conversation_id, "real-web");
    assert.equal(turn.parent_message_id, "native-answer");
    useAccount("unrelated-user");
    assert.equal((await request("POST", route + "/sync")).statusCode, 404);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
});
