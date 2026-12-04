import { expect, test } from "@playwright/test";

test.describe("browser / Mirror project board", () => {
test("shows today's chats and yesterday's unfinished threads in the brief time zone on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 750 });
  await page.clock.setFixedTime(new Date("2026-12-04T08:15:00Z"));
  const todayId = "12345678-1234-4123-8123-123456789001";
  const projectId = "project-home";
  await page.route("**/api/workbench/board**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/daily-brief")) return route.fulfill({
      json: { configured: true, timeZone: "America/Los_Angeles", brief: null, time: "09:30" },
    });
    if (pathname.endsWith("/recent-conversations")) return route.fulfill({ json: { items: [
      { id: todayId, title: "同一条原对话", updatedAt: "2026-12-04T08:04:00Z", nativePath: "/c/" + todayId },
    ] } });
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [] } });
    if (pathname.endsWith("/follow-status")) return route.fulfill({ json: { configured: false, tasks: [] } });
    return route.fulfill({ json: { projects: [{ id: projectId, name: "发布项目", threads: [
      { id: "today", title: "今日发布对话", upstreamConversationId: todayId, lastUserMessageAt: "2026-12-04T08:03:00Z" },
      { id: "yesterday", title: "昨天的验收对话", lastUserMessageAt: "2026-12-04T06:00:00Z" },
      { id: "closed", title: "昨天已经关闭", lastUserMessageAt: "2026-12-04T06:00:00Z" },
    ] }], relations: [], tasks: [
      { id: "open", projectId, threadId: "yesterday", title: "发布确认", state: "review", progress: 100 },
      { id: "closed-task", projectId, threadId: "closed", title: "完成发布", state: "completed", progress: 100 },
    ] } });
  });
  await page.goto("/mirror/project-board");
  const today = page.getByRole("region", { name: "今天的对话" });
  const yesterday = page.getByRole("region", { name: "昨天待续" });
  await expect(today.getByRole("link", { name: "今日发布对话" })).toHaveAttribute("href", "/mirror/workbench?thread=today");
  await expect(today.getByText("同一条原对话")).toHaveCount(0);
  await expect(yesterday.getByRole("link", { name: "昨天的验收对话" })).toHaveAttribute("href", "/mirror/workbench?thread=yesterday");
  await expect(yesterday.getByText("待验收")).toBeVisible();
  await expect(yesterday.getByText("昨天已经关闭")).toHaveCount(0);
  await expect(page.getByText("09:30 工作简报")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("opens the original and follow-up discussions from one official task as its checkpoint changes", async ({ page }) => {
  const at = new Date().toISOString();
  const project = { id: "release", name: "发布验收", threads: [
    { id: "original", title: "原始验收对话" }, { id: "later", title: "继续验证对话" },
  ] };
  const plan = { id: "release-plan", projectId: project.id, title: "发布计划", state: "planned", progress: 0,
    threadId: "original", updatedAt: at, dueDate: null };
  let linked = false;
  let completed = false;
  await page.route("**/api/workbench/board**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/follow-up-conversations")) {
      expect(route.request().method()).toBe("PUT");
      expect(route.request().postDataJSON()).toEqual({ threadId: "later" });
      linked = true;
      completed = true;
      return route.fulfill({ json: plan });
    }
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [{
      projectId: project.id, taskId: "tsk_release", nodeId: "node_release", localTaskId: plan.id, threadId: "original",
      title: "正式发布验收", status: completed ? "completed" : "active", phase: completed ? "closeout" : "execute",
      completedSteps: completed ? 2 : 1, totalSteps: 2, review: completed ? "pass" : "not_started", updatedAt: at,
      available: true, officialProjectVerified: true, enabled: false,
    }] } });
    if (pathname.endsWith("/recent-conversations")) return route.fulfill({ json: { items: [] } });
    if (pathname.endsWith("/follow-status")) return route.fulfill({ json: { configured: false, tasks: [] } });
    if (pathname.endsWith("/daily-brief")) return route.fulfill({ json: { configured: false } });
    return route.fulfill({ json: { projects: [project], tasks: [linked ? { ...plan, followUpThreadIds: ["later"] } : plan], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  const task = page.locator(".pb-overview-task").filter({ hasText: "正式发布验收" });
  await expect(task.getByText("50%")).toBeVisible();
  await task.getByText("任务对话", { exact: true }).click();
  await task.getByRole("button", { name: "关联跟进对话" }).click();
  await task.getByLabel("项目对话").selectOption("later");
  await task.getByRole("button", { name: "保存关联" }).click();
  await expect(task.getByText("已完成")).toBeVisible();
  await expect(task.getByRole("link", { name: "继续对话", exact: true })).toHaveAttribute("href", "/mirror/workbench?thread=original");
  await expect(task.getByRole("link", { name: "继续验证对话" })).toHaveAttribute("href", "/mirror/workbench?thread=later");
  await expect(task).toHaveCount(1);
});

test("shows scoped Watchdog observations beside official progress", async ({ page }) => {
  const observedAt = new Date().toISOString();
  const base = { status: "active", phase: "execute", completedSteps: 1, totalSteps: 2,
    review: "not_started", observedAt, updatedAt: observedAt };
  await page.route("**/api/workbench/board**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/official")) return route.fulfill({ json: {
      tasks: [], inventorySources: [
        { nodeId: "node_online", name: "Online", state: "read", observedAt, limitReached: false },
        { nodeId: "node_offline", name: "Offline", state: "offline", observedAt, limitReached: false },
      ],
      unassigned: [
        { ...base, nodeId: "node_online", nodeName: "Online", taskId: "tsk_online", title: "等待运行进展",
          watchdog: { state: "stalled", reason: "当前执行步骤超过检查点更新时间阈值", observedAt } },
        { ...base, nodeId: "node_offline", nodeName: "Offline", taskId: "tsk_offline", title: "另一台设备上的任务",
          watchdog: { state: "stalled", reason: "上轮监控记录", observedAt } },
      ],
    } });
    if (pathname.endsWith("/follow-status")) return route.fulfill({ json: { configured: false, tasks: [] } });
    if (pathname.endsWith("/recent-conversations")) return route.fulfill({ json: { items: [] } });
    if (pathname.endsWith("/daily-brief")) return route.fulfill({ json: { configured: false } });
    return route.fulfill({ json: { projects: [], tasks: [], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  const active = page.locator(".pb-overview-task").filter({ hasText: "等待运行进展" });
  await expect(active.getByText("50%")).toBeVisible();
  await active.getByText("NexusDock 监控 · 疑似停滞", { exact: true }).click();
  await expect(active.getByText("当前执行步骤超过检查点更新时间阈值")).toBeVisible();
  const offline = page.locator(".pb-overview-task").filter({ hasText: "另一台设备上的任务" });
  await expect(offline.getByText("NexusDock 监控 · 设备离线")).toBeVisible();
  await expect(offline.getByText("疑似停滞", { exact: false })).toHaveCount(0);
  await expect(offline.getByText("50%")).toBeVisible();
});

test("shows conversations and chooses the project mode in the new conversation form", async ({ page }) => {
  const alpha = { id: "alpha", name: "Alpha", defaultThreadMode: "work", upstreamProjectId: null,
    threads: [{ id: "saved", title: "既有对话", mode: "work" }], repository: null, branch: "main", localCommit: null };
  const beta = { ...alpha, id: "beta", name: "Beta" };
  await page.route("**/api/workbench/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/board")) return route.fulfill({ json: {
      projects: [alpha, beta],
      tasks: [{ id: "task-1", title: "发布核对", projectId: "alpha", state: "review", progress: 80, dueDate: null, threadId: null, updatedAt: "2026-12-03T00:00:00Z" }],
      relations: [{ sourceId: "alpha", targetId: "beta", kind: "depends_on", summary: "共享发布协议", updatedAt: "2026-12-03T00:00:00Z" }],
    } });
    if (pathname.endsWith("/projects")) return route.fulfill({ json: { projects: [alpha, beta], folderEnabled: false } });
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [] } });
    if (pathname.endsWith("/follow-status")) return route.fulfill({ json: { configured: false, tasks: [] } });
    await route.fulfill({ status: 404, json: { error: "Not found" } });
  });

  await page.goto("/mirror/project-board");
  await expect(page.getByRole("heading", { name: "项目总览" })).toBeVisible();
  await page.getByRole("button", { name: /查看 Alpha/ }).click();
  await expect(page.getByText("发布核对").last()).toBeVisible();
  await page.getByText("项目资料与设置", { exact: true }).click();
  await page.locator("details summary").filter({ hasText: "Beta" }).click();
  await expect(page.getByText("共享发布协议")).toBeVisible();
  await expect(page.getByRole("link", { name: "既有对话" })).toHaveAttribute("href", "/mirror/workbench?thread=saved");
  await expect(page.getByText("Work", { exact: true })).toHaveCount(0);
  await page.getByRole("link", { name: "新建对话" }).click();
  await expect(page).toHaveURL(/\/mirror\/workbench\?project=alpha&new=1$/);
  await expect(page.getByRole("dialog").getByRole("combobox", { name: /模式/ })).toHaveValue("work");
  await page.goto("/mirror/project-board");
  await page.getByRole("link", { name: "新建项目" }).click();
  const project = page.getByRole("dialog", { name: "新建项目" });
  await expect(project.getByRole("combobox", { name: "默认对话模式" })).toHaveValue("chat");
  await project.getByRole("combobox", { name: "默认对话模式" }).selectOption("work");
});

