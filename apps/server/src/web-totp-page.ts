type State = "off" | "setup" | "login" | "settings";

const codeField = `<label for="code">动态验证码</label>
<input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>`;
const screens: Record<State, { title: string; content: string }> = {
  off: { title: "登录安全", content: "<p>动态码登录尚未启用。请联系 Mirror 服务器管理员启用首次绑定。</p>" },
  setup: { title: "绑定 Google Authenticator", content: `<p>输入 Mirror 的一次性设置密钥，然后用 Google Authenticator 扫码。</p>
<form data-action="setup"><label for="key">一次性设置密钥</label>
<input id="key" name="key" type="password" autocomplete="off" required maxlength="128">
<button type="submit">生成绑定二维码</button></form>
<form data-action="confirm" hidden>
<img id="qr" width="240" height="240" alt="Google Authenticator 绑定二维码">
<details><summary>手动输入设置密钥</summary><code id="secret"></code></details>
${codeField}<button type="submit">验证并进入 Mirror</button></form>` },
  login: { title: "登录 Mirror", content: `<p>输入 Google Authenticator 中 Mirror 的 6 位动态验证码。</p>
<form data-action="login">${codeField}<button type="submit">验证并登录</button></form>` },
  settings: { title: "登录安全", content: `<p class="enabled">动态码已启用</p>
<p>浏览器重新登录时，需要输入 Google Authenticator 的动态验证码。</p>
<form data-action="logout"><button type="submit" class="secondary">退出此浏览器</button></form>` },
};

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function securityPage(state: State, next: string, nonce: string): string {
  const { title, content } = screens[state];
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Mirror</title>
<style nonce="${nonce}">
  :root{color-scheme:light dark;font:16px/1.55 system-ui,sans-serif}
  body{margin:0;background:Canvas;color:CanvasText}
  main{width:min(100% - 2rem,27rem);margin:clamp(2rem,12vh,7rem) auto}
  header{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin-bottom:2rem}
  h1{font-size:clamp(1.55rem,6vw,2.1rem);margin:0;letter-spacing:-.025em}
  a{color:inherit;text-underline-offset:.22em}
  p{margin:.8rem 0 1.2rem}
  input,button{box-sizing:border-box;font:inherit;border:1px solid color-mix(in srgb,CanvasText 23%,Canvas);border-radius:.65rem;min-height:44px;padding:.55rem .78rem}
  label,input{display:block;width:100%}
  label{margin-bottom:.35rem;font-weight:550}
  input{background:Canvas;color:CanvasText}
  input#code{letter-spacing:.16em;font-variant-numeric:tabular-nums}
  button{margin-top:.8rem;cursor:pointer;background:CanvasText;color:Canvas}
  button.secondary{background:Canvas;color:CanvasText}
  button:disabled{opacity:.55;cursor:wait}
  img{display:block;max-width:100%;height:auto;border:1px solid #dedede;border-radius:.6rem;background:white}
  details{margin:1rem 0}
  code{display:block;padding:.6rem 0;overflow-wrap:anywhere}
  .enabled{display:inline-block;border-radius:2rem;border:1px solid color-mix(in srgb,CanvasText 20%,Canvas);padding:.28rem .85rem}
  #notice:empty{display:none}
</style>
<main data-next="${escapeAttribute(next)}">
<header><strong>Mirror</strong>${state === "settings" || state === "off" ? '<a href="/">项目总览</a>' : ""}</header>
<h1>${title}</h1>${content}
<p id="notice" role="status" aria-live="polite"></p>
</main>
<script nonce="${nonce}">
const root = document.querySelector("main");
const notice = document.querySelector("#notice");
const errorText = "请求失败，请稍后重试。";
for (const form of document.querySelectorAll("form")) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const action = form.dataset.action;
    const button = form.querySelector("button");
    const fields = Object.fromEntries(new FormData(form));
    button.disabled = true;
    notice.textContent = "";
    try {
      const res = await fetch("/api/mirror/security/" + action, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fields), redirect: "error"
      });
      if (res.status === 204) { location.replace("/mirror/security"); return; }
      const data = await res.json();
      if (!res.ok) { notice.textContent = data.error || errorText; return; }
      if (action === "setup") {
        document.querySelector("#qr").src = data.qr;
        document.querySelector("#secret").textContent = data.secret;
        const confirm = document.querySelector('form[data-action="confirm"]');
        form.reset();
        form.hidden = true;
        confirm.hidden = false;
        confirm.querySelector("input").focus();
        return;
      }
      location.replace(root.dataset.next);
    } catch {
      notice.textContent = errorText;
    } finally {
      if (action !== "setup") form.reset();
      button.disabled = false;
    }
  });
}
</script></html>`;
}
