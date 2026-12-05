import { expect, test, type Page } from "@playwright/test";

interface Project {
  id: string;
  name: string;
  folder: string | null;
  model: string;
  instructions: string;
  memory: string;
  threads: Array<{ id: string; title: string }>;
}

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: "done";
  nativeReceipts?: Array<{ tool: string; callId: string; resultId: string }>;
}

interface ChatRequest {
  prompt: string;
  includeContext: boolean;
  useNexusDock?: boolean;
}

async function stubWorkbench(
  page: Page,
  { initialProject, delayFirstTranscript, nexusEnabled = false, nativeNexusDockEnabled = false }: {
    initialProject?: Project;
    delayFirstTranscript?: Promise<void>;
    nexusEnabled?: boolean;
    nativeNexusDockEnabled?: boolean;
  } = {},
) {
  let project = initialProject;
  let threadModel = initialProject?.model;
  const messages: Message[] = [];
  const sends: ChatRequest[] = [];
  const changes: Partial<Project>[] = [];

  await page.route("**/api/workbench/**", async (route) => {
    const request = route.request();
    const method = request.method();
    const endpoint = new URL(request.url()).pathname.replace("/api/workbench", "");

    if (endpoint === "/projects" && method === "GET") {
      return route.fulfill({
        json: { projects: project ? [project] : [], folderEnabled: true, nexusEnabled, nativeNexusDockEnabled },
      });
    }

    if (endpoint === "/projects" && method === "POST") {
      project = {
        name: "",
        folder: null,
        model: "auto",
        instructions: "",
        memory: "",
        ...request.postDataJSON(),
        id: "project-a",
        threads: [],
      };
      return route.fulfill({ status: 201, json: project });
    }

    if (project && endpoint === "/projects/project-a" && method === "PATCH") {
      const change = request.postDataJSON();
      changes.push(change);
      project = { ...project, ...change };
      return route.fulfill({ json: project });
    }

    if (project && endpoint === "/projects/project-a/threads" && method === "POST") {
      const thread = { id: "thread-a", title: request.postDataJSON().title };
      project.threads.push(thread);
      threadModel = project.model;
      return route.fulfill({ status: 201, json: thread });
    }

    if (project?.threads[0] && endpoint === "/threads/thread-a" && method === "GET") {
      if (sends.length === 1) await delayFirstTranscript;
      return route.fulfill({
        json: {
          thread: { ...project.threads[0], projectId: project.id },
          model: threadModel,
          messages,
          upstreamConversationId: messages.length ? "upstream-thread-a" : null,
          nativeChatUrl: messages.length ? "/c/upstream-thread-a" : "/",
        },
      });
    }

    if (endpoint === "/threads/thread-a/chat" && method === "POST") {
      const send: ChatRequest = request.postDataJSON();
      sends.push(send);
      const response = send.includeContext ? "已读取项目上下文。" : "已继续同一 Thread。";
      const messageNumber = messages.length + 1;
      messages.push(
        { id: `message-${messageNumber}`, role: "user", status: "done", content: send.prompt },
        { id: `message-${messageNumber + 1}`, role: "assistant", status: "done", content: response },
      );
      const event = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      return route.fulfill({
        contentType: "text/event-stream",
        body: event("delta", { delta: response.slice(0, 4) })
          + event("delta", { delta: response.slice(4) })
          + event("done", { text: response, conversationId: "thread-a", model: threadModel }),
      });
    }

    return route.fulfill({ status: 404, json: { error: "Unexpected workbench route" } });
  });
  return { sends, changes, messages };
}