test("filters the overview and opts available official tasks in together", async ({ page }) => {
  const saved = [];
  const discussion = new Date().toISOString();
  const checkpoint = new Date(Date.now() - 60_000).toISOString();
  await page.route("**/api/workbench/board**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/daily-brief")) return route.fulfill({ json: {
      configured: true, timeZone: "America/Los_Angeles", brief: {
        day: "2026-12-03", generatedAt: "2026-12-03T18:00:00Z", completed: [],
        attention: [{ id: "access", projectId: "project-a", title: "同步 Mac M2 任务", status: "device_access", progress: 50 }],
        inProgress: [{ id: "active-brief", projectId: "project-a", title: "本轮待续", status: "active", progress: 63 }],
        weekDue: [{ id: "planned", projectId: "project-a", title: "本周验收网站", status: "in_progress", dueDate: "2026-12-05" }],
        overdue: [],
      },
    } });
    if (url.pathname.endsWith("/official/follow")) {
      const body = route.request().postDataJSON();
      saved.push(body);
      return route.fulfill({ status: 204 });
    }
    if (url.pathname.endsWith("/follow-status")) return route.fulfill({ json: { configured: true, intervalSeconds: 3600, tasks: saved.length ? [
      { projectId: "project-a", nodeId: "front-node", taskId: "first", batchId: "batch-1", stepId: "check",
        state: "completed", reason: "verified_read_only", updatedAt: checkpoint,
        receipts: [{ resultId: "get-result", callId: "get-call", action: "get" }] },
    ] : [] } });
    if (url.pathname.endsWith("/local-agent")) return route.fulfill({ json: { profile: null, notes: [] } });
    if (url.pathname.endsWith("/official")) return route.fulfill({ json: { authorization: "task_access_denied", tasks: [
      { projectId: "project-a", nodeId: "front-node", taskId: "first", localTaskId: "plan-check", title: "检查前端", status: "active", phase: "execute", stepId: "check", stepStatus: "in_progress", completedSteps: 1, totalSteps: 2, review: "not_started",
        available: true, officialProjectVerified: true, enabled: saved.length > 0, threadId: "original-thread", updatedAt: checkpoint },
      { projectId: "project-a", taskId: "review", title: "等待验收", status: "active", phase: "final_review", completedSteps: 1, totalSteps: 2,
        review: "not_started", available: true, officialProjectVerified: true, enabled: false },
      { projectId: "project-b", taskId: "closed", title: "完成发布", status: "completed", completedSteps: 2, totalSteps: 2, review: "pass",
        available: true, officialProjectVerified: true, enabled: false },
      { projectId: "project-b", taskId: "approval", title: "等待授权", status: "blocked", completedSteps: 0, totalSteps: 2,
        requiresApproval: true, available: true, officialProjectVerified: true, enabled: false },
      { projectId: "project-a", taskId: "access", title: "同步 Mac M2 任务", status: "active", completedSteps: 1, totalSteps: 2,
        connectionAuthorization: "device_access", available: false, officialProjectVerified: false, enabled: false },
    ] } });
    return route.fulfill({ json: { projects: [
      { id: "project-a", name: "网站", threads: [{ id: "original-thread", title: "已有会话", lastUserMessageAt: discussion }] },
      { id: "project-b", name: "发布", threads: [] },
    ], tasks: [
      { id: "plan-check", projectId: "project-a", title: "原前端计划条目", progress: 1, state: "planned", threadId: "original-thread", updatedAt: checkpoint, dueDate: null },
      { id: "independent", projectId: "project-a", title: "独立待验收项", progress: 95, state: "review", threadId: "original-thread", updatedAt: discussion, dueDate: null },
    ], relations: [], coordination: { threadId: "shared-thread", title: "共享调度", nativePath: "/g/g-p-example/c/shared-chat" } } });
  });
  await page.goto("/mirror/project-board");
  await expect(page.getByText("检查前端")).toBeVisible();
  await expect(page.getByText("独立待验收项", { exact: true })).toBeVisible();
  await expect(page.getByText("原前端计划条目", { exact: true })).toHaveCount(0);
  await expect(page.getByText("完成发布")).toBeVisible();
  await expect(page.getByRole("link", { name: "打开调度对话" })).toHaveAttribute("href", "/mirror/workbench?thread=shared-thread");
  await page.getByText("10:00 工作简报", { exact: true }).click();
  await expect(page.getByText("本周验收网站")).toBeVisible();
  await expect(page.getByText("本轮待续", { exact: true })).toBeVisible();
  await expect(page.getByText("63%", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "同步 Mac M2 任务", exact: true }).click();
  await expect(page.getByRole("button", { name: "待授权 1", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("region", { name: "任务列表" }).getByText("设备待授权", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "所有项目", exact: true }).click();
  await page.getByRole("button", { name: "今天聊过待跟进 1" }).click();
  await expect(page.getByText("检查前端")).toBeVisible();
  await expect(page.getByText("完成发布")).toBeHidden();
  await page.getByRole("button", { name: "待授权 2" }).click();
  await expect(page.getByText("等待授权")).toBeVisible();
  await expect(page.getByText("部分任务的 NexusDock 读取权限待核对", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "任务列表" }).getByText("同步 Mac M2 任务", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "任务列表" }).getByText("设备待授权", { exact: true })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "自动跟进 同步 Mac M2 任务" })).toBeDisabled();
  await expect(page.getByText("检查前端")).toBeHidden();
  await page.getByRole("button", { name: "待我处理 2" }).click();
  await expect(page.getByText("等待验收")).toBeVisible();
  await expect(page.getByText("独立待验收项", { exact: true })).toBeVisible();
  await expect(page.getByText("检查前端")).toBeHidden();
  await page.getByRole("button", { name: "可交给 Agent 1" }).click();
  await expect(page.getByText("等待验收")).toBeHidden();
  await expect(page.getByText("完成发布")).toBeHidden();
  await expect(page.getByRole("link", { name: "继续对话" })).toHaveAttribute("href", "/mirror/workbench?thread=original-thread");
  await page.getByRole("button", { name: "全部跟进" }).click();
  await page.getByRole("button", { name: "已交给 Agent 1" }).click();
  await expect(page.getByRole("checkbox", { name: "自动跟进 检查前端" })).toBeChecked();
  await expect(page.getByText("已核实只读查询 · 待下次巡检", { exact: true })).toBeVisible();
  expect(saved).toEqual([{ enabled: true, tasks: [{ projectId: "project-a", taskId: "first" }] }]);
});

