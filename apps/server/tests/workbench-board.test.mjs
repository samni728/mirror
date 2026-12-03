import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
    const actualUserTurn = addMessage({ conversationId, role: "user", status: "completed", upstreamNodeId: null, content: "Follow up", events: [] });
    addMessage({ conversationId, role: "assistant", status: "completed", upstreamNodeId: null, content: "Answer", events: [] });
    setWorkbenchVerifiedProject(conversationId, upstreamProjectId);
    const board = (await request("GET", "/board")).json();
    assert.equal(board.projects[0].threads[0].lastUserMessageAt, actualUserTurn.createdAt);
    assert.deepEqual(board.coordination, {
      threadId: thread.id, title: thread.title, nativePath: `https://chatgpt.com/g/${upstreamProjectId}/c/${upstream}`,
    });
    useAccount("other-task-coordination-owner");
    assert.equal((await request("GET", "/board")).json().coordination, undefined);
  });

  test("a migrated legacy project and Thread receive only board defaults", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        PRAGMA user_version = 6;
        CREATE TABLE workbench_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE workbench_threads (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL);
        INSERT INTO workbench_projects VALUES ('p', 'Legacy project');
        INSERT INTO workbench_threads VALUES ('t', 'p', 'Legacy Thread');
      `);
      migrateDatabase(db);
      const project = db.prepare("SELECT name, repository, branch, local_commit AS localCommit FROM workbench_projects").get();
      const thread = db.prepare("SELECT title, mode FROM workbench_threads").get();
      assert.deepEqual({ ...project }, { name: "Legacy project", repository: null, branch: "main", localCommit: null });
      assert.deepEqual({ ...thread }, { title: "Legacy Thread", mode: "chat" });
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
