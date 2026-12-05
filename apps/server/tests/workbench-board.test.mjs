import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "mirror-workbench-board-"));
process.env.MIRROR_DATA_DIR = dir;
process.env.MIRROR_WORKBENCH_ONLY = "1";
process.env.MIRROR_API_KEY = "board-fixture-key";

const { buildApp } = await import("../dist/index.js");
const { saveVerifiedSession, deleteConversation, getWorkbenchThread, updateConversation, getConversation,
  createWorkbenchProject, setWorkbenchVerifiedProject, addMessage, updateMintedToken } = await import("../dist/store.js");
const { ChatGptBackendClient } = await import("@mirror/protocol");
const { migrateDatabase } = await import("../dist/schema.js");
const app = await buildApp();
const headers = { host: "localhost", authorization: "Bearer board-fixture-key" };
const request = (method, suffix, payload, auth = headers) => app.inject({ method, url: "/api/workbench" + suffix, headers: auth, payload });
function useAccount(account) { saveVerifiedSession("synthetic-" + account, account, "board-fixture"); }
async function createProject(name) {
  const result = await request("POST", "/projects", { name });
  assert.equal(result.statusCode, 201, result.body);
  return result.json();
}
async function createThread(project, title, options = {}) {
  const result = await request("POST", `/projects/${project.id}/threads`, { title, ...options });
  assert.equal(result.statusCode, 201, result.body);
  return result.json();
}

test.after(async () => {
  await app.close();
  rmSync(dir, { force: true, recursive: true });
});