test("puts a task with an unverified dispatch receipt into the human queue and preserves its original thread", async ({ page }) => {
  const at = "2026-12-03T18:00:00Z";
  const onHold = { projectId: "project-a", nodeId: "node-a", taskId: "paused", title: "核对发布回执",
    threadId: "task-thread", status: "active", stepId: "release", phase: "execute", review: "not_started",
    available: true, enabled: true, officialProjectVerified: true, totalSteps: 2, completedSteps: 1 };
  const receipt = { projectId: onHold.projectId, nodeId: onHold.nodeId, taskId: onHold.taskId, stepId: onHold.stepId,
    batchId: "batch", state: "uncertain", reason: "outcome_unknown", updatedAt: at, receipts: [],
    coordinationPath: "https://chatgpt.com/g/g-p-example/c/existing-chat" };
  const rechecked: unknown[] = [];
  await page.route("**/api/workbench/board**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/follow-status/recheck")) {
      rechecked.push(route.request().postDataJSON());
      return route.fulfill({ json: { state: "uncertain", verified: false } });
    }
    if (pathname.endsWith("/follow-status")) return route.fulfill({ json: { configured: true, tasks: [
      receipt, { ...receipt, taskId: "accepted" },
    ] } });
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [
      onHold,
      { ...onHold, taskId: "working", title: "正在执行" },
      { ...onHold, taskId: "accepted", title: "已独立验收", status: "completed", review: "pass", completedSteps: 2 },
    ] } });
    return route.fulfill({ json: { projects: [{ id: "project-a", name: "网站", threads: [
      { id: "task-thread", title: "既有开发对话" },
    ] }], tasks: [], relations: [], coordination: {
      threadId: "shared-thread", nativePath: "https://chatgpt.com/g/g-p-example/c/newer-chat",
    } } });
  });
  await page.goto("/mirror/project-board");
  await expect(page.getByText("正在执行", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "待我处理 1" }).click();
  await expect(page.getByText("核对发布回执", { exact: true })).toBeVisible();
  await expect(page.getByText("正在执行", { exact: true })).toHaveCount(0);
  await expect(page.getByText("已独立验收", { exact: true })).toHaveCount(0);
  await expect(page.getByText("需要核对调度回执", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "查看调度对话", exact: true })).toHaveAttribute("href", "https://chatgpt.com/g/g-p-example/c/existing-chat");
  await expect(page.getByRole("link", { name: "继续对话", exact: true })).toHaveAttribute("href", "/mirror/workbench?thread=task-thread");
  await page.getByRole("button", { name: "核对回执 核对发布回执" }).click();
  await expect(page.getByText("仍待核对，可打开原调度对话查看", { exact: true })).toBeVisible();
  expect(rechecked).toEqual([{ batchId: "batch" }]);
});

