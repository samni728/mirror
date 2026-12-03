import { expect, test } from "@playwright/test";

test.describe("browser / Mirror project board", () => {
test("opens the board, follows a project relation, and starts a project Work thread", async ({ page }) => {
  const alpha = { id: "alpha", name: "Alpha", upstreamProjectId: null, threads: [], repository: null, branch: "main", localCommit: null };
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
  await page.getByRole("link", { name: "新建 Work Thread" }).click();
  await expect(page).toHaveURL(/\/mirror\/workbench\?project=alpha&new=1&mode=work/);
  await expect(page.getByRole("dialog").getByRole("combobox", { name: /模式/ })).toHaveValue("work");
});
});
