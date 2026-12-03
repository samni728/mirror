import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";

const dir = mkdtempSync(path.join(tmpdir(), "mirror-daily-brief-"));
process.env.MIRROR_DATA_DIR = dir;
process.env.MIRROR_BOARD_DAILY_TIMEZONE = "America/Los_Angeles";
const store = await import("../dist/store.js");
const { projectDailyBrief, registerWorkbenchDailyBrief } = await import("../dist/workbench-daily-brief.js");
const { readOfficialBoardTasks } = await import("../dist/project-board-nexus-evidence.js");
test.after(() => rmSync(dir, { recursive: true, force: true }));

test.describe("server / daily workbench brief", () => {
  test("reconciles a linked official Task and keeps other planning tasks in the same project", async () => {
    const account = "linked-brief-owner";
    const fields = { name: "Release", folder: "", model: "auto", instructions: "", memory: "" };
    const project = store.createWorkbenchProject(account, fields);
    const otherProject = store.createWorkbenchProject(account, { ...fields, name: "Other project" });
    const thread = store.createWorkbenchThread(account, project.id, "Existing project review");
    const unrelatedThread = store.createWorkbenchThread(account, otherProject.id, "Unrelated review");
    const plan = store.saveWorkbenchBoardTask(account, { projectId: project.id, fields: {
      title: "Local plan awaiting Nexus", state: "review", progress: 90, dueDate: "2026-12-04", threadId: thread.id,
    } });
    const separate = store.saveWorkbenchBoardTask(account, { projectId: project.id, fields: {
      title: "Independent follow-up", state: "blocked", progress: 20, dueDate: "2026-12-02", threadId: thread.id,
    } });
    const foreign = store.saveWorkbenchBoardTask(account, { projectId: otherProject.id, fields: {
      title: "Different project", state: "planned", progress: 0, dueDate: null, threadId: unrelatedThread.id,
    } });
    const file = path.join(dir, "official-linked.json");
    const at = "2026-12-03T18:00:00Z";
    const task = { title: "Official acceptance", status: "active", phase: "review", completedSteps: 3, totalSteps: 4,
      review: "not_started", observedAt: at };
    writeFileSync(file, JSON.stringify([{ accountId: account, projectId: project.id, tasks: [
      { ...task, id: "tsk_1111111111111111", localTaskId: plan.id },
      { ...task, id: "tsk_2222222222222222", title: "Unassigned official Task", phase: "execute", localTaskId: foreign.id, threadId: unrelatedThread.id },
    ] }]), { mode: 0o600 });
    process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE = file;
    try {
      const board = store.getWorkbenchBoard(account);
      const official = await readOfficialBoardTasks(account, board.projects, board.tasks);
      assert.deepEqual(official.map(({ localTaskId, threadId }) => [localTaskId, threadId]), [
        [plan.id, thread.id], [null, null],
      ]);
      const zone = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
      });
      const report = projectDailyBrief(board, official, zone, new Date(at));
      assert.deepEqual(report.attention.map(({ title }) => title).sort(), ["Independent follow-up", "Official acceptance"]);
      assert.deepEqual(report.weekDue.map(({ id, title, threadId }) => [id, title, threadId]), [
        [separate.id, "Independent follow-up", thread.id], ["tsk_1111111111111111", "Official acceptance", thread.id],
      ]);
      assert.deepEqual(report.inProgress.map(({ title, progress, observedAt }) => [title, progress, observedAt]), [
        ["Unassigned official Task", 75, at],
      ]);
    } finally {
      delete process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE;
    }
  });

  test("records one snapshot at 10 local time and only serves it to the same account", async (t) => {
    const before = Date.parse("2026-12-03T17:59:00Z");
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: before });
    let account = "daily-brief-owner";
    store.saveVerifiedSession("synthetic-owner", account);
    const project = store.createWorkbenchProject(account, { name: "Weekly review", folder: "", model: "auto", instructions: "", memory: "" });
    for (const fields of [
      { title: "Recently finished", state: "completed", dueDate: null, progress: 100 },
      { title: "Friday review", state: "review", dueDate: "2026-12-04", progress: 90 },
      { title: "Last week", state: "planned", dueDate: "2026-11-28", progress: 0 },
      { title: "Next week", state: "planned", dueDate: "2026-12-07", progress: 0 },
      { title: "Active without a deadline", state: "in_progress", dueDate: null, progress: 35 },
    ]) store.saveWorkbenchBoardTask(account, { projectId: project.id, fields: { ...fields, threadId: null } });
    const app = Fastify();
    registerWorkbenchDailyBrief(app, () => account);
    const read = async () => (await app.inject({ url: "/api/workbench/board/daily-brief" })).json().brief;
    try {
      await app.ready();
      assert.equal(await read(), null);
      t.mock.timers.setTime(before + 60_000);
      t.mock.timers.tick(0);
      await new Promise(setImmediate);
      const daily = await read();
      assert.equal(daily.day, "2026-12-03");
      assert.equal(daily.generatedAt, "2026-12-03T18:00:00.000Z");
      assert.deepEqual(daily.completed.map((item) => item.title), ["Recently finished"]);
      assert.deepEqual(daily.attention.map((item) => item.title), ["Friday review"]);
      assert.deepEqual(daily.weekDue.map((item) => item.title), ["Friday review"]);
      assert.deepEqual(daily.overdue.map((item) => item.title), ["Last week"]);
      assert.deepEqual(daily.inProgress.map(({ title, progress }) => [title, progress]), [["Active without a deadline", 35]]);
      t.mock.timers.tick(60_000);
      assert.deepEqual(await read(), daily);
      account = "separate-daily-brief-owner";
      assert.equal(await read(), null);
    } finally {
      await app.close();
      t.mock.timers.reset();
    }
  });
});