test("shows a current Agent handoff report without changing the official task progress", async ({ page }) => {
  const at = "2026-12-03T18:00:00Z";
  const task = { projectId: "project-a", nodeId: "node-a", taskId: "paused", title: "核实执行器",
    status: "active", phase: "execute", stepId: "release", review: "not_started", available: true, enabled: true,
    officialProjectVerified: true, totalSteps: 2, completedSteps: 1 };
  const receipt = { projectId: task.projectId, nodeId: task.nodeId, taskId: task.taskId, stepId: task.stepId,
    batchId: "batch", state: "completed", reason: "verified_read_only", updatedAt: at,
    receipts: [{ callId: "call", resultId: "result", action: "get" }],
    coordinationPath: "https://chatgpt.com/g/g-p-example/c/shared-task-chat" };
  await page.route("**/api/workbench/board**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/daily-brief")) return route.fulfill({ json: { configured: true, timeZone: "America/Los_Angeles", brief: {
      day: "2026-12-03", generatedAt: at, completed: [], inProgress: [], weekDue: [], overdue: [], attention: [{
        id: "node-a/paused", projectId: task.projectId, title: "简报 · 核实执行器", status: "active", progress: 50,
        followReason: "executor_unknown", coordinationPath: receipt.coordinationPath,
      }],
    } } });
    if (pathname.endsWith("/follow-status")) return route.fulfill({ json: { configured: true, tasks: [
      { ...receipt, reportedOutcome: "executor_unknown" }, { ...receipt, taskId: "working", reportedOutcome: "running" },
    ] } });
    if (pathname.endsWith("/local-agent")) return route.fulfill({ json: { profile: null, notes: [] } });
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [task, { ...task, taskId: "working", title: "仍在运行" }] } });
    return route.fulfill({ json: { projects: [{ id: "project-a", name: "网站", threads: [] }], tasks: [], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  await expect(page.getByText("Agent 回报 · 执行器仍在运行", { exact: true })).toBeVisible();
  await page.getByText("10:00 工作简报", { exact: true }).click();
  const briefRow = page.getByRole("listitem").filter({ hasText: "简报 · 核实执行器" });
  await expect(briefRow.getByText("Agent 回报 · 需要核实执行器", { exact: true })).toBeVisible();
  await expect(briefRow.getByRole("link", { name: "查看调度对话" })).toHaveAttribute("href", receipt.coordinationPath);
  await briefRow.getByRole("button", { name: "简报 · 核实执行器" }).click();
  await expect(page.getByRole("button", { name: "待我处理 1" })).toHaveAttribute("aria-pressed", "true");
  const row = page.getByRole("region", { name: "任务列表" }).getByRole("listitem").filter({ hasText: "核实执行器" });
  await expect(row.getByText("Agent 回报 · 需要核实执行器", { exact: true })).toBeVisible();
  await expect(row.getByText("进行中", { exact: true })).toBeVisible();
  await expect(row.getByText("50%", { exact: true })).toBeVisible();
  await expect(row.getByRole("link", { name: "查看调度对话" })).toHaveAttribute("href", receipt.coordinationPath);
  await expect(row.getByRole("button", { name: /核对回执/ })).toHaveCount(0);
  await expect(page.getByText("仍在运行", { exact: true })).toHaveCount(0);
});

test("explains why a fresh official task cannot be handed off without a verified shared Thread", async ({ page }) => {
  await page.route("**/api/workbench/board**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/official")) return route.fulfill({ json: { authorization: "ready", tasks: [{
      projectId: "project-a", nodeId: "node-a", taskId: "official", title: "核对发布",
      status: "active", phase: "execute", stepId: "verify", stepStatus: "in_progress",
      completedSteps: 1, totalSteps: 2, review: "not_started", available: true,
      officialProjectVerified: true, enabled: false, followBlockedBy: null,
    }] } });
    if (path.endsWith("/follow-status")) return route.fulfill({ json: {
      configured: true, holdReason: "coordination_unverified", tasks: [],
    } });
    if (path.endsWith("/daily-brief") || path.endsWith("/recent-conversations")) {
      return route.fulfill({ json: { configured: false, items: [] } });
    }
    return route.fulfill({ json: { projects: [{ id: "project-a", name: "发布", threads: [] }], tasks: [], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  const row = page.getByRole("listitem").filter({ hasText: "核对发布" });
  await expect(row.getByRole("checkbox", { name: "自动跟进 核对发布" })).toBeDisabled();
  await expect(row.getByText("共享 Task Thread 待核实", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "可交给 Agent 0" })).toBeVisible();
});

test("finds today's native and Workbench conversations that still need a task", async ({ page }) => {
  const today = "2026-12-03T16:15:00Z";
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.clock.setFixedTime(new Date("2026-12-03T19:05:00Z"));
  const native = (id: string, title: string, updatedAt = today) => ({
    id, title, updatedAt, upstreamProjectId: null, nativePath: "/c/" + id,
  });
  await page.route("**/api/workbench/board**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/recent-conversations")) return route.fulfill({ json: { items: [
      native("native-untracked", "原生会话 · 准备发布"),
      native("native-local-copy", "同一个已登记的会话"),
      native("native-shared", "原生批量调度"),
      native("native-closed", "已跟随完结任务的对话"),
      native("native-old", "昨天更新的对话", "2026-12-02T16:00:00Z"),
      native("native-future", "未来时间戳", "2026-12-05T16:00:00Z"),
    ] } });
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [] } });
    if (pathname.endsWith("/local-agent")) return route.fulfill({ json: { profile: null, notes: [] } });
    if (pathname.endsWith("/follow-status") || pathname.endsWith("/daily-brief")) {
      return route.fulfill({ json: { configured: false, tasks: [] } });
    }
    return route.fulfill({ json: {
      projects: [{ id: "project-a", name: "网站", threads: [
        { id: "workbench", title: "已发言的本地对话", lastUserMessageAt: today, upstreamConversationId: "native-local-copy" },
        { id: "closed", title: "已验收对话", lastUserMessageAt: today, upstreamConversationId: "native-closed" },
        { id: "shared-thread", title: "批量调度", lastUserMessageAt: today, upstreamConversationId: "native-shared" },
      ] }],
      tasks: [{ id: "closed-task", title: "已验收", projectId: "project-a", threadId: "closed", state: "completed",
        progress: 100, dueDate: null, updatedAt: today }],
      relations: [], coordination: { threadId: "shared-thread", nativePath: "/g/g-p-example/c/native-shared" },
    } });
  });
  await page.goto("/mirror/project-board");
  await page.getByRole("button", { name: "今天聊过待跟进 2" }).click({ timeout: 6000 });
  const unlinked = page.getByRole("region", { name: "待关联任务的对话" });
  await expect(unlinked.getByRole("link", { name: "原生会话 · 准备发布" })).toHaveAttribute("href", "/c/native-untracked");
  await expect(unlinked.getByRole("link", { name: "已发言的本地对话" })).toHaveAttribute("href", "/mirror/workbench?thread=workbench");
  await expect(unlinked.getByText("原对话今日更新")).toBeVisible();
  await expect(unlinked.getByText("今天有用户发言")).toBeVisible();
  await expect(unlinked.getByRole("link")).toHaveCount(2);
  await page.getByRole("button", { name: "查看 网站" }).click();
  await expect(page.getByRole("button", { name: "今天聊过待跟进 1" })).toBeVisible();
  await expect(unlinked.getByRole("link")).toHaveCount(1);
  expect(pageErrors).toEqual([]);
});

