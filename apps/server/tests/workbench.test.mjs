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
});
