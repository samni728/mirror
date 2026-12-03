import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import Fastify from "fastify";
import { ZodError } from "zod";

const temp = mkdtempSync(path.join(tmpdir(), "mirror-local-profile-"));
process.env.MIRROR_DATA_DIR = temp;
delete process.env.MIRROR_WORKBENCH_ONLY;
const store = await import("../dist/store.js");
const { registerLocalAgentProfileRoutes } = await import("../dist/local-agent-profile.js");
const account = "profile-owner-fixture";
function createProject(owner, name) {
  return store.createWorkbenchProject(owner, { name, folder: "", model: "auto", instructions: "Existing prompt rules", memory: "Existing prompt memory" });
}
const project = createProject(account, "Task Project");
const other = createProject(account, "Another Workbench Project");
const outsider = "profile-outsider-fixture";
const otherAccountProject = createProject(outsider, "Other account");
let active = account;
const route = (id = project.id) => `/api/workbench/board/projects/${id}/local-agent`;

function newApp() {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    reply.code(error instanceof ZodError ? 400 : error.statusCode ?? 500).send({ error: error.message });
  });
  registerLocalAgentProfileRoutes(app, () => active);
  return app;
}

let app = newApp();
const request = (method, url = route(), payload) => app.inject({ method, url, payload });
test.after(async () => { await app.close(); rmSync(temp, { recursive: true, force: true }); });

test.describe("server / local Agent profile and acceptance notes", () => {
  test("saves separate profile and note data in proxy mode and reopens it", async () => {
    assert.deepEqual((await request("GET")).json(), { profile: null, notes: [] });
    const profile = { name: "Review Agent", role: "Regression review", instructions: "Local acceptance checklist only" };
    const saved = await request("PATCH", route(), profile);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().name, profile.name);
    const patched = await request("PATCH", route(), { role: "Acceptance review" });
    assert.equal(patched.json().instructions, profile.instructions);
    const created = await request("POST", `${route()}/notes`, { title: "Smoke test", content: "  # Local evidence\n<script>plain text</script>\n" });
    assert.equal(created.statusCode, 201, created.body);
    const note = created.json();
    assert.equal(note.content, "  # Local evidence\n<script>plain text</script>\n");
    const edited = await request("PATCH", `${route()}/notes/${note.id}`, { content: "Observed sample run\n" });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().title, "Smoke test");
    assert.equal(edited.json().id, note.id);

    await app.close();
    app = newApp();
    const reloaded = await request("GET");
    assert.equal(reloaded.headers["cache-control"], "no-store");
    assert.deepEqual(reloaded.json(), { profile: patched.json(), notes: [edited.json()] });
    const db = new DatabaseSync(path.join(temp, "mirror.db"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT content FROM workbench_local_notes WHERE id = ?").get(note.id).content, "Observed sample run\n");
    } finally { db.close(); }
    assert.equal(store.getWorkbenchProject(account, project.id).instructions, "Existing prompt rules");
    assert.doesNotMatch(JSON.stringify(store.getWorkbenchBoard(account)), /Local acceptance checklist|Observed sample run/);
  });

  test("rejects cross-project and cross-account access and bounds plain text", async () => {
    const note = (await request("GET")).json().notes[0];
    const foreignNote = await request("PATCH", `${route(other.id)}/notes/${note.id}`, { content: "Cross-project mutation" });
    assert.equal(foreignNote.statusCode, 404);
    assert.equal((await request("GET", route(otherAccountProject.id))).statusCode, 404);
    assert.equal((await request("POST", `${route()}/notes`, { title: "", content: "No title" })).statusCode, 400);
    assert.equal((await request("POST", `${route()}/notes`, { title: "Oversize", content: "a".repeat(24_001) })).statusCode, 400);
    assert.equal((await request("PATCH", route(), { file: "/private/data" })).statusCode, 400);
    active = outsider;
    try {
      assert.equal((await request("GET")).statusCode, 404);
      assert.equal((await request("PATCH", route(), { instructions: "Cross-account mutation" })).statusCode, 404);
      assert.equal((await request("POST", `${route()}/notes`, { title: "Outsider" })).statusCode, 404);
      assert.equal((await request("PATCH", `${route()}/notes/${note.id}`, { title: "Outsider" })).statusCode, 404);
      assert.deepEqual((await request("GET", route(otherAccountProject.id))).json(), { profile: null, notes: [] });
    } finally { active = account; }
    assert.deepEqual((await request("GET")).json().notes, [note]);
  });
});