test("registers a native conversation under its own Project from the board", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-03T19:05:00Z"));
  const upstreamProjectId = "g-p-" + "b".repeat(32);
  const updatedAt = "2026-12-03T16:15:00Z";
  const thread = { id: "original-thread", title: "交付讨论", upstreamConversationId: "recent-native" };
  const task = { id: "task", projectId: "prepared", title: "验收账单", threadId: thread.id, state: "planned",
    dueDate: "2026-12-08", updatedAt, progress: 0 };
  const saved: unknown[] = [];
  await page.route("**/api/workbench/board**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/recent-conversations")) return route.fulfill({ json: { items: [{
      id: "recent-native", title: thread.title, updatedAt, upstreamProjectId, nativePath: `/g/${upstreamProjectId}/c/recent-native`,
    }] } });
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [] } });
    if (pathname.endsWith("/follow-status") || pathname.endsWith("/daily-brief")) return route.fulfill({ json: { configured: false, tasks: [] } });
    if (pathname.endsWith("/local-agent")) return route.fulfill({ json: { profile: null, notes: [] } });
    if (pathname.endsWith("/conversation-tasks")) {
      saved.push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: task });
    }
    return route.fulfill({ json: { projects: saved.length ? [{ id: "prepared", name: "账单", upstreamProjectId, threads: [thread] }] : [],
      tasks: saved.length ? [task] : [], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  await page.getByRole("button", { name: "今天聊过待跟进 1" }).click();
  await page.getByRole("button", { name: "登记任务 交付讨论" }).click({ timeout: 6000 });
  const form = page.getByRole("form", { name: "从对话登记任务" });
  await expect(form.getByLabel("任务名称")).toHaveValue("交付讨论");
  await form.getByLabel("任务名称").fill(task.title);
  await form.getByLabel("看板项目名称").fill("账单");
  await form.getByLabel("计划日期").fill(task.dueDate);
  await form.getByRole("button", { name: "保存任务" }).click();
  await expect(page.getByRole("link", { name: "继续对话", exact: true })).toHaveAttribute("href", "/mirror/workbench?thread=original-thread");
  expect(saved).toEqual([{
    title: task.title, dueDate: task.dueDate, source: { upstreamConversationId: "recent-native" },
    project: { name: "账单", upstreamProjectId },
  }]);
});

test("opens the exact original conversation after linking a registered official task", async ({ page }) => {
  const task = { id: "planning-row", projectId: "project-a", title: "交付进程", threadId: null,
    state: "in_progress", progress: 60, dueDate: null, updatedAt: "2026-12-03T18:00:00Z" };
  const thread = { id: "saved-thread", title: "原来的开发对话", upstreamConversationId: "original-development" };
  const recorded: unknown[] = [];
  await page.route("**/api/workbench/board**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const threadId = recorded.length ? thread.id : null;
    if (pathname.endsWith("/recent-conversations")) return route.fulfill({ json: { items: [] } });
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [{
      projectId: task.projectId, taskId: "tsk_example", localTaskId: task.id, title: "正式交付任务", threadId,
      status: "active", completedSteps: 3, totalSteps: 5, review: "not_started",
      available: false, enabled: false, officialProjectVerified: false,
    }] } });
    if (pathname.endsWith("/follow-status") || pathname.endsWith("/daily-brief")) return route.fulfill({ json: { configured: false, tasks: [] } });
    if (pathname.endsWith("/tasks/planning-row/original-conversation")) {
      expect(route.request().method()).toBe("PUT");
      recorded.push(route.request().postDataJSON());
      return route.fulfill({ json: { ...task, threadId: thread.id } });
    }
    return route.fulfill({ json: { projects: [{ id: task.projectId, name: "发布", upstreamProjectId: null,
      threads: threadId ? [thread] : [] }], tasks: [{ ...task, threadId }], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  const row = page.getByRole("listitem").filter({ hasText: "正式交付任务" });
  await row.getByRole("button", { name: "关联原对话" }).click();
  await row.getByLabel("原对话链接").fill("https://unrelated.example/c/original-development");
  await row.getByRole("button", { name: "保存关联" }).click();
  await expect(row.getByRole("alert")).toBeVisible();
  expect(recorded).toHaveLength(0);
  await row.getByLabel("原对话链接").fill("https://chatgpt.com/c/original-development");
  await row.getByRole("button", { name: "保存关联" }).click();
  await expect(row.getByRole("link", { name: "继续对话", exact: true })).toHaveAttribute("href", "/mirror/workbench?thread=saved-thread");
  await page.reload();
  await expect(row.getByRole("link", { name: "继续对话", exact: true })).toHaveAttribute("href", "/mirror/workbench?thread=saved-thread");
  expect(recorded).toEqual([{ upstreamConversationId: "original-development" }]);
});

test("puts unassigned official blockers in the same queue and assigns one by its node and task IDs", async ({ page }) => {
  const task = { taskId: "tsk_0123012301230123", nodeId: "node_example", nodeName: "Mac M2",
    title: "核实交付", status: "blocked", completedSteps: 2, totalSteps: 5, review: "unknown", stepTitle: "等待验收文件",
    observedAt: "2026-12-03T19:50:00Z" };
  const project = { id: "project-a", name: "发布", upstreamProjectId: null, threads: [] };
  const assignment: unknown[] = [];
  const linked = { id: "plan-a", projectId: project.id, title: task.title, state: "blocked", progress: 40,
    dueDate: null, threadId: "same-original-thread", updatedAt: task.observedAt };
  await page.route("**/api/workbench/board**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/official/assign")) {
      assignment.push(route.request().postDataJSON());
      return route.fulfill({ json: linked });
    }
    if (pathname.endsWith("/official")) return route.fulfill({ json: {
      tasks: assignment.length ? [{ ...task, localTaskId: linked.id, projectId: project.id, threadId: linked.threadId, available: false, enabled: false }] : [],
      unassigned: assignment.length ? [] : [task],
      inventorySources: [{ nodeId: task.nodeId, name: "Mac M2", state: "read", limitReached: true, observedAt: task.observedAt }],
    } });
    if (pathname.endsWith("/recent-conversations")) return route.fulfill({ json: { items: [] } });
    if (pathname.endsWith("/follow-status") || pathname.endsWith("/daily-brief")) return route.fulfill({ json: { configured: false, tasks: [] } });
    if (pathname.endsWith("/local-agent")) return route.fulfill({ json: { profile: null, notes: [] } });
    return route.fulfill({ json: { projects: [project], tasks: assignment.length ? [linked] : [], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  await page.getByRole("button", { name: "待我处理 1", exact: true }).click();
  const row = page.getByRole("listitem").filter({ hasText: task.title });
  await expect(row.getByText("等待验收文件")).toBeVisible();
  await expect(row.getByRole("checkbox", { name: /自动跟进/ })).toHaveCount(0);
  await row.getByRole("button", { name: "打开任务" }).click();
  await row.getByLabel("原对话链接").fill("https://chatgpt.com/c/verified-original");
  await row.getByRole("button", { name: "关联原对话" }).click();
  await expect(row.getByRole("link", { name: "继续对话" })).toHaveAttribute("href", "/mirror/workbench?thread=same-original-thread");
  expect(assignment).toEqual([{ nodeId: task.nodeId, taskId: task.taskId, upstreamConversationId: "verified-original" }]);
});

test("finds a Task ID beyond the first page and jumps to a matching original conversation", async ({ page }) => {
  const updatedAt = "2026-12-03T19:00:00Z";
  const original = { id: "resume-this-thread", title: "PBX 接手记录", upstreamConversationId: "original-pbx-conversation" };
  const projects = [
    { id: "pbx-project", name: "电话系统", upstreamProjectId: null, threads: [original] },
    { id: "other-project", name: "另一个项目", upstreamProjectId: null, threads: [] },
  ];
  const rows = Array.from({ length: 30 }, (_, index) => ({
    taskId: "tsk_" + index.toString(16).padStart(16, "0"), title: "节点巡检 " + index,
    projectId: projects[1].id, nodeId: "node_fixture", status: "blocked", completedSteps: 1, totalSteps: 2, review: "unknown",
    available: false, enabled: false,
  }));
  const target = { ...rows[0], taskId: "tsk_aa00112233445566", projectId: projects[0].id, title: "确认交接", threadId: original.id };
  await page.route("**/api/workbench/board**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [...rows, target] } });
    if (pathname.endsWith("/follow-status") || pathname.endsWith("/daily-brief")) {
      return route.fulfill({ json: { configured: false, tasks: [] } });
    }
    if (pathname.endsWith("/recent-conversations")) return route.fulfill({ json: { items: [
      { id: original.upstreamConversationId, title: original.title, updatedAt, upstreamProjectId: null, nativePath: "/c/" + original.upstreamConversationId },
      { id: "standalone-discussion", title: "供应商交接", updatedAt, upstreamProjectId: null, nativePath: "/c/standalone-discussion" },
    ] } });
    return route.fulfill({ json: { projects, tasks: [], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  await page.getByRole("button", { name: "待我处理 31", exact: true }).click();
  const tasks = page.getByRole("region", { name: "任务列表" });
  await expect(tasks.getByText(target.title, { exact: true })).toHaveCount(0);
  const search = page.getByRole("searchbox", { name: "查找任务或对话" });
  await search.fill("TSK_AA00112233445566");
  await expect(page.getByRole("button", { name: "待我处理 1", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(tasks.getByRole("link", { name: "继续对话" })).toHaveAttribute("href", "/mirror/workbench?thread=resume-this-thread");
  await expect(page.getByRole("region", { name: "项目列表" }).getByRole("button", { name: "查看 电话系统" })).toBeVisible();

  await search.fill("https://chatgpt.com/c/original-pbx-conversation");
  const discussions = page.getByRole("region", { name: "匹配的对话" });
  await expect(discussions.getByRole("link", { name: original.title })).toHaveCount(1);
  await expect(discussions.getByRole("link", { name: original.title })).toHaveAttribute("href", "/mirror/workbench?thread=resume-this-thread");
  await search.fill("供应商 交接");
  await expect(discussions.getByRole("link", { name: "供应商交接" })).toHaveAttribute("href", "/c/standalone-discussion");
  await page.getByRole("button", { name: "清除查找" }).click();
  await expect(page.getByRole("button", { name: "待我处理 31", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("shows a native query receipt on its matching task and links to the source conversation", async ({ page }) => {
  const taskId = "tsk_1234567890abcdef";
  const nodeId = "node_query_source";
  const projectId = "query-project";
  const path = "/g/g-p-012345678901234567890123456789ab/c/source-of-task-query";
  const task = { taskId, projectId, status: "active", completedSteps: 1, totalSteps: 2, review: "unknown",
    available: false, enabled: false, officialProjectVerified: false };
  await page.route("**/api/workbench/board**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [
      { ...task, nodeId, title: "已查询任务" }, { ...task, nodeId: "node_other", title: "另一设备的任务" },
    ] } });
    if (pathname.endsWith("/follow-status") || pathname.endsWith("/daily-brief"))
      return route.fulfill({ json: { configured: false, tasks: [] } });
    if (pathname.endsWith("/recent-conversations")) return route.fulfill({ json: { items: [] } });
    return route.fulfill({ json: { projects: [{ id: projectId, name: "任务项目", threads: [] }], tasks: [], relations: [],
      coordination: { threadId: "original-thread", title: "Task", nativePath: path, taskQueries: [
        { nodeId, taskId, resultId: "original-response-1", recordedAt: "2026-12-03T20:00:00Z" },
      ] } } });
  });
  await page.goto("/mirror/project-board");
  const verified = page.getByRole("listitem").filter({ hasText: "已查询任务" });
  await verified.getByText("原生查询回执", { exact: true }).click();
  await expect(verified.getByText("original-response-1", { exact: true })).toBeVisible();
  await expect(verified.getByRole("link", { name: "查看原查询对话" })).toHaveAttribute("href", path);
  await expect(page.getByRole("listitem").filter({ hasText: "另一设备的任务" }).getByText("原生查询回执", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "可交给 Agent 0", exact: true })).toBeVisible();
});

test("opens a Core receipt in its original Task conversation from the matching row", async ({ page }) => {
  const projectId = "mirror";
  const taskId = "tsk_1234567890abcdef";
  const task = { projectId, taskId, title: "同步项目进度", status: "active", phase: "execute", completedSteps: 1, totalSteps: 2,
    review: "not_started", available: true, enabled: false, officialProjectVerified: true };
  const coordinationPath = "/g/g-p-012345678901234567890123456789ab/c/shared-task-conversation";
  await page.route("**/api/workbench/board**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/official")) return route.fulfill({ json: { tasks: [{ ...task, nodeId: "node_h200" },
      { ...task, nodeId: "node_other", title: "另一设备的任务" }] } });
    if (pathname.endsWith("/follow-status")) return route.fulfill({ json: { configured: false, tasks: [{
      projectId, nodeId: "node_h200", taskId, stepId: "check", batchId: "core-batch", source: "nexus_core",
      state: "completed", reason: "verified_read_only", updatedAt: "2026-12-03T20:00:00Z", coordinationPath,
      receipts: [{ resultId: "verified-core-result", callId: "core-call", action: "get" }],
    }] } });
    if (pathname.endsWith("/daily-brief")) return route.fulfill({ json: { configured: false } });
    return route.fulfill({ json: { projects: [{ id: projectId, name: "Mirror", threads: [] }], tasks: [], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  const row = page.getByRole("listitem").filter({ hasText: "同步项目进度" });
  await row.getByText("已收到任务查询回执", { exact: true }).click();
  await expect(row.getByText("官方任务查询回执 · verified-core-result", { exact: true })).toBeVisible();
  await expect(row.getByRole("link", { name: "查看本次调度对话" })).toHaveAttribute("href", coordinationPath);
  await expect(row.getByText("进行中", { exact: true })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "另一设备的任务" }).getByText(/verified-core-result/)).toHaveCount(0);
});

test("groups pending Core tasks when the board manages automatic follow through NexusDock", async ({ page }) => {
  const writes = [];
  let enabled = false;
  const targets = [
    { projectId: "alpha", nodeId: "node_first", taskId: "tsk_0000000000000001", title: "项目一的待执行任务" },
    { projectId: "beta", nodeId: "node_second", taskId: "tsk_0000000000000002", title: "项目二的待执行任务" },
  ];
  await page.route("**/api/workbench/board**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/official/follow")) {
      const selection = route.request().postDataJSON();
      writes.push(selection);
      enabled = selection.enabled;
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/official")) return route.fulfill({ json: { coreFollow: { configured: true }, tasks: targets.map((target) => ({
      ...target, status: "active", phase: "execute", stepStatus: "pending", stepId: "next", available: true,
      completedSteps: 0, totalSteps: 1, review: "not_started", enabled, officialProjectVerified: true, followBlockedBy: null,
    })) } });
    if (path.endsWith("/follow-status")) return route.fulfill({ json: { configured: false, tasks: [] } });
    if (path.endsWith("/daily-brief")) return route.fulfill({ json: { configured: false } });
    return route.fulfill({ json: { projects: targets.map(({ projectId }) => ({ id: projectId, name: projectId, threads: [] })),
      tasks: [], relations: [] } });
  });
  await page.goto("/mirror/project-board");
  await expect(page.getByText("NexusDock 负责自动跟进")).toBeVisible();
  await page.getByRole("button", { name: "可交给 Agent 2", exact: true }).click();
  await page.getByRole("button", { name: "全部跟进", exact: true }).click();
  await page.getByRole("button", { name: "已交给 Agent 2", exact: true }).click();
  for (const { title } of targets) await expect(page.getByRole("checkbox", { name: `自动跟进 ${title}` })).toBeChecked();
  expect(writes).toEqual([{ enabled: true, tasks: targets.map(({ projectId, taskId }) => ({ projectId, taskId })) }]);
});

test("surfaces a Core check that needs human attention before any chat was dispatched", async ({ page }) => {
  const checkedAt = "2026-12-03T18:00:00Z";
  const task = { projectId: "alpha", nodeId: "node_h200", taskId: "tsk_1234567890abcdef", title: "核实旧执行器",
    threadId: "original-thread", status: "active", phase: "execute", stepStatus: "in_progress", stepId: "verify",
    available: true, enabled: true, totalSteps: 2, completedSteps: 1, review: "not_started", officialProjectVerified: true,
    executorCheckAt: checkedAt };
  await page.route("**/api/workbench/board**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/official")) return route.fulfill({ json: { coreFollow: { configured: true }, tasks: [
      task, { ...task, taskId: "tsk_aaaaaaaaaaaaaaaa", title: "另一条运行中的任务", executorCheckAt: undefined },
    ] } });
    if (path.endsWith("/follow-status")) return route.fulfill({ json: { configured: false, tasks: [] } });
    if (path.endsWith("/daily-brief")) return route.fulfill({ json: { configured: true, brief: {
      day: "2026-12-03", generatedAt: checkedAt, completed: [], inProgress: [], weekDue: [], overdue: [],
      attention: [{ id: task.taskId, title: "简报中的原开发对话", threadId: task.threadId, projectId: task.projectId,
        status: "active", progress: 50, followReason: "executor_unverified" }],
    } } });
    return route.fulfill({ json: { projects: [{ id: task.projectId, name: "项目", threads: [{ id: task.threadId, title: "原开发对话" }] }],
      tasks: [], relations: [], coordination: { threadId: "shared-thread", title: "调度", nativePath: "/g/g-p-example/c/shared" } } });
  });
  await page.goto("/mirror/project-board");
  await page.getByRole("button", { name: "待我处理 1", exact: true }).click();
  const row = page.getByRole("region", { name: "任务列表" }).getByRole("listitem").filter({ hasText: task.title });
  await expect(row.getByText("执行器待核实", { exact: true })).toBeVisible();
  await expect(row.getByText("50%", { exact: true })).toBeVisible();
  await expect(row.getByRole("link", { name: "继续对话" })).toHaveAttribute("href", "/mirror/workbench?thread=original-thread");
  await expect(row.getByRole("link", { name: "查看调度对话" })).toHaveCount(0);
  await expect(page.getByText("另一条运行中的任务")).toHaveCount(0);
  await page.getByText("10:00 工作简报", { exact: true }).click();
  const brief = page.getByRole("listitem").filter({ hasText: "简报中的原开发对话" });
  await expect(brief.getByText("执行器待核实", { exact: true })).toBeVisible();
  await expect(brief.getByRole("link", { name: "简报中的原开发对话" })).toHaveAttribute("href", "/mirror/workbench?thread=original-thread");
});
});
