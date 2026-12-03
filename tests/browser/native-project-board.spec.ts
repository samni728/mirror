import { expect, test } from "@playwright/test";
import { injectionCss, injectionJs } from "../../apps/server/dist/mirror-controls.js";

test.describe("browser / native ChatGPT project board", () => {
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
    const frame = center.frameLocator('iframe[title="项目进度"]');
    await expect(frame.getByRole("heading", { name: "项目总览" })).toBeVisible();
    await expect(frame.getByRole("navigation", { name: "Mirror" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "返回 ChatGPT" })).toHaveCount(0);
    await expect(nativeModes).toBeHidden();
    await page.getByRole("link", { name: "原来的 ChatGPT 会话" }).click();
    await expect(entry).toHaveAttribute("aria-expanded", "false");
    await expect(nativeModes.getByRole("button", { name: "Work" })).toBeVisible();
    await expect(page.getByLabel("ChatGPT 输入")).toHaveValue("保留这条草稿");
  });
});
