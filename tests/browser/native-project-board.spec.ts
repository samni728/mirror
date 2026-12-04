import { expect, test } from "@playwright/test";
import { injectionCss, injectionJs } from "../../apps/server/dist/mirror-controls.js";

test.describe("browser / native ChatGPT project board", () => {
  test("uses the board as the root view and keeps the original ChatGPT home reachable", async ({ page }) => {
    await page.route((url) => url.pathname === "/", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: `
      <!doctype html><html><body style="margin:0">
        <aside id="app-shell-sidebar" style="position:fixed;inset:0 auto 0 0;width:180px">
          <nav data-app-navigation-rail><div data-appearance><button data-sidebar-destination="home">ChatGPT</button></div></nav>
        </aside>
        <main data-app-shell-main-surface style="margin-inline-start:180px">
          <div data-app-shell-main-content-layout style="height:660px"><textarea aria-label="ChatGPT 输入"></textarea></div>
        </main>
      </body></html>` }));
    await page.route("**/api/workbench/board", (route) => route.fulfill({ json: { projects: [], tasks: [], relations: [],
      coordination: { threadId: "shared-thread", title: "调度对话", nativePath: "/g/g-p-example/c/task-thread" },
    } }));
    await page.goto("/");
    await page.addStyleTag({ content: injectionCss });
    await page.addScriptTag({ content: injectionJs });
    const frame = page.frameLocator('iframe[title="项目进度"]');
    const entry = page.getByRole("button", { name: "项目进度" });
    await expect(frame.getByRole("heading", { name: "项目总览" })).toBeVisible();
    await expect(page.getByRole("link", { name: "登录安全设置" })).toHaveAttribute("href", "/mirror/security");
    await expect(frame.getByRole("link", { name: "打开调度对话" }))
      .toHaveAttribute("href", "/mirror/workbench?thread=shared-thread&embedded=1");
    await expect(entry).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("button", { name: "ChatGPT" }).click();
    await expect(entry).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("textbox", { name: "ChatGPT 输入" }).fill("保留这条草稿");
    await entry.click();
    await expect(frame.getByRole("heading", { name: "项目总览" })).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await page.goto("/?view=chat");
    await page.addScriptTag({ content: injectionJs });
    await expect(page.getByRole("button", { name: "项目进度" })).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("textbox", { name: "ChatGPT 输入" })).toBeVisible();
  });

  test("keeps the selected Project and existing Thread when ChatGPT replaces its main surface", async ({ page }) => {
    await page.route("**/h200-native-refresh", (route) => route.fulfill({ contentType: "text/html", body: `
      <!doctype html><html><body style="margin:0">
        <aside id="app-shell-sidebar" style="position:fixed;inset:0 auto 0 0;width:230px">
          <nav data-app-navigation-rail><div data-appearance><button data-sidebar-destination="home">Home</button></div></nav>
        </aside>
        <main data-app-shell-main-surface style="margin-inline-start:230px">
          <div data-app-shell-main-content-layout style="height:660px"><p>ChatGPT</p></div>
        </main>
      </body></html>` }));
    const thread = { id: "original-thread", title: "共享任务跟进", mode: "chat" };
    const project = { id: "native-project", name: "Task", threads: [thread], repository: null };
    await page.route("**/api/workbench/**", (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.endsWith("/board")) return route.fulfill({ json: { projects: [project], tasks: [], relations: [] } });
      if (pathname.endsWith("/projects")) return route.fulfill({ json: { projects: [project], folderEnabled: false } });
      if (pathname.endsWith("/threads/original-thread")) {
        return route.fulfill({ json: { thread: { ...thread, projectId: project.id }, model: "auto", messages: [] } });
      }
      return route.fulfill({ status: 404, json: { error: "Not found" } });
    });
    await page.goto("/h200-native-refresh");
    await page.addStyleTag({ content: injectionCss });
    await page.addScriptTag({ content: injectionJs });
    await page.getByRole("button", { name: "项目进度" }).click();
    const frame = page.frameLocator('iframe[title="项目进度"]');
    await frame.getByRole("button", { name: "查看 Task" }).click();
    const saved = frame.getByRole("link", { name: thread.title, exact: true });
    const destination = "/mirror/workbench?thread=original-thread&embedded=1";
    await expect(saved).toHaveAttribute("href", destination);

    async function replaceMain(width: number) {
      await page.evaluate((left) => {
        const main = document.querySelector("[data-app-shell-main-surface]")!;
        main.outerHTML = `<main data-app-shell-main-surface style="margin-inline-start:${left}px">
          <div data-app-shell-main-content-layout style="height:650px"><p>ChatGPT 更新后的内容</p></div></main>`;
      }, width);
    }
    await replaceMain(248);
    await expect(saved).toBeVisible();
    await expect.poll(async () => (await page.locator('iframe[title="项目进度"]').boundingBox())?.x).toBe(248);
    await saved.click();
    await expect(frame.getByRole("heading", { name: thread.title, exact: true })).toBeVisible();
    await replaceMain(264);
    await expect.poll(async () => (await page.locator('iframe[title="项目进度"]').boundingBox())?.x).toBe(264);
    await expect(frame.getByRole("heading", { name: thread.title, exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/h200-native-refresh$/);
  });

  test("opens the board in the native center, keeps ChatGPT navigation, and restores a draft", async ({ page }) => {
    await page.route("**/h200-native-fixture", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: `
      <!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body>
        <aside id="app-shell-sidebar" style="position:fixed;inset:0 auto 0 0;width:245px">
          <nav data-app-navigation-rail style="width:48px"><div data-appearance>
            <button data-sidebar-destination="home" aria-label="Home">Home</button>
            <button data-sidebar-destination="builtin:customize" aria-label="Plugins">Plugins</button>
          </div></nav>
          <div data-sidebar-navigation-root><a href="#original-chat">原来的 ChatGPT 会话</a></div>
        </aside>
        <main data-app-shell-main-surface style="margin-inline-start:245px">
          <header data-app-shell-titlebar><button>Chat</button><button>Work</button></header>
          <div data-app-shell-main-content-layout style="height:700px">
            <textarea id="prompt-textarea" aria-label="ChatGPT 输入">保留这条草稿</textarea>
          </div>
        </main>
      </body></html>` }));
    await page.route("**/api/workbench/board", (route) => route.fulfill({ json: { projects: [], tasks: [], relations: [] } }));
    await page.goto("/h200-native-fixture");
    await page.addStyleTag({ content: injectionCss });
    await page.addScriptTag({ content: injectionJs });
    const rail = page.locator("nav[data-app-navigation-rail]");
    const entry = rail.getByRole("button", { name: "项目进度" });
    const nativeModes = page.locator("[data-app-shell-titlebar]");
    await expect(nativeModes.getByRole("button", { name: "Work" })).toBeVisible();
    await expect(entry).toBeVisible();
    expect(await entry.evaluate((el) => el.previousElementSibling?.getAttribute("data-sidebar-destination"))).toBe("builtin:customize");
    await entry.click();
    await expect(page).toHaveURL(/\/h200-native-fixture$/);
    await expect(page.getByRole("link", { name: "原来的 ChatGPT 会话" })).toBeVisible();
    const center = page.locator("[data-app-shell-main-content-layout]");
    const panelFrame = page.locator('iframe[title="项目进度"]');
    const frame = page.frameLocator('iframe[title="项目进度"]');
    await expect(frame.getByRole("heading", { name: "项目总览" })).toBeVisible();
    await expect(frame.getByRole("navigation", { name: "Mirror" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "返回 ChatGPT" })).toHaveCount(0);
    await expect(nativeModes).toBeHidden();
    expect(await panelFrame.boundingBox()).toEqual(await center.boundingBox());
    await page.getByRole("link", { name: "原来的 ChatGPT 会话" }).click();
    await expect(entry).toHaveAttribute("aria-expanded", "false");
    await expect(nativeModes.getByRole("button", { name: "Work" })).toBeVisible();
    await expect(page.getByLabel("ChatGPT 输入")).toHaveValue("保留这条草稿");
  });

  test("opens and closes the same board from the compact ChatGPT header", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 740 });
    await page.route("**/h200-native-mobile", (route) => route.fulfill({ contentType: "text/html", body: `
      <!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><body style="margin:0">
        <aside style="display:none"><div id="app-shell-sidebar">
          <nav data-app-navigation-rail><div data-appearance><button data-sidebar-destination="home">Home</button></div></nav>
        </div></aside>
        <button aria-label="Show sidebar" style="position:fixed;z-index:31;left:8px;top:8px;width:36px;height:36px">Menu</button>
        <main data-app-shell-main-surface>
          <header data-app-shell-titlebar style="display:flex;height:52px;align-items:center;pointer-events:none">
            <div><button>Chat</button><button>Work</button></div>
          </header>
          <div data-app-shell-main-content-layout style="height:650px">
            <textarea aria-label="ChatGPT 输入">原有对话草稿</textarea>
          </div>
        </main>
      </body></html>` }));
    await page.route("**/api/workbench/board", (route) => route.fulfill({ json: { projects: [], tasks: [], relations: [] } }));
    await page.goto("/h200-native-mobile");
    await page.addStyleTag({ content: injectionCss });
    await page.addScriptTag({ content: injectionJs });

    const header = page.locator("[data-app-shell-titlebar]");
    const entry = header.getByRole("button", { name: "项目进度", exact: true });
    await expect(entry).toBeVisible();
    await expect(header.getByRole("link", { name: "登录安全设置" })).toHaveAttribute("href", "/mirror/security");
    const menu = page.getByRole("button", { name: "Show sidebar" });
    const menuBox = await menu.boundingBox();
    const entryBox = await entry.boundingBox();
    expect(entryBox!.x).toBeGreaterThanOrEqual(menuBox!.x + menuBox!.width);
    await entry.click();
    const frame = page.frameLocator('iframe[title="项目进度"]');
    await expect(frame.getByRole("heading", { name: "项目总览" })).toBeVisible();
    await expect(header.getByRole("button", { name: "Work" })).toBeHidden();
    await expect(menu).toBeVisible();
    await expect(page).toHaveURL(/\/h200-native-mobile$/);
    await entry.click();
    await expect(frame.getByRole("heading", { name: "项目总览" })).toBeHidden();
    await expect(header.getByRole("button", { name: "Work" })).toBeVisible();
    await expect(page.getByLabel("ChatGPT 输入")).toHaveValue("原有对话草稿");
  });
});