test.describe("browser / workbench", () => {
  test("restores a legacy Thread by exact conversation ID and opens its original link", async ({ page }) => {
    const originalConversation = "5e44191d-cd15-4221-aa33-7bced62c8561";
    const project = {
      id: "project-a", name: "旧聊天归档", folder: "", instructions: "", memory: "", model: "auto",
      upstreamProjectId: "g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      threads: [] as Array<{id: string; title: string}>,
    };
    const original = { id: "legacy-thread-a", title: "原来的测试聊天" };
    await page.route("**/api/workbench/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/projects")) {
        return route.fulfill({ json: { projects: [project], folderEnabled: false, legacyThreadRestoreEnabled: true } });
      }
      if (path.endsWith("/restore-threads")) {
        expect(route.request().postDataJSON()).toEqual({ conversationIds: [originalConversation] });
        project.threads = [original];
        return route.fulfill({ json: { threads: [{ ...original, upstreamConversationId: originalConversation, needsSync: true }] } });
      }
      if (path.endsWith("/legacy-thread-a")) {
        return route.fulfill({ json: {
          thread: { ...original, projectId: project.id }, model: "auto",
          upstreamConversationId: originalConversation, upstreamProjectId: project.upstreamProjectId, upstreamProjectMembership: "verified",
          messages: [{ id: "history", role: "assistant", content: "原有消息内容", status: "done" }],
        } });
      }
      return route.fulfill({ status: 404, json: { error: "Unexpected workbench request" } });
    });
    await page.goto("/mirror/workbench");
    await page.getByRole("button", { name: "恢复原有 Thread" }).click();
    const dialog = page.getByRole("dialog", { name: "恢复原有 Thread" });
    await dialog.getByLabel("ChatGPT Conversation ID", { exact: false }).fill(originalConversation);
    await dialog.getByRole("button", { name: "核实并恢复" }).click();
    await expect(dialog.getByText("打开后可同步 ChatGPT 的新消息。")).toBeVisible();
    await dialog.getByRole("button", { name: original.title }).click();
    await expect(page).toHaveURL(/thread=legacy-thread-a$/);
    await expect(page.getByText("原有消息内容")).toBeVisible();
    await page.reload();
    await expect(page.getByText("原有消息内容")).toBeVisible();
  });

  test("links a native Project chat and retains the Project conversation path after reload", async ({ page }) => {
    const projectId = "g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const project = {
      id: "project-a", name: "原生项目", instructions: "", memory: "", model: "auto", folder: "",
      upstreamProjectId: projectId, threads: [{ id: "thread-a", title: "原生会话" }],
    };
    let attached = false;
    await page.route("**/api/workbench/**", async (route) => {
      const request = route.request();
      if (request.url().endsWith("/projects")) return route.fulfill({ json: { projects: [project], folderEnabled: false } });
      if (request.url().endsWith("/bind")) {
        expect(request.postDataJSON()).toEqual({ upstreamConversationId: "verified" });
        attached = true;
      }
      if (request.url().endsWith("/threads/thread-a") || request.url().endsWith("/bind")) {
        return route.fulfill({ json: {
          thread: { ...project.threads[0], projectId: project.id }, model: "auto", messages: [], imported: 0,
          upstreamProjectId: projectId, upstreamProjectMembership: attached ? "verified" : "unverified",
          upstreamConversationId: attached ? "verified" : null,
          nativeProjectUrl: `https://chatgpt.com/g/${projectId}/project`,
          nativeChatUrl: attached ? `https://chatgpt.com/g/${projectId}/c/verified` : "/",
        } });
      }
      return route.fulfill({ status: 404 });
    });

    await page.goto("/mirror/workbench?thread=thread-a");
    await expect(page.getByRole("link", { name: "打开 ChatGPT Project" })).toHaveAttribute("href", `https://chatgpt.com/g/${projectId}/project`);
    await page.getByLabel("ChatGPT 会话 ID").fill("verified");
    await page.getByRole("button", { name: "验证并关联" }).click();
    await expect(page.getByText("已关联 ChatGPT 会话。")).toBeVisible();
    await page.reload();
    await expect(page.getByRole("link", { name: "在 ChatGPT 使用 NexusDock App" })).toHaveAttribute("href", `https://chatgpt.com/g/${projectId}/c/verified`);
  });

  test("creates and resumes a project thread with explicit context selection", async ({ page }) => {
    let releaseTranscript!: () => void;
    const delayFirstTranscript = new Promise<void>((resolve) => {
      releaseTranscript = resolve;
    });
    const { sends, changes } = await stubWorkbench(page, { delayFirstTranscript });
    await page.goto("/mirror/workbench");

    await page.getByRole("button", { name: "新建项目", exact: true }).click();
    const newProject = page.getByRole("dialog", { name: "新建项目" });
    await newProject.getByLabel("项目名称", { exact: true }).fill("NexusDock 演示");
    await newProject.getByLabel("项目文件夹").fill("team/demo");
    await newProject.getByRole("button", { name: "创建项目", exact: true }).click();

    await page.getByRole("button", { name: "项目设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "项目设置" });
    await expect(settings.getByLabel("项目文件夹")).toHaveValue("team/demo");
    await settings.getByLabel("默认模型", { exact: true }).fill("gpt-test");
    await settings.getByLabel("项目提示词", { exact: true }).fill("遵循项目交付规则");
    await settings.getByLabel("项目记忆", { exact: true }).fill("保留上次的部署决定");
    await settings.getByRole("button", { name: "保存设置", exact: true }).click();
    await expect(settings).toBeHidden();
    expect(changes).toEqual([{
      name: "NexusDock 演示",
      folder: "team/demo",
      model: "gpt-test",
      defaultThreadMode: "chat",
      instructions: "遵循项目交付规则",
      memory: "保留上次的部署决定",
    }]);

    await page.getByRole("button", { name: "新建 Thread", exact: true }).click();
    const newThread = page.getByRole("dialog", { name: "新建 Thread" });
    await newThread.getByLabel("Thread 标题", { exact: true }).fill("部署计划");
    await newThread.getByRole("button", { name: "创建 Thread", exact: true }).click();
    await expect(page).toHaveURL(/\?thread=thread-a$/);
    await expect(page.getByText("模型 gpt-test", { exact: true })).toBeVisible();

    const includeContext = page.getByRole("checkbox", { name: /发送项目上下文/ });
    const composer = page.getByLabel("输入消息", { exact: true });
    const sendButton = page.getByRole("button", { name: "发送", exact: true });

    await expect(includeContext).not.toBeChecked();
    await includeContext.check();
    await composer.fill("请读取项目设置。");
    await sendButton.click();
    await expect(page.getByText("已读取项目上下文。", { exact: true })).toBeVisible();
    releaseTranscript();

    await page.reload();
    await expect(page.getByText("请读取项目设置。", { exact: true })).toBeVisible();
    await expect(page.getByText("已读取项目上下文。", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "在 ChatGPT 使用 NexusDock App" }))
      .toHaveAttribute("href", "/c/upstream-thread-a");
    await expect(includeContext).not.toBeChecked();
    await composer.fill("继续上一次任务。");
    await sendButton.click();
    await expect(page.getByText("已继续同一 Thread。", { exact: true })).toBeVisible();
    expect(sends).toEqual([
      { prompt: "请读取项目设置。", includeContext: true },
      { prompt: "继续上一次任务。", includeContext: false },
    ]);
  });

  test("opens a saved project thread from the mobile project list", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubWorkbench(page, {
      initialProject: {
        id: "project-a", name: "NexusDock 演示", folder: null, model: "auto",
        instructions: "", memory: "", threads: [{ id: "thread-a", title: "部署计划" }],
      },
    });
    await page.goto("/mirror/workbench");
    await expect(page.getByRole("heading", { name: "NexusDock 演示", exact: true })).toBeVisible();

    const projectList = page.getByRole("button", { name: "项目列表", exact: true });
    await expect(projectList).toHaveAttribute("aria-expanded", "false");
    await projectList.click();
    await expect(projectList).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("button", { name: "部署计划", exact: true }).click();

    await expect(page.getByRole("heading", { name: "部署计划", exact: true })).toBeVisible();
    await expect(projectList).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByLabel("输入消息", { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\?thread=thread-a$/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });

  test("syncs native messages on demand and guards concurrent sends", async ({ page }) => {
    const project: Project = {
      id: "project-a", name: "NexusDock 演示", folder: null, model: "auto",
      instructions: "", memory: "", threads: [{ id: "thread-a", title: "部署计划" }],
    };
    const { messages, sends } = await stubWorkbench(page, { initialProject: project });
    const methods: string[] = [];
    let releaseFirstSync!: () => void;
    const firstSync = new Promise<void>((resolve) => {
      releaseFirstSync = resolve;
    });
    await page.route("**/api/workbench/threads/thread-a/sync", async (route) => {
      methods.push(route.request().method());
      if (methods.length === 3) {
        return route.fulfill({ status: 409, json: { error: "ChatGPT 会话已切换到另一分支" } });
      }
      const first = methods.length === 1;
      if (first) {
        await firstSync;
        messages.push(
          { id: "native-user", role: "user", content: "继续用原生 App 分析", status: "done" },
          {
            id: "native-reply", role: "assistant", content: "来自原生会话的答复", status: "done",
            nativeReceipts: [{ tool: "agentdock_context", callId: "native-call", resultId: "native-result" }],
          },
        );
      }
      return route.fulfill({
        json: {
          imported: first ? 2 : 0,
          thread: { ...project.threads[0], projectId: project.id },
          model: project.model,
          messages,
          upstreamConversationId: "upstream-thread-a",
          nativeChatUrl: "/c/upstream-thread-a",
        },
      });
    });
    await page.goto("/mirror/workbench?thread=thread-a");
    const sync = page.getByRole("button", { name: "同步 ChatGPT 消息", exact: true });
    const native = page.getByRole("link", { name: "在 ChatGPT 使用 NexusDock App" });
    const composer = page.getByLabel("输入消息", { exact: true });
    const send = page.getByRole("button", { name: "发送", exact: true });
    await expect(page.getByText(/先发送一条消息.*关联/)).toBeVisible({ timeout: 2_000 });
    await expect(sync).toHaveCount(0);
    await expect(native).toHaveCount(0);
    expect(methods).toEqual([]);

    await composer.fill("建立同一会话");
    await send.click();
    await expect(native).toHaveAttribute("href", "/c/upstream-thread-a");
    await composer.fill("保留未发送草稿");
    expect(methods).toEqual([]);
    await sync.click();
    await expect(sync).toBeDisabled();
    await expect(send).toBeDisabled();
    await composer.press("Control+Enter");
    releaseFirstSync();
    await expect(page.getByText("来自原生会话的答复", { exact: true })).toBeVisible();
    const receipts = page.getByRole("list", { name: "NexusDock 工具回执" });
    await expect(receipts.getByRole("listitem")).toContainText("agentdock_context");
    await expect(page.getByRole("status").filter({ hasText: "已同步 2 条消息" })).toBeVisible();
    await expect(composer).toHaveValue("保留未发送草稿");
    await expect(send).toBeEnabled();
    expect(sends).toHaveLength(1);

    await sync.click();
    await expect(page.getByRole("status").filter({ hasText: "没有新消息" })).toBeVisible();
    await sync.click();
    await expect(page.getByRole("alert").filter({ hasText: "ChatGPT 会话已切换到另一分支" })).toBeVisible();
    await expect(page.getByText("来自原生会话的答复", { exact: true })).toHaveCount(1);
    expect(methods).toEqual(["POST", "POST", "POST"]);
    await page.reload();
    await expect(receipts.getByRole("listitem")).toHaveCount(1);
  });

  test("the native NexusDock opt-in applies only to the selected turn", async ({ page }) => {
    const project: Project = {
      id: "project-a", name: "NexusDock 演示", folder: null, model: "auto",
      instructions: "", memory: "", threads: [{ id: "thread-a", title: "原生 App" }],
    };
    const { sends } = await stubWorkbench(page, { initialProject: project, nativeNexusDockEnabled: true });
    await page.goto("/mirror/workbench?thread=thread-a");
    const nexus = page.getByRole("checkbox", { name: "本轮使用 NexusDock App" });
    const composer = page.getByLabel("输入消息", { exact: true });
    const send = page.getByRole("button", { name: "发送", exact: true });
    await expect(nexus).not.toBeChecked();
    await nexus.check();
    await composer.fill("读取设备状态");
    await send.click();
    await expect(nexus).not.toBeChecked();
    await expect(page.getByText("已继续同一 Thread。", { exact: true })).toHaveCount(1);
    await composer.fill("普通续接");
    await send.click();
    await expect.poll(() => sends).toEqual([
      { prompt: "读取设备状态", includeContext: false, useNexusDock: true },
      { prompt: "普通续接", includeContext: false },
    ]);
  });

  test("shows the configured NexusDock device status on demand", async ({ page }) => {
    await stubWorkbench(page, { nexusEnabled: true });
    const methods: string[] = [];
    await page.route("**/api/workbench/nexus/status", (route) => {
      methods.push(route.request().method());
      return route.fulfill({
        json: {
          checkedAt: "2026-12-02T14:00:00Z",
          nodes: [{ name: "工作台设备", online: true }, { name: "备用设备", online: false }],
        },
      });
    });
    await page.goto("/mirror/workbench");
    const query = page.getByRole("button", { name: "查询 NexusDock", exact: true });
    await expect(query).toBeVisible();
    expect(methods).toEqual([]);
    await query.click();

    const status = page.getByRole("dialog", { name: "NexusDock 设备状态" });
    await expect(status.getByRole("listitem").filter({ hasText: "工作台设备" })).toContainText("在线");
    await expect(status.getByRole("listitem").filter({ hasText: "备用设备" })).toContainText("离线");
    expect(methods.length).toBeGreaterThan(0);
    expect(methods.every((method) => method === "POST")).toBe(true);
    await status.getByRole("button", { name: "完成", exact: true }).click();
    await expect(status).toBeHidden();
  });
});
