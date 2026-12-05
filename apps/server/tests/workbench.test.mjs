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
const { runChat } = await import("../dist/chat-service.js");
const { readWorkbenchNexusReceipts, workbenchNexusPrompt, workbenchNexusTurnReceipts } = await import("../dist/workbench-native.js");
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
test("new conversations use the saved project mode unless explicitly selected", async () => {
  useAccount("workspace-thread-mode");
  const created = await request("POST", "/projects", { name: "Task", defaultThreadMode: "work" });
  assert.equal(created.statusCode, 201);
  const project = created.json();
  assert.equal((await request("GET", "/projects")).json().projects[0].defaultThreadMode, "work");
  const url = `/projects/${project.id}/threads`;
  const first = (await request("POST", url, { title: "Use project mode" })).json();
  assert.equal(first.mode, "work");
  assert.equal((await request("POST", url, { title: "Explicit mode", mode: "chat" })).json().mode, "chat");
  assert.equal((await request("PATCH", `/projects/${project.id}`, { defaultThreadMode: "chat" })).statusCode, 200);
  assert.equal((await request("POST", url, { title: "New project mode" })).json().mode, "chat");
  assert.equal((await request("GET", `/threads/${first.id}`)).json().mode, "work");
});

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

test("only the per-turn NexusDock selection activates an upstream App mention", async () => {
  const account = "workbench-native-opt-in";
  useAccount(account);
  const link = "https://chatgpt.com/apps/nexusdock/asdk_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const instructions = "Discuss a tool without activating it: @NexusDock " + link;
  const project = (await request("POST", "/projects", { name: "Native", instructions })).json();
  const { id } = (await request("POST", `/projects/${project.id}/threads`, { title: "Native selection" })).json();
  const route = `/threads/${id}/chat`;
  const sent = [];
  const savedFetch = globalThis.fetch;
  const backend = stubBackend(account, { sent });
  let receiptLookups = 0;
  globalThis.fetch = async (url, init) => {
    if (!new URL(String(url)).pathname.endsWith("/conversation/upstream-1")) return backend(url, init);
    const turns = sent.filter(({ pathname }) => pathname.endsWith("/f/conversation"));
    const previous = turns[1].body;
    const laterUserId = turns[2]?.body.messages[0].id;
    const userId = previous.messages[0].id;
    const bridge = "api_tool.call_tool";
    const path = "/nexusdock/link_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/agentdock_context";
    const resource_uri = path.replace("/nexusdock", "/asdk_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const node = (id, parent, author, extra = {}) => ({
      parent, message: { id, author, status: "finished_successfully", ...extra },
    });
    const selected = previous.messages[0].content.parts[0].startsWith("@nexusdock");
    receiptLookups++;
    if (receiptLookups === 1) return new Response("Snapshot not ready", { status: 502 });
    assert.equal(selected, true);
    return Response.json({
      current_node: laterUserId ? "assistant-3" : "assistant-2",
      mapping: {
        [userId]: node(userId, "assistant-1", { role: "user" }),
        "native-call": node("native-call", userId, { role: "assistant" }, {
          recipient: bridge,
          metadata: { turn_id: "turn-two", connector_tool_payload: "opaque" },
          content: { content_type: "code", text: JSON.stringify({ path, args: {} }) },
        }),
        "native-response": node("native-response", "native-call", { role: "tool", name: bridge }, {
          metadata: { turn_id: "turn-two", invoked_resource: { app_name: "nexusdock", resource_uri } },
        }),
        "assistant-2": node("assistant-2", "native-response", { role: "assistant" }),
        ...(laterUserId ? {
          [laterUserId]: node(laterUserId, "assistant-2", { role: "user" }),
          "assistant-3": node("assistant-3", laterUserId, { role: "assistant" }),
        } : {}),
      },
    });
  };
  try {
    const prompt = "A handwritten @NexusDock and " + link;
    assert.match((await request("POST", route, { prompt, includeContext: true })).body, /event: done/);
    assert.match((await request("POST", route, { prompt, includeContext: true, useNexusDock: true })).body, /event: done/);
    const actual = sent.filter(({ pathname }) => pathname.endsWith("/f/conversation")).map(({ body }) => body.messages[0].content.parts[0]);
    assert.equal(actual.length, 2);
    assert.doesNotMatch(actual[0], /@nexusdock|https:\/\/chatgpt\.com\/apps/i);
    assert.match(actual[1], /^@nexusdock /i);
    assert.equal(actual[1].match(/@nexusdock/gi)?.length, 1);
    assert.doesNotMatch(actual[1], /https:\/\/chatgpt\.com\/apps/i);
    const messages = (await request("GET", `/threads/${id}`)).json().messages;
    assert.equal(messages[0].content, prompt);
    assert.equal(receiptLookups, 1);
    assert.equal(messages.at(-1).nativeReceipts, undefined);
    assert.match((await request("POST", route, { prompt: "Later ordinary turn" })).body, /event: done/);
    const synced = await request("POST", `/threads/${id}/sync`);
    assert.equal(synced.statusCode, 200, synced.body);
    assert.equal(synced.json().imported, 0);
    const receipt = [{ tool: "agentdock_context", callId: "native-call", resultId: "native-response" }];
    assert.deepEqual(synced.json().messages.find(m => m.content === "reply-2").nativeReceipts, receipt);
    assert.deepEqual((await request("POST", `/threads/${id}/sync`)).json().messages.find(m => m.content === "reply-2").nativeReceipts, receipt);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("handwritten NexusDock App links remain inert with a normalized URL", () => {
  const link = "https://chatgpt.com:443/apps/nexusdock/asdk_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  assert.equal(workbenchNexusPrompt(link, false), "[ChatGPT App link]");
});

test("a repeated native tool call pairs with the explicit result parent", async (t) => {
  for (const tool of ["agentdock_context", "task_manage"]) {
    await t.test(tool, () => {
      const bridge = "api_tool.call_tool";
      const resource = "/asdk_app_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/link_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/" + tool;
      const message = (id, role, extra = {}) => ({
        id, status: "finished_successfully", author: { role }, ...extra,
      });
      const call = (id) => message(id, "assistant", {
        recipient: bridge, metadata: { turn_id: "one", connector_tool_payload: JSON.stringify({ path: resource }) },
      });
      const result = message("result", "tool", {
        author: { role: "tool", name: bridge },
        metadata: { turn_id: "one", invoked_resource: { app_name: "nexusdock", resource_uri: resource } },
      });
      const snapshot = {
        mapping: {
          user: { parent: "root", message: message("user", "user") },
          initial: { parent: "user", message: call("initial") },
          retry: { parent: "initial", message: call("retry") },
          result: { parent: "retry", message: result },
          reply: { parent: "result", message: message("reply", "assistant") },
        },
      };
      const events = workbenchNexusTurnReceipts(snapshot, "reply", "user");
      assert.deepEqual(readWorkbenchNexusReceipts(events), [{ tool, callId: "retry", resultId: "result" }]);
    });
  }
});

test("a completed chat is persisted before the optional native receipt lookup", async () => {
  const account = "native-lookup-cancel";
  useAccount(account);
  const project = store.createWorkbenchProject(account, {name:"Native cancellation",model:"auto",folder:"",instructions:"",memory:""});
  const thread = store.createWorkbenchThread(account, project.id, "Lookup cancellation");
  const { conversationId } = store.getWorkbenchThread(account, thread.id);
  const controller = new AbortController();
  let observed;
  const lookupStarted = new Promise(resolve => { observed = resolve; });
  const savedFetch = globalThis.fetch;
  const backend = stubBackend(account);
  globalThis.fetch = async (url, init) => {
    if (!new URL(String(url)).pathname.endsWith("/conversation/upstream-1")) return backend(url, init);
    observed();
    return new Promise(resolve => init.signal.addEventListener("abort", () => resolve(new Response("aborted", { status: 499 })), { once: true }));
  };
  const result = runChat({ conversationId, prompt: "Device status", useNexusDock: true, signal: controller.signal })
    .then(value => value, error => error);
  try {
    await lookupStarted;
    const beforeAbort = store.getConversation(conversationId);
    const savedReply = store.listMessages(conversationId).at(-1);
    controller.abort();
    await result;
    assert.equal(beforeAbort.conversationId, "upstream-1");
    assert.equal(savedReply.content, "reply-1");
    assert.equal(store.getConversation(conversationId).currentNodeId, "assistant-1");
    assert.equal(store.listMessages(conversationId).at(-1).upstreamNodeId, "assistant-1");
  } finally {
    controller.abort();
    globalThis.fetch = savedFetch;
  }
});

test("a native Project turn waits for an upstream conversation with verified membership", async () => {
  const account = "native-project-first-turn";
  useAccount(account);
  const projectId = "g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const sent = [];
  const backend = stubBackend(account, { sent });
  const savedFetch = globalThis.fetch;
  let provision = false;
  let membership = null;
  let sentTo = "native-conversation";
  const actions = [];
  globalThis.fetch = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith(`/gizmos/${projectId}`)) return Response.json({ gizmo: { gizmo: { id: projectId } } });
    if (pathname.endsWith("/conversation/init")) {
      assert.equal(JSON.parse(init.body).gizmo_id, projectId);
      actions.push("init");
      return Response.json({ default_model_slug: "model-a", ...(provision ? { conversation_id: "native-conversation" } : {}) });
    }
    if (pathname.endsWith("/conversation/native-conversation")) {
      actions.push("verify");
      return Response.json({ conversation_id: "native-conversation", gizmo_id: membership, current_node: "native-root", mapping: { "native-root": { parent: null, message: null } } });
    }
    if (pathname.endsWith("/f/conversation")) {
      actions.push("send");
      const body = JSON.parse(init.body);
      assert.equal(body.conversation_mode.gizmo_id, projectId);
      assert.equal(body.conversation_id, "native-conversation");
      assert.equal(body.parent_message_id, "native-root");
      return new Response(`data: ${JSON.stringify({ p: "", o: "add", v: { conversation_id: sentTo, message: { id: "reply", author: { role: "assistant" }, content: { content_type: "text", parts: ["Reply"] }, status: "finished_successfully" } } })}\n\ndata: [DONE]\n\n`);
    }
    return backend(url, init);
  };
  try {
    const created = await request("POST", "/projects", { name: "Native Project", upstreamProjectId: projectId, instructions: "Local guidance" });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().upstreamMemoryMode, "unknown");
    const { id } = (await request("POST", `/projects/${created.json().id}/threads`, { title: "Native" })).json();
    const route = `/threads/${id}`;
    assert.match((await request("POST", route + "/chat", { prompt: "First", includeContext: true })).body, /event: error/);
    provision = true;
    assert.match((await request("POST", route + "/chat", { prompt: "Second" })).body, /event: error/);
    assert.deepEqual(actions, ["init", "init", "verify"]);
    assert.equal((await request("GET", route)).json().upstreamConversationId, null);
    membership = projectId;
    sentTo = "different-conversation";
    assert.match((await request("POST", route + "/chat", { prompt: "Third" })).body, /event: error/);
    sentTo = "native-conversation";
    assert.match((await request("POST", route + "/chat", { prompt: "Fourth" })).body, /event: done/);
    assert.deepEqual(actions, ["init", "init", "verify", "init", "verify", "send", "verify", "send"]);
    const detail = (await request("GET", route)).json();
    assert.equal(detail.upstreamConversationId, "native-conversation");
    assert.equal(detail.nativeChatUrl, `https://chatgpt.com/g/${projectId}/c/native-conversation`);
    assert.equal(detail.messages.some(({ content }) => content === "Third"), true);
    membership = "g-p-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    assert.equal((await request("POST", route + "/sync")).statusCode, 409);
    assert.match((await request("POST", route + "/chat", { prompt: "Won't send" })).body, /event: error/);
    assert.equal(actions.filter(action => action === "send").length, 2);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("a legacy Thread keeps its conversation and reconciles after a native Project move", async () => {
  const account = "native-project-legacy";
  useAccount(account);
  const projectId = "g-p-cccccccccccccccccccccccccccccccc";
  const sent = [];
  const backend = stubBackend(account, { sent });
  const savedFetch = globalThis.fetch;
  let moved = false;
  globalThis.fetch = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith(`/gizmos/${projectId}`)) return Response.json({ gizmo: { id: projectId } });
    if (pathname.endsWith("/conversation/upstream-1")) return Response.json({
      conversation_id: "upstream-1", gizmo_id: moved ? projectId : null, current_node: "assistant-1", mapping: {},
    });
    return backend(url, init);
  };
  try {
    const project = (await request("POST", "/projects", { name: "Legacy", model: "gpt-test", memory: "Local memory" })).json();
    const { id } = (await request("POST", `/projects/${project.id}/threads`, { title: "Legacy chat" })).json();
    const route = `/threads/${id}`;
    assert.match((await request("POST", route + "/chat", { prompt: "Old message" })).body, /event: done/);
    const before = (await request("GET", route)).json();
    assert.equal((await request("PATCH", `/projects/${project.id}`, { upstreamProjectId: projectId })).statusCode, 200);
    assert.equal((await request("GET", route)).json().upstreamProjectMembership, "unverified");
    assert.match((await request("POST", route + "/chat", { prompt: "Do not send", includeContext: true })).body, /event: error/);
    assert.equal((await request("POST", route + "/sync")).statusCode, 409);
    assert.equal((await request("POST", route + "/bind", { upstreamConversationId: "different-chat" })).statusCode, 409);
    assert.equal(sent.filter(({ pathname }) => pathname.endsWith("/f/conversation")).length, 1);
    moved = true;
    const verified = (await request("POST", route + "/sync")).json();
    assert.equal(verified.upstreamProjectMembership, "verified");
    assert.equal(verified.upstreamConversationId, before.upstreamConversationId);
    assert.deepEqual(verified.messages, before.messages);
    assert.match((await request("POST", route + "/chat", { prompt: "Continue", includeContext: true })).body, /event: done/);
    const next = sent.filter(({ pathname }) => pathname.endsWith("/f/conversation")).at(-1).body;
    assert.equal(next.conversation_id, "upstream-1");
    assert.equal(next.parent_message_id, "assistant-1");
    assert.equal(next.conversation_mode.gizmo_id, projectId);
    assert.equal(next.model, "gpt-test");
    assert.match(next.messages[0].content.parts[0], /Local memory/);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("manual linking imports only the chosen native chat and rejects duplicate Thread bindings", async () => {
  const account = "native-project-attach";
  useAccount(account);
  const projectId = "g-p-dddddddddddddddddddddddddddddddd";
  const savedFetch = globalThis.fetch;
  const sent = [];
  const backend = stubBackend(account, { sent });
  let membership = null;
  let hiddenStatus = "in_progress";
  globalThis.fetch = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith(`/gizmos/${projectId}`)) return Response.json({ id: projectId });
    if (pathname.endsWith("/conversation/native-ui")) {
      const message = (id, role, text) => ({ id, author: { role }, status: "finished_successfully", content: { parts: [text] } });
      return Response.json({
        conversation_id: "native-ui", gizmo_id: membership, current_node: "hidden-tail", mapping: {
          root: { parent: null, message: null },
          user: { parent: "root", message: message("user", "user", "Native prompt") },
          reply: { parent: "user", message: message("reply", "assistant", "Native reply") },
          "hidden-tail": { parent: "reply", message: {
            ...message("hidden-tail", "assistant", "Hidden metadata"), status: hiddenStatus, recipient: "all", end_turn: true,
            content: { content_type: "text", parts: ["Hidden metadata"] }, metadata: { is_visually_hidden_from_conversation: true },
          } },
        },
      });
    }
    return backend(url, init);
  };
  try {
    const project = (await request("POST", "/projects", { name: "Native UI", upstreamProjectId: projectId })).json();
    const makeThread = async (title) => (await request("POST", `/projects/${project.id}/threads`, { title })).json().id;
    const first = await makeThread("First");
    const second = await makeThread("Second");
    const attach = (id) => request("POST", `/threads/${id}/bind`, { upstreamConversationId: "native-ui" });
    assert.equal((await attach(first)).statusCode, 409);
    membership = projectId;
    assert.equal((await attach(first)).statusCode, 409);
    hiddenStatus = "finished_successfully";
    const attached = await attach(first);
    assert.equal(attached.statusCode, 200, attached.body);
    assert.equal(attached.json().imported, 2);
    assert.deepEqual(attached.json().messages.map(({ content }) => content), ["Native prompt", "Native reply"]);
    assert.equal((await attach(first)).json().imported, 0);
    assert.equal((await attach(second)).statusCode, 409);
    assert.equal((await request("GET", `/threads/${second}`)).json().upstreamConversationId, null);
    assert.match((await request("POST", `/threads/${first}/chat`, { prompt: "Continue here" })).body, /event: done/);
    assert.equal(sent.some(({ pathname }) => pathname.endsWith("/conversation/init")), false);
    const providerTurn = sent.find(({ pathname }) => pathname.endsWith("/f/conversation")).body;
    assert.equal(providerTurn.conversation_id, "native-ui");
    assert.equal(providerTurn.parent_message_id, "hidden-tail");
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("explicit sign-in binds a workspace before project use and preserves unassigned legacy history", async () => {
  const user = "user-workbench-profile";
  const owner = "user-workbench-owner";
  const firstWorkspace = "07aff353-8025-4fa5-a1af-c02346b97931";
  const otherWorkspace = "18e72799-d434-484f-9e34-b2b81069d7cb";
  const projectId = "g-p-11111111111111111111111111111111";
  const conversationId = "d29d3a5a-cf92-424d-bed6-31e77cc8a113";
  const legacy = store.createWorkbenchProject("default", { name: "Unassigned", folder: "", model: "auto", instructions: "", memory: "" });
  const encoded = (data) => Buffer.from(JSON.stringify(data)).toString("base64url");
  const credential = (workspace) => `${encoded({ alg: "RS256" })}.${encoded({
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": {
      chatgpt_user_id: user, chatgpt_account_user_id: owner, chatgpt_account_id: workspace,
    },
  })}.fixture-signature`;
  let signingInto = firstWorkspace;
  let workspaceRequests = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/api/auth/session") return Response.json({ accessToken: credential(signingInto) });
    if (pathname === "/backend-api/me") return Response.json({ id: user });
    assert.equal(init.headers["chatgpt-account-id"], firstWorkspace);
    workspaceRequests++;
    if (pathname === "/backend-api/models") return Response.json({ models: [] });
    if (pathname === `/backend-api/gizmos/${projectId}`) {
      return Response.json({ gizmo: { gizmo: { id: projectId, memory_scope: "project_v2" } } });
    }
    if (pathname === `/backend-api/conversation/${conversationId}`) {
      return Response.json({ conversation_id: conversationId, gizmo_id: projectId, current_node: "root", mapping: { root: { parent: null, message: null } } });
    }
    throw new Error(`Unexpected workspace route ${pathname}`);
  };
  const login = () => app.inject({
    method: "POST", url: "/api/session", headers, payload: { sessionToken: "explicit-workbench-session-fixture" },
  });
  try {
    const signedIn = await login();
    assert.equal(signedIn.statusCode, 200, signedIn.body);
    assert.equal(signedIn.json().accountId, owner);
    assert.equal((await app.inject({ url: "/api/models", headers })).statusCode, 200);
    assert.deepEqual((await request("GET", "/projects")).json().projects, []);
    const reloadedStore = await import("../dist/store.js?workspace-owner-restart");
    assert.ok(reloadedStore.getWorkbenchProject("default", legacy.id));
    const project = await request("POST", "/projects", { name: "Scoped", upstreamProjectId: projectId, requireProjectOnlyMemory: true });
    assert.equal(project.statusCode, 201, project.body);
    const newThread = await request("POST", `/projects/${project.json().id}/threads`, { title: "Original" });
    assert.equal(newThread.statusCode, 201, newThread.body);
    const route = `/threads/${newThread.json().id}`;
    const attached = await request("POST", route + "/bind", { upstreamConversationId: conversationId });
    assert.equal(attached.statusCode, 200, attached.body);
    assert.equal(attached.json().upstreamProjectMembership, "verified");
    const requestsBefore = workspaceRequests;
    store.updateMintedToken(credential(otherWorkspace), Date.now() + 3600000, null);
    assert.equal((await app.inject({ url: "/api/models", headers })).statusCode, 409);
    assert.equal((await request("POST", route + "/sync")).statusCode, 409);
    assert.match((await request("POST", route + "/chat", { prompt: "Do not send" })).body, /event: error/);
    assert.equal(workspaceRequests, requestsBefore);
    assert.deepEqual((await request("GET", route)).json().messages, []);
    const oldCredential = credential(firstWorkspace);
    store.updateMintedToken(oldCredential, Date.now() - 1000, null);
    signingInto = otherWorkspace;
    assert.equal((await app.inject({ url: "/api/models", headers })).statusCode, 409);
    assert.equal(store.getSession().cachedAccessToken, oldCredential, "a credential for another workspace must not replace the stored token");
    assert.equal((await login()).statusCode, 200);
    assert.equal((await request("GET", route)).statusCode, 404);
    signingInto = firstWorkspace;
    assert.equal((await login()).statusCode, 200);
    assert.equal((await request("GET", route)).json().upstreamConversationId, conversationId);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a required project-only memory policy fails closed on default and unknown native modes", async () => {
  const account = "native-project-memory";
  useAccount(account);
  const projectId = "g-p-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const sent = [];
  const backend = stubBackend(account, { sent });
  const savedFetch = globalThis.fetch;
  let mode;
  let scope;
  globalThis.fetch = async (url, init) => {
    if (new URL(String(url)).pathname.endsWith(`/gizmos/${projectId}`)) {
      return Response.json({ gizmo: { gizmo: { id: projectId, memory_mode: mode, memory_scope: scope } } });
    }
    return backend(url, init);
  };
  try {
    const created = await request("POST", "/projects", { name: "Isolated", upstreamProjectId: projectId, requireProjectOnlyMemory: true });
    assert.equal(created.statusCode, 201);
    const { id } = (await request("POST", `/projects/${created.json().id}/threads`, { title: "Isolated" })).json();
    const chat = () => request("POST", `/threads/${id}/chat`, { prompt: "Keep inside Project" });
    const status = async () => (await request("GET", `/projects/${created.json().id}/native`)).json().upstreamMemoryMode;
    assert.match((await chat()).body, /has not confirmed project-only memory/);
    scope = "global";
    mode = "project_only";
    assert.equal(await status(), "default");
    assert.match((await chat()).body, /has not confirmed project-only memory/);
    scope = "future_mode";
    assert.equal(await status(), "unknown");
    assert.match((await chat()).body, /has not confirmed project-only memory/);
    assert.equal(sent.some(({ pathname }) => pathname.endsWith("/conversation/init")), false);
    scope = undefined;
    assert.equal(await status(), mode);
    scope = "project_v2";
    mode = "default";
    assert.equal(await status(), "project_only");
    assert.match((await chat()).body, /did not allocate an empty Project conversation/);
    assert.equal(sent.some(({ pathname }) => pathname.endsWith("/conversation/init")), true);
    assert.equal(sent.some(({ pathname }) => pathname.endsWith("/f/conversation")), false);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("explicitly restoring legacy Threads verifies the entire selection and retains its original identities", async () => {
  const account = "recover-workbench-threads";
  useAccount(account);
  const projectId = "g-p-22222222222222222222222222222222";
  const otherProjectId = "g-p-33333333333333333333333333333333";
  const ids = ["5e44191d-cd15-4221-aa33-7bced62c8561", "58bc3825-24bf-4822-b1d8-7bb64daa3665", "70d81919-33bd-4f9f-9154-f46a11da49a7"];
  const legacy = ids.map((id, index) => {
    const oldProject = store.createWorkbenchProject("default", { name: "Old " + index, folder: "", model: "old-model", instructions: "old-context", memory: "" });
    const thread = store.createWorkbenchThread("default", oldProject.id, "Original " + index);
    const local = store.getWorkbenchThread("default", thread.id).conversationId;
    store.updateConversation({ ...store.getConversation(local), conversationId: id, currentNodeId: "answer", initialized: true });
    const user = store.addMessage({ conversationId: local, upstreamNodeId: "question", role: "user", content: "Original prompt", status: "done", events: [] });
    const answer = store.addMessage({ conversationId: local, upstreamNodeId: "answer", role: "assistant", content: "Original reply", status: "finished_successfully", events: [] });
    return { thread, local, messageIds: [user.id, answer.id] };
  });
  let wrongProject = true;
  let wrongBranch = false;
  const upstreamRequests = [];
  const original = globalThis.fetch;
  const backend = stubBackend(account);
  globalThis.fetch = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    upstreamRequests.push(init?.method ?? "GET");
    if (pathname === "/api/auth/session") {
      const claims = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
      return Response.json({ accessToken: `header.${claims}.signature` });
    }
    if (pathname.endsWith(`/gizmos/${projectId}`)) return Response.json({ id: projectId, memory_scope: "project_v2" });
    const id = ids.find((item) => pathname.endsWith("/conversation/" + item));
    if (!id) return backend(url, init);
    const membership = id === ids[1] && wrongProject ? otherProjectId : projectId;
    const wrong = id === ids[1] && wrongBranch;
    const tip = id === ids[1] ? "next-answer" : "answer";
    const message = (node, role) => ({ id: node, author: { role }, status: "finished_successfully", content: { parts: [node] } });
    return Response.json({ conversation_id: id, gizmo_id: membership, current_node: tip, mapping: {
      root: { parent: null, message: null },
      question: { parent: "root", message: message("question", "user") },
      answer: { parent: "question", message: message("answer", "assistant") },
      "next-user": { parent: wrong ? "root" : "answer", message: message("next-user", "user") },
      "next-answer": { parent: "next-user", message: message("next-answer", "assistant") },
    } });
  };
  try {
    const signIn = await app.inject({ method: "POST", url: "/api/session", headers, payload: { sessionToken: "explicit-legacy-restore-fixture-owner" } });
    assert.equal(signIn.statusCode, 200, signIn.body);
    assert.equal(signIn.json().accountId, account);
    const reloadedStore = await import("../dist/store.js?workbench-restore-restart");
    for (const item of legacy) assert.ok(reloadedStore.getWorkbenchThread("default", item.thread.id));
    const target = (await request("POST", "/projects", { name: "Verified archive", upstreamProjectId: projectId, requireProjectOnlyMemory: true })).json();
    const restore = () => request("POST", `/projects/${target.id}/restore-threads`, { conversationIds: ids.slice(0, 2) });
    assert.equal((await restore()).statusCode, 409);
    for (const item of legacy) assert.ok(store.getWorkbenchThread("default", item.thread.id));
    wrongProject = false;
    wrongBranch = true;
    assert.equal((await restore()).statusCode, 409);
    for (const item of legacy) assert.ok(store.getWorkbenchThread("default", item.thread.id));
    wrongBranch = false;
    const first = await restore();
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json().threads, [
      { ...legacy[0].thread, updatedAt: store.getConversation(legacy[0].local).updatedAt, upstreamConversationId: ids[0], needsSync: false },
      { ...legacy[1].thread, updatedAt: store.getConversation(legacy[1].local).updatedAt, upstreamConversationId: ids[1], needsSync: true },
    ]);
    assert.deepEqual((await restore()).json(), first.json());
    assert.ok(store.getWorkbenchThread("default", legacy[2].thread.id));
    for (const item of legacy.slice(0, 2)) {
      const detail = await request("GET", `/threads/${item.thread.id}`);
      assert.equal(detail.json().thread.projectId, target.id);
      assert.equal(detail.json().upstreamProjectMembership, "verified");
      assert.equal(detail.json().model, "old-model");
      assert.deepEqual(detail.json().messages.map(({ id }) => id), item.messageIds);
      assert.equal(store.getWorkbenchThread(account, item.thread.id).conversationId, item.local);
      assert.equal(store.getWorkbenchThread("default", item.thread.id), undefined);
    }
    assert.ok(upstreamRequests.every((method) => method === "GET"));
  } finally {
    globalThis.fetch = original;
  }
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

test("sync upgrades a verified legacy task receipt without importing a duplicate reply", async () => {
  const account = "older-native-task-receipt";
  useAccount(account);
  const project = (await request("POST", "/projects", { name: "Task query history" })).json();
  const thread = store.createWorkbenchThread(account, project.id, "Original query");
  const { conversationId } = store.getWorkbenchThread(account, thread.id);
  store.updateConversation({ ...store.getConversation(conversationId), conversationId: "task-query-original", currentNodeId: "answer" });
  const marker = "workbench_nexus_verified";
  store.addMessage({ conversationId, upstreamNodeId: "query", role: "user", status: "done", content: "Read the task", events: [] });
  store.addMessage({ conversationId, upstreamNodeId: "answer", role: "assistant", status: "done", content: "Task read", events: [
    { kind: "tool", name: "task_manage", status: marker, messageId: "result", raw: { callId: "call", resultId: "result" } },
  ] });
  const path = "/asdk_app_" + "a".repeat(32) + "/link_" + "b".repeat(32) + "/task_manage";
  const args = { node_id: "node_task_source", task_id: "tsk_fedcba9876543210", action: "get" };
  const turn_id = "native-query-turn";
  const node = (id, parent, role, extra = {}) => ({ parent, message: { id, status: "finished_successfully", author: { role }, ...extra } });
  const mapping = {
    query: node("query", "root", "user", { content: { parts: ["Read the task"] } }),
    call: node("call", "query", "assistant", { recipient: "api_tool.call_tool", metadata: { turn_id, connector_tool_payload: { path, args } } }),
    result: node("result", "call", "tool", { author: { role: "tool", name: "api_tool.call_tool" },
      metadata: { turn_id, invoked_resource: { app_name: "nexusdock", resource_uri: path } } }),
    answer: node("answer", "result", "assistant", { recipient: "all", end_turn: true, content: { content_type: "text", parts: ["Task read"] } }),
  };
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = (url, init) => new URL(String(url)).pathname.endsWith("/conversation/task-query-original")
    ? Promise.resolve(Response.json({ current_node: "answer", mapping }))
    : stubBackend(account)(url, init);
  try {
    const expected = [{ tool: "task_manage", callId: "call", resultId: "result", nodeId: args.node_id, taskId: args.task_id, action: "get" }];
    for (let repeat = 0; repeat < 2; repeat++) {
      const synced = await request("POST", `/threads/${thread.id}/sync`);
      assert.equal(synced.statusCode, 200, synced.body);
      assert.equal(synced.json().imported, 0);
      assert.deepEqual(synced.json().messages.map(({ content }) => content), ["Read the task", "Task read"]);
      assert.deepEqual(synced.json().messages[1].nativeReceipts, expected);
    }
    assert.equal(store.getConversation(conversationId).currentNodeId, "answer");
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
