import { expect, test } from "@playwright/test";

test.describe("browser / Mirror project board", () => {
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
    await route.fulfill({ status: 404, json: { error: "Not found" } });
  });

  await page.goto("/mirror/project-board");
  await expect(page.getByRole("heading", { name: "项目总览" })).toBeVisible();
  await page.getByRole("button", { name: /查看 Alpha/ }).click();
  await expect(page.getByText("发布核对").last()).toBeVisible();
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
});
