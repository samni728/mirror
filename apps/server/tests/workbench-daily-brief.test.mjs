import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";

const dir = mkdtempSync(path.join(tmpdir(), "mirror-daily-brief-"));
process.env.MIRROR_DATA_DIR = dir;
process.env.MIRROR_BOARD_DAILY_TIMEZONE = "America/Los_Angeles";
const store = await import("../dist/store.js");
const { registerWorkbenchDailyBrief } = await import("../dist/workbench-daily-brief.js");
test.after(() => rmSync(dir, { recursive: true, force: true }));

test.describe("server / daily workbench brief", () => {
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