test.describe("server / native workbench board", () => {
  test("links an official task straight to a verified original conversation and derives its Project", async (t) => {
    const account = "official-conversation-owner";
    const nativeProject = "g-p-" + "a".repeat(32);
    const nodeId = "node_official_link";
    const taskId = "tsk_ab1234567890abcd";
    const upstreamConversationId = "official-original-chat";
    const recorded = "2026-12-04T18:00:00Z";
    const evidenceFile = path.join(dir, "official-conversation-fixture.json");
    writeFileSync(evidenceFile, JSON.stringify([{ accountId: account, projectId: null,
      sources: [{ nodeId, name: "Official device", state: "read", observedAt: recorded, limitReached: false,
        tasks: [{ id: taskId, title: "Existing official plan", status: "active", completedSteps: 2, totalSteps: 5,
          review: "not_started", observedAt: recorded }] }],
    }]));
    const previous = process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE;
    process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE = evidenceFile;
    try {
      useAccount(account);
      updateMintedToken("test-access", Date.now() + 3_600_000, null);
      t.mock.method(ChatGptBackendClient.prototype, "fetchMe", async () => ({}));
      t.mock.method(ChatGptBackendClient.prototype, "confirmAccountOwner", (id) => id === account);
      t.mock.method(ChatGptBackendClient.prototype, "fetchGizmo", async (id) => ({ id, display: { name: "Actual Project" } }));
      t.mock.method(ChatGptBackendClient.prototype, "fetchConversation", async (id) => ({
        id, gizmo_id: nativeProject, title: "Original specification", current_node: "answer",
        mapping: { root: { parent: null },
          user: { parent: "root", message: { id: "user", author: { role: "user" }, status: "finished_successfully", content: { parts: ["Original request"] } } },
          answer: { parent: "user", message: { id: "answer", author: { role: "assistant" }, status: "finished_successfully", content: { parts: ["Plan"] } } },
        },
      }));
      const input = { nodeId, taskId, upstreamConversationId };
      const saved = await request("POST", "/board/official/assign", input);
      assert.equal(saved.statusCode, 200, saved.body);
      const task = saved.json();
      assert.equal(task.progress, 40);
      const duplicate = await request("POST", "/board/official/assign", input);
      assert.equal(duplicate.statusCode, 200, duplicate.body);
      assert.equal(duplicate.json().id, task.id);
      assert.equal((await request("POST", "/board/official/assign", { ...input, upstreamConversationId: "another-chat" })).statusCode, 409);
      const board = (await request("GET", "/board")).json();
      assert.equal(board.projects.length, 1);
      assert.equal(board.projects[0].name, "Actual Project");
      assert.equal(board.projects[0].threads.length, 1);
      assert.equal(board.tasks.length, 1);
      const thread = (await request("GET", `/threads/${task.threadId}`)).json();
      assert.equal(thread.upstreamConversationId, upstreamConversationId);
      assert.equal(thread.upstreamProjectMembership, "verified");
      assert.deepEqual(thread.messages.map(({ content }) => content), ["Original request", "Plan"]);
      const official = (await request("GET", "/board/official")).json();
      assert.equal(official.unassigned.length, 0);
      assert.equal(official.tasks[0].taskId, taskId);
      assert.equal(official.tasks[0].threadId, task.threadId);
      assert.equal(official.tasks[0].enabled, false);
    } finally {
      if (previous === undefined) delete process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE;
      else process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE = previous;
    }
  });

  test("lists one page of active native conversation summaries for the verified session", async (t) => {
    useAccount("verified-board-conversations");
    updateMintedToken("test-access", Date.now() + 3_600_000, null);
    const at = "2026-12-03T18:00:00Z";
    const project = "g-p-" + "1".repeat(32);
    const item = { id: "current-chat", title: "Today", updateTime: at, gizmoId: project };
    const fetchPage = t.mock.method(ChatGptBackendClient.prototype, "fetchConversations", async () => ({
      items: [item, { ...item, id: "archived", isArchived: true }, { ...item, id: "invalid/path" },
        { ...item, id: "unstamped", updateTime: "unknown" }, { ...item, id: "current-chat" }],
      total: 150,
    }));
    const authFailure = await request("GET", "/board/recent-conversations", undefined, { host: "localhost" });
    assert.equal(authFailure.statusCode, 401);
    const result = await request("GET", "/board/recent-conversations");
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.deepEqual(result.json().items, [
      { id: item.id, title: item.title, updatedAt: at, upstreamProjectId: project,
        nativePath: `https://chatgpt.com/g/${project}/c/${item.id}` },
    ]);
    assert.equal(fetchPage.mock.callCount(), 1);
    assert.deepEqual(fetchPage.mock.calls[0].arguments[0], { offset: 0, limit: 50, archived: false, requireActivityTime: true });
  });

  test("registers an existing native Project conversation as a task once and keeps its upstream thread", async (t) => {
    const account = "native-intake-owner";
    const nativeProject = "g-p-" + "3".repeat(32);
    const nativeConversation = "f197cabd-4156-499d-ab14-01722219622a";
    useAccount(account);
    updateMintedToken("test-access", Date.now() + 3_600_000, null);
    t.mock.method(ChatGptBackendClient.prototype, "fetchMe", async () => ({}));
    t.mock.method(ChatGptBackendClient.prototype, "confirmAccountOwner", (id) => id === account);
    t.mock.method(ChatGptBackendClient.prototype, "fetchGizmo", async (id) => ({ id, memory_scope: "project_v2" }));
    const reply = { id: nativeConversation, gizmo_id: nativeProject, title: "Original Chat",
      current_node: "answer", mapping: {
        root: { parent: null },
        user: { parent: "root", message: { id: "user", author: { role: "user" }, status: "finished_successfully", content: { parts: ["Check the release"] } } },
        answer: { parent: "user", message: { id: "answer", author: { role: "assistant" }, status: "finished_successfully", content: { parts: ["Verified"] } } },
      } };
    let snapshot = reply;
    t.mock.method(ChatGptBackendClient.prototype, "fetchConversation", async () => snapshot);

    const intake = { title: "Finish validating the release", source: { upstreamConversationId: nativeConversation },
      project: { name: "Release", upstreamProjectId: nativeProject }, dueDate: "2026-12-08" };
    const wrong = await request("POST", "/board/conversation-tasks", {
      ...intake, project: { name: "Incorrect", upstreamProjectId: "g-p-" + "4".repeat(32) },
    });
    assert.equal(wrong.statusCode, 409);
    assert.deepEqual((await request("GET", "/board")).json().projects, []);
    snapshot = { ...reply, current_node: "user" };
    assert.equal((await request("POST", "/board/conversation-tasks", intake)).statusCode, 409);
    assert.deepEqual((await request("GET", "/board")).json().projects, []);
    snapshot = reply;
    const responses = await Promise.all([
      request("POST", "/board/conversation-tasks", intake), request("POST", "/board/conversation-tasks", intake),
    ]);
    assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 201]);
    const first = responses.find((response) => response.statusCode === 201);
    const task = first.json();
    assert.equal(task.state, "planned");
    assert.equal(task.dueDate, "2026-12-08");
    assert.ok(task.threadId);
    const second = responses.find((response) => response.statusCode === 200);
    assert.deepEqual(second.json(), task);
    const board = (await request("GET", "/board")).json();
    assert.equal(board.projects.length, 1);
    assert.equal(board.projects[0].threads.length, 1);
    assert.equal(board.tasks.length, 1);
    const original = (await request("GET", `/threads/${task.threadId}`)).json();
    assert.equal(original.upstreamConversationId, nativeConversation);
    assert.equal(original.upstreamProjectMembership, "verified");
    assert.deepEqual(original.messages.map(({ content }) => content), ["Check the release", "Verified"]);
  });

  test("registers a standalone native conversation in a local project with the original ID", async (t) => {
    const account = "standalone-intake-owner";
    const id = "f197cabd-4156-499d-ab14-01722219622b";
    useAccount(account);
    updateMintedToken("test-access", Date.now() + 3_600_000, null);
    t.mock.method(ChatGptBackendClient.prototype, "fetchMe", async () => ({}));
    t.mock.method(ChatGptBackendClient.prototype, "confirmAccountOwner", (candidate) => candidate === account);
    const project = await createProject("Standalone");
    t.mock.method(ChatGptBackendClient.prototype, "fetchConversation", async () => ({
      conversation_id: id, gizmo_id: null, title: "Original",
      current_node: "answer", mapping: {
        root: { parent: null },
        user: { parent: "root", message: { id: "user", author: { role: "user" }, status: "finished_successfully", content: { parts: ["Ask"] } } },
        answer: { parent: "user", message: { id: "answer", author: { role: "assistant" }, status: "finished_successfully", content: { parts: ["Reply"] } } },
      },
    }));
    const created = await request("POST", "/board/conversation-tasks",
      { title: "Follow up", source: { upstreamConversationId: id }, project: { id: project.id } });
    assert.equal(created.statusCode, 201, created.body);
    const thread = (await request("GET", `/threads/${created.json().threadId}`)).json();
    assert.equal(thread.upstreamConversationId, id);
    assert.equal(thread.upstreamProjectMembership, "unbound");
    assert.deepEqual(thread.messages.map(({ content }) => content), ["Ask", "Reply"]);
  });

  test("attaches a verified original conversation to an existing task without modifying its progress", async (t) => {
    const account = "existing-task-owner";
    const id = "f197cabd-4156-499d-ab14-01722219622c";
    const upstreamProjectId = "g-p-" + "7".repeat(32);
    useAccount(account);
    updateMintedToken("test-access", Date.now() + 3_600_000, null);
    t.mock.method(ChatGptBackendClient.prototype, "fetchMe", async () => ({}));
    t.mock.method(ChatGptBackendClient.prototype, "confirmAccountOwner", (candidate) => candidate === account);
    t.mock.method(ChatGptBackendClient.prototype, "fetchGizmo", async (id) => ({ id, memory_scope: "project_v2" }));
    let nativeProject = "g-p-" + "8".repeat(32);
    const fetchConversation = t.mock.method(ChatGptBackendClient.prototype, "fetchConversation", async (conversationId) => ({
      id: conversationId, gizmo_id: nativeProject, title: "Original project conversation",
      current_node: "answer", mapping: {
        root: { parent: null },
        user: { parent: "root", message: { id: "user", author: { role: "user" }, status: "finished_successfully", content: { parts: ["Plan the handoff"] } } },
        answer: { parent: "user", message: { id: "answer", author: { role: "assistant" }, status: "finished_successfully", content: { parts: ["Handoff summary"] } } },
      },
    }));
    const project = createWorkbenchProject(account, { name: "Task", folder: "", model: "auto", instructions: "", memory: "", upstreamProjectId });
    const metadata = { title: "Finish acceptance", state: "review", progress: 60, dueDate: "2026-12-08" };
    const created = await request("POST", `/board/projects/${project.id}/tasks`, metadata);
    assert.equal(created.statusCode, 201, created.body);
    const originalTask = created.json();
    const target = `/board/tasks/${originalTask.id}/original-conversation`;
    const source = { upstreamConversationId: id };

    assert.equal((await request("PUT", target, source)).statusCode, 409);
    assert.equal((await request("GET", "/board")).json().projects[0].threads.length, 0);
    nativeProject = upstreamProjectId;
    const results = await Promise.all([request("PUT", target, source), request("PUT", target, source)]);
    for (const response of results) assert.equal(response.statusCode, 200, response.body);
    const linked = results[0].json();
    assert.deepEqual(results[1].json(), linked);
    assert.deepEqual(linked, { ...originalTask, ...metadata, threadId: linked.threadId, updatedAt: linked.updatedAt });
    assert.ok(linked.threadId);
    const thread = (await request("GET", `/threads/${linked.threadId}`)).json();
    assert.equal(thread.upstreamConversationId, id);
    assert.equal(thread.upstreamProjectMembership, "verified");
    assert.deepEqual(thread.messages.map(({ content }) => content), ["Plan the handoff", "Handoff summary"]);

    const otherThread = await createThread(project, "A different local conversation");
    assert.equal((await request("PUT", target, { threadId: otherThread.id })).statusCode, 409);
    assert.equal((await request("PUT", target, { upstreamConversationId: id + "-other" })).statusCode, 409);
    const secondTask = (await request("POST", `/board/projects/${project.id}/tasks`, { title: "Another task" })).json();
    const localLink = await request("PUT", `/board/tasks/${secondTask.id}/original-conversation`, { threadId: linked.threadId });
    assert.equal(localLink.statusCode, 200, localLink.body);
    assert.equal(localLink.json().threadId, linked.threadId);
    const board = (await request("GET", "/board")).json();
    assert.equal(board.tasks.length, 2);
    assert.equal(board.projects[0].threads.length, 2);
    assert.equal(board.tasks.find((task) => task.id === originalTask.id).threadId, linked.threadId);

    const followUp = `/board/tasks/${originalTask.id}/follow-up-conversations`;
    const followUpId = "f197cabd-4156-499d-ab14-01722219622f";
    nativeProject = "g-p-" + "8".repeat(32);
    assert.equal((await request("PUT", followUp, { upstreamConversationId: followUpId })).statusCode, 409);
    nativeProject = upstreamProjectId;
    assert.equal((await request("PUT", followUp, { upstreamConversationId: followUpId })).statusCode, 200);
    const reloaded = (await request("GET", "/board")).json();
    const savedFollowUp = reloaded.projects[0].threads.find((item) => item.upstreamConversationId === followUpId);
    assert.ok(savedFollowUp);
    assert.deepEqual(reloaded.tasks.find((task) => task.id === originalTask.id), {
      ...linked, followUpThreadIds: [savedFollowUp.id],
    });

    useAccount("some-other-task-owner");
    const fetchCount = fetchConversation.mock.callCount();
    assert.equal((await request("PUT", target, source)).statusCode, 404);
    assert.equal(fetchConversation.mock.callCount(), fetchCount);
  });

  test("links follow-up conversations to one task without changing its original thread or checkpoint", async () => {
    useAccount("cross-conversation-task-owner");
    const project = await createProject("Release acceptance");
    const other = await createProject("Unrelated project");
    const [original, followUp, external] = await Promise.all([
      createThread(project, "Original acceptance"), createThread(project, "Second review"),
      createThread(other, "Outside this task"),
    ]);
    const task = (await request("POST", `/board/projects/${project.id}/tasks`, {
      title: "Finish the same acceptance", threadId: original.id, state: "in_progress", progress: 50,
    })).json();
    const endpoint = `/board/tasks/${task.id}/follow-up-conversations`;
    assert.equal((await request("PUT", endpoint, { threadId: external.id })).statusCode, 409);
    for (const response of await Promise.all([
      request("PUT", endpoint, { threadId: original.id }),
      request("PUT", endpoint, { threadId: followUp.id }),
      request("PUT", endpoint, { threadId: followUp.id }),
    ])) assert.equal(response.statusCode, 200, response.body);

    const intake = await request("POST", "/board/conversation-tasks", { title: task.title, source: { threadId: followUp.id } });
    assert.equal(intake.statusCode, 200, intake.body);
    assert.equal(intake.json().id, task.id);
    const board = (await request("GET", "/board")).json();
    assert.deepEqual(board.tasks, [{ ...task, followUpThreadIds: [followUp.id] }]);
    useAccount("other-cross-conversation-owner");
    assert.equal((await request("PUT", endpoint, { threadId: followUp.id })).statusCode, 404);
    assert.deepEqual((await request("GET", "/board")).json().tasks, []);
  });

  test("starts a task from a local project Thread without creating another conversation", async () => {
    useAccount("local-intake-owner");
    const project = await createProject("Notes");
    const thread = await createThread(project, "Original notes");
    const intake = { title: "Act on the original notes", source: { threadId: thread.id } };
    const result = await request("POST", "/board/conversation-tasks", intake);
    assert.equal(result.statusCode, 201, result.body);
    assert.equal(result.json().threadId, thread.id);
    assert.equal(result.json().projectId, project.id);
    assert.equal((await request("POST", "/board/conversation-tasks", intake)).json().id, result.json().id);
    assert.equal((await request("GET", "/board")).json().projects[0].threads.length, 1);
    useAccount("other-intake-owner");
    assert.equal((await request("POST", "/board/conversation-tasks", intake)).statusCode, 404);
  });

  test("the shared coordination link resolves a unique verified Task Project conversation", async () => {
    const owner = "board-task-coordination";
    const upstreamProjectId = "g-p-" + "1".repeat(32);
    const upstream = "11111111-aaaa-4333-8444-555bbbbbcdef";
    useAccount(owner);
    const project = createWorkbenchProject(owner, { name: "Task", folder: "", model: "auto", instructions: "", memory: "", upstreamProjectId });
    const thread = await createThread(project, "Existing shared thread");
    const { conversationId } = getWorkbenchThread(owner, thread.id);
    updateConversation({ ...getConversation(conversationId), conversationId: upstream });
    assert.equal((await request("GET", "/board")).json().coordination, undefined);
    const actualUserTurn = addMessage({ conversationId, role: "user", status: "done", upstreamNodeId: null, content: "Follow up", events: [] });
    addMessage({ conversationId, role: "assistant", status: "completed", upstreamNodeId: null, content: "Answer", events: [] });
    setWorkbenchVerifiedProject(conversationId, upstreamProjectId);
    const board = (await request("GET", "/board")).json();
    assert.equal(board.projects[0].threads[0].lastUserMessageAt, actualUserTurn.createdAt);
    assert.deepEqual(board.coordination, {
      threadId: thread.id, title: thread.title, nativePath: `https://chatgpt.com/g/${upstreamProjectId}/c/${upstream}`,
    });
    const developmentThread = await createThread(project, "Original development thread");
    const development = getWorkbenchThread(owner, developmentThread.id);
    updateConversation({ ...getConversation(development.conversationId), conversationId: "99911111-aaaa-4333-8444-555bbbbbcdef" });
    addMessage({ conversationId: development.conversationId, role: "user", status: "completed", upstreamNodeId: null, content: "Original request", events: [] });
    setWorkbenchVerifiedProject(development.conversationId, upstreamProjectId);
    assert.equal((await request("GET", "/board")).json().coordination, undefined);
    const tracked = await request("POST", `/board/projects/${project.id}/tasks`, { title: "Development task" });
    assert.equal(tracked.statusCode, 201, tracked.body);
    const linked = await request("PUT", `/board/tasks/${tracked.json().id}/original-conversation`, { threadId: developmentThread.id });
    assert.equal(linked.statusCode, 200, linked.body);
    assert.deepEqual((await request("GET", "/board")).json().coordination, board.coordination);
    useAccount("other-task-coordination-owner");
    assert.equal((await request("GET", "/board")).json().coordination, undefined);
  });

  test("projects only verified task queries from the account's existing coordination Thread", async () => {
    const owner = "board-task-query-receipts-owner";
    const upstreamProjectId = "g-p-" + "a".repeat(32);
    const upstream = "bbaaaaaa-aaaa-4333-8444-555bbbbbcdef";
    useAccount(owner);
    const project = createWorkbenchProject(owner, { name: "Task", folder: "", model: "auto", instructions: "", memory: "", upstreamProjectId });
    const thread = await createThread(project, "Existing shared thread");
    const { conversationId } = getWorkbenchThread(owner, thread.id);
    updateConversation({ ...getConversation(conversationId), conversationId: upstream });
    setWorkbenchVerifiedProject(conversationId, upstreamProjectId);
    const taskId = "tsk_1234567890abcdef";
    const nodeId = "node_query_source";
    const verified = (resultId, action = "get", sourceNode = nodeId) => ({
      kind: "tool", name: "task_manage", status: "workbench_nexus_verified",
      raw: { resultId, callId: "call-" + resultId, action, taskId, nodeId: sourceNode },
    });
    addMessage({ conversationId, role: "assistant", status: "done", upstreamNodeId: "older-reply", content: "Private reply", events: [verified("result-old")] });
    const current = addMessage({ conversationId, role: "assistant", status: "done", upstreamNodeId: "newer-reply", content: "Private reply", events: [
      verified("result-current"), verified("other-result", "get", "node_other_source"), verified("mutation-result", "checkpoint"),
      { ...verified("unverified-result"), status: "done" },
    ] });
    addMessage({ conversationId, role: "assistant", status: "streaming", upstreamNodeId: null, content: "", events: [verified("draft-result")] });
    const board = (await request("GET", "/board")).json();
    assert.deepEqual(board.coordination.taskQueries, [
      { nodeId: "node_other_source", taskId, resultId: "other-result", recordedAt: current.createdAt },
      { nodeId, taskId, resultId: "result-current", recordedAt: current.createdAt },
    ]);
    assert.doesNotMatch(JSON.stringify(board.coordination), /Private reply|result-old|mutation-result|draft-result/);
    useAccount("other-task-receipts-owner");
    assert.equal((await request("GET", "/board")).json().coordination, undefined);
  });

  test("a migrated legacy project and Thread receive only board defaults", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        PRAGMA user_version = 6;
        CREATE TABLE workbench_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE workbench_threads (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL);
        CREATE TABLE workbench_follow_receipts (
          idempotency_key TEXT PRIMARY KEY, scope_hash TEXT NOT NULL, state TEXT NOT NULL,
          reason TEXT, updated_at TEXT NOT NULL, nexus_tool_verified INTEGER, dispatch_owner TEXT
        );
        INSERT INTO workbench_projects VALUES ('p', 'Legacy project');
        INSERT INTO workbench_threads VALUES ('t', 'p', 'Legacy Thread');
        INSERT INTO workbench_follow_receipts VALUES ('legacy', 'scope', 'uncertain', 'outcome_unknown', '2026-12-03', NULL, NULL);
      `);
      migrateDatabase(db);
      const project = db.prepare("SELECT name, repository, branch, local_commit AS localCommit FROM workbench_projects").get();
      const thread = db.prepare("SELECT title, mode FROM workbench_threads").get();
      assert.deepEqual({ ...project }, { name: "Legacy project", repository: null, branch: "main", localCommit: null });
      assert.deepEqual({ ...thread }, { title: "Legacy Thread", mode: "chat" });
      const legacy = db.prepare(`SELECT state, upstream_user_id AS userMessageId, nexus_proofs_json AS proofs
        FROM workbench_follow_receipts WHERE idempotency_key='legacy'`).get();
      assert.deepEqual({ ...legacy }, { state: "uncertain", userMessageId: null, proofs: "[]" });
      assert.equal(db.prepare("SELECT count(*) AS n FROM workbench_board_tasks").get().n, 0);
    } finally {
      db.close();
    }
  });

  test("the board joins existing Projects and Threads and persists task and repository edits", async () => {
    const account = "board-edit-owner";
    useAccount(account);
    assert.equal((await request("GET", "/board", undefined, { host: "localhost" })).statusCode, 401);
    const project = await createProject("Workbench Project");
    const normal = await createThread(project, "Chat Thread");
    const work = await createThread(project, "Work Thread", { mode: "work" });
    const binding = getWorkbenchThread(account, work.id);
    updateConversation({ ...getConversation(binding.conversationId), conversationId: "work-upstream" });
    assert.equal(normal.mode, "chat");
    assert.equal((await request("GET", `/threads/${work.id}`)).json().thread.mode, "work");
    assert.equal((await request("POST", `/projects/${project.id}/threads`, { title: "Invalid", mode: "worker" })).statusCode, 400);

    const settings = { repository: "https://github.com/example/mirror", branch: "feature/board", localCommit: "abcdef1234" };
    const saved = await request("PATCH", `/board/projects/${project.id}`, settings);
    assert.equal(saved.statusCode, 200, saved.body);
    for (const [key, value] of Object.entries(settings)) assert.equal(saved.json()[key], value);
    assert.equal((await request("PATCH", `/board/projects/${project.id}`, { repository: "javascript:alert(1)" })).statusCode, 400);

    const created = await request("POST", `/board/projects/${project.id}/tasks`, { title: "Plan a milestone", threadId: work.id, dueDate: "2028-02-29" });
    assert.equal(created.statusCode, 201, created.body);
    const task = created.json();
    assert.equal(task.state, "planned");
    assert.equal(task.progress, 0);
    const edit = await request("PATCH", `/board/tasks/${task.id}`, { title: "Review milestone", state: "review", progress: 80, dueDate: null });
    assert.equal(edit.statusCode, 200, edit.body);
    const board = await request("GET", "/board");
    assert.equal(board.statusCode, 200, board.body);
    const snapshot = board.json();
    assert.deepEqual(snapshot.tasks, [edit.json()]);
    assert.equal(snapshot.tasks[0].threadId, work.id);
    assert.equal(snapshot.tasks[0].dueDate, null);
    assert.equal(snapshot.tasks[0].progress, 80);
    assert.equal(snapshot.projects[0].repository, settings.repository);
    assert.equal(snapshot.projects[0].upstreamProjectId, null);
    assert.deepEqual(snapshot.projects[0].threads.map(({ id, title, mode, upstreamConversationId }) => ({ id, title, mode, upstreamConversationId })).sort((a, b) => a.title.localeCompare(b.title)), [
      { id: normal.id, title: "Chat Thread", mode: "chat", upstreamConversationId: null },
      { id: work.id, title: "Work Thread", mode: "work", upstreamConversationId: "work-upstream" },
    ]);
    assert.ok(snapshot.projects[0].threads.every(({ updatedAt }) => Number.isFinite(Date.parse(updatedAt))));
    deleteConversation(binding.conversationId);
    assert.equal((await request("GET", "/board")).json().tasks[0].threadId, null);
  });

  test("task edits and both directions of project relations respect Workbench ownership", async () => {
    useAccount("board-scope-owner");
    const alpha = await createProject("Alpha");
    const beta = await createProject("Beta");
    const wrongThread = await createThread(beta, "Unrelated Thread");
    const editPath = `/board/projects/${alpha.id}/tasks`;
    assert.equal((await request("POST", editPath, { title: "Rejected origin" }, { ...headers, origin: "https://untrusted.example" })).statusCode, 403);
    const created = await request("POST", editPath, { title: "Local task" });
    assert.equal(created.statusCode, 201, created.body);
    const task = created.json();
    assert.equal((await request("POST", editPath, { title: "Wrong scope", threadId: wrongThread.id })).statusCode, 400);
    assert.equal((await request("POST", editPath, { title: "Invalid date", dueDate: "2027-02-29" })).statusCode, 400);
    assert.equal((await request("PATCH", `/board/tasks/${task.id}`, { threadId: wrongThread.id })).statusCode, 400);
    assert.equal((await request("PATCH", `/board/tasks/${task.id}`, { progress: 101 })).statusCode, 400);
    const direct = `/board/projects/${alpha.id}/relations/${beta.id}`;
    const reverse = `/board/projects/${beta.id}/relations/${alpha.id}`;
    const edge = await request("PUT", direct, { kind: "depends_on", summary: "Waiting for Beta" });
    assert.equal(edge.statusCode, 200, edge.body);
    assert.equal(edge.json().sourceId, alpha.id);
    assert.equal(edge.json().targetId, beta.id);
    assert.equal((await request("PUT", reverse, { kind: "affects" })).statusCode, 200);
    assert.equal((await request("PUT", direct, { kind: "related", summary: "Updated" })).json().kind, "related");
    assert.equal((await request("GET", "/board")).json().relations.length, 2);
    assert.equal((await request("PUT", `/board/projects/${alpha.id}/relations/${alpha.id}`, { kind: "related" })).statusCode, 400);
    assert.equal((await request("DELETE", reverse)).statusCode, 204);
    assert.deepEqual((await request("GET", "/board")).json().relations.map(({ summary }) => summary), ["Updated"]);

    useAccount("board-scope-outsider");
    const outside = await createProject("Outside");
    assert.equal((await request("GET", "/board")).json().projects.length, 1);
    assert.deepEqual((await request("GET", "/board")).json().tasks, []);
    assert.deepEqual((await request("GET", "/board")).json().relations, []);
    assert.equal((await request("PATCH", `/board/tasks/${task.id}`, { state: "completed" })).statusCode, 404);
    assert.equal((await request("POST", editPath, { title: "Outsider" })).statusCode, 404);
    assert.equal((await request("PATCH", `/board/projects/${alpha.id}`, { branch: "other" })).statusCode, 404);
    assert.equal((await request("PUT", `/board/projects/${outside.id}/relations/${beta.id}`, { kind: "related" })).statusCode, 404);
    assert.equal((await request("DELETE", direct)).statusCode, 404);
    useAccount("board-scope-owner");
    assert.equal((await request("GET", "/board")).json().tasks[0].state, "planned");
    assert.equal((await request("GET", "/board")).json().relations.length, 1);
  });

  test("starting Work creates and assigns one Thread to an open same-project Task", async () => {
    useAccount("board-start-work");
    const project = await createProject("Work project");
    const other = await createProject("Another project");
    const task = (await request("POST", `/board/projects/${project.id}/tasks`, { title: "Start me" })).json();
    const completed = (await request("POST", `/board/projects/${project.id}/tasks`, { title: "Done", state: "completed" })).json();
    const start = (projectId, taskId) => request("POST", `/projects/${projectId}/threads`, { title: "Work session", mode: "work", taskId });
    assert.equal((await start(other.id, task.id)).statusCode, 404);
    assert.equal((await start(project.id, completed.id)).statusCode, 409);
    const attempts = await Promise.all([start(project.id, task.id), start(project.id, task.id)]);
    assert.deepEqual(attempts.map(({ statusCode }) => statusCode).sort(), [201, 409]);
    const started = attempts.find(({ statusCode }) => statusCode === 201);
    assert.equal(started.statusCode, 201, started.body);
    assert.equal(started.json().mode, "work");
    assert.equal((await start(project.id, task.id)).statusCode, 409);
    const board = (await request("GET", "/board")).json();
    assert.equal(board.tasks.find(({ id }) => id === task.id).threadId, started.json().id);
    assert.equal(board.projects.find(({ id }) => id === project.id).threads.length, 1);
    assert.equal(board.projects.find(({ id }) => id === other.id).threads.length, 0);
  });
});
