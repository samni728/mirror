import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { tokenMatches } from "./security.js";
import { fingerprintValue, getSession } from "./store.js";
import { redeemNexusDeviceAccess } from "./workbench-nexus.js";
import { enrollNexusOAuthSession, readNexusOAuthConnection } from "./workbench-nexus-oauth.js";
import { nexusEnrollmentSessionBinding, prepareStagedTaskGrant } from "./workbench-nexus-task-sync.js";

export { nexusEnrollmentSessionBinding };

export const nexusEnrollmentCallbackPath = "/api/workbench/nexus-oauth/callback";
export const nexusDeviceAccessPath = "/mirror/nexus-device-access";
const oauthValue = z.string().regex(/^[A-Za-z0-9._~-]{1,512}$/);
const stateValue = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
const enrollment = z.object({
  issuer: z.string().max(2048), redirectUri: z.string().max(2048), clientId: oauthValue,
  state: stateValue, verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  accountId: z.string().min(1).max(250).refine((value) => value !== "default"),
  sessionBinding: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int().positive(),
}).strict();
const callback = z.object({ code: oauthValue, state: stateValue }).passthrough();
const deviceAccessStage = z.object({ key: stateValue, expiresAt: z.number().int().positive() }).strict();
const deviceAccessInput = z.object({ key: stateValue, authorizationUrl: z.string().max(2048) }).strict();

function readPrivateEnrollmentFile(filename: string): unknown {
  let fd: number | undefined;
  try {
    if (!path.isAbsolute(filename) || (statSync(path.dirname(filename)).mode & 0o022)) return;
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size > 8192) return;
    const raw = readFileSync(fd, "utf8");
    if (Buffer.byteLength(raw) > 8192) return;
    return JSON.parse(raw);
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readEnrollment(filename: string) {
  const parsed = enrollment.safeParse(readPrivateEnrollmentFile(filename));
  if (!parsed.success) return;
  const issuer = URL.parse(parsed.data.issuer);
  const redirect = URL.parse(parsed.data.redirectUri);
  if (!issuer || issuer.protocol !== "https:" || issuer.origin !== parsed.data.issuer ||
      !redirect || redirect.protocol !== "https:" || redirect.pathname !== nexusEnrollmentCallbackPath ||
      redirect.username || redirect.password || redirect.search || redirect.hash) return;
  return { ...parsed.data, redirect, resource: new URL("/mcp", issuer) };
}

function stageForBrowser(filename: string | undefined, host: string | undefined) {
  if (!filename) return;
  const approved = readEnrollment(filename);
  if (!approved || host !== approved.redirect.host || !stillEnrolled(approved)) return;
  const file = path.join(path.dirname(filename), "oauth-device-access.json");
  const stage = deviceAccessStage.safeParse(readPrivateEnrollmentFile(file));
  if (!stage.success || stage.data.expiresAt <= Date.now()) return;
  return { ...stage.data, approved, marker: `${file}.used-${fingerprintValue(stage.data.key)}`,
    oauthFile: path.join(path.dirname(filename), "oauth-session.json") };
}

function stillEnrolled(approved: { sessionBinding: string; accountId: string }): boolean {
  const account = getSession()?.accountId;
  return (!account || account === "default" || account === approved.accountId) &&
    nexusEnrollmentSessionBinding() === approved.sessionBinding;
}

function deviceAccessPage(nonce: string): string {
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>授权 Mirror 访问设备</title>
<style>body{margin:0;color:#242424;background:#fff;font:16px/1.55 system-ui,sans-serif}main{max-width:34rem;margin:12vh auto;padding:0 1.5rem}h1{font-size:1.7rem}label{display:block;margin-bottom:.5rem}input,button{font:inherit;border:1px solid #b9b9b9;border-radius:.6rem;padding:.6em .8em}input{box-sizing:border-box;width:100%}button{margin-top:1rem;background:#242424;color:white}button:disabled{opacity:.6}</style>
<main><h1>授权 Mirror 访问设备</h1>
<p>在 NexusDock 的安全设置里生成一次性授权链接，只勾选允许 Mirror 读取任务的设备。将完整链接粘贴到下方。</p>
<form autocomplete="off"><label for="link">NexusDock 一次性授权链接</label>
<input id="link" type="password" required maxlength="2048" spellcheck="false">
<button type="submit">绑定设备权限</button></form>
<p id="feedback" role="status"></p></main>
<script nonce="${nonce}">
const key = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const form = document.querySelector("form");
const link = document.querySelector("#link");
const button = document.querySelector("button");
const feedback = document.querySelector("#feedback");
if (!key) { button.disabled = true; feedback.textContent = "请用新发的一次性 Mirror 链接打开此页。"; }
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  button.disabled = true;
  const authorizationUrl = link.value.trim();
  link.value = "";
  try {
    const response = await fetch(location.pathname, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, authorizationUrl }), redirect: "error",
    });
    if (!response.ok) {
      const result = await response.json();
      feedback.textContent = result.error || "授权暂未保存。";
      button.disabled = response.status !== 400;
      return;
    }
    const result = await response.json();
    feedback.textContent = result.taskSync === "pending" ? "Mirror 已收到设备授权，正在核实指定任务。可以返回项目总览。" :
      result.taskSync === "unverified" ? "NexusDock 已接受授权，Mirror 的任务同步仍待核实。" :
      "Mirror 已收到设备权限。可以返回项目总览。";
  } catch {
    feedback.textContent = "本次请求的结果未知，请在 NexusDock 中查看连接状态。";
  }
});
</script></html>`;
}

function registerDeviceAccess(app: FastifyInstance, filename: string | undefined): void {
  app.get(nexusDeviceAccessPath, (request, reply) => {
    const nonce = randomBytes(18).toString("base64");
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer")
      .header("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
    if (!stageForBrowser(filename, request.headers.host)) return reply.code(404).send("当前没有待完成的设备授权。");
    return reply.type("text/html; charset=utf-8").send(deviceAccessPage(nonce));
  });
  app.post(nexusDeviceAccessPath, { bodyLimit: 4096 }, async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    const stage = stageForBrowser(filename, request.headers.host);
    const input = deviceAccessInput.safeParse(request.body);
    if (!stage || request.headers.origin !== stage.approved.redirect.origin ||
        !input.success || !tokenMatches(input.data.key, [stage.key])) {
      return reply.code(403).send({ error: "此设备授权页面已失效。" });
    }
    const link = URL.parse(input.data.authorizationUrl);
    if (!link || link.origin !== stage.approved.issuer || link.username || link.password ||
        link.pathname !== "/authorize" || link.search || !/^#nxl_[A-Za-z0-9_-]{32,512}$/.test(link.hash)) {
      return reply.code(400).send({ error: "请粘贴由 NexusDock 生成的完整一次性授权链接。" });
    }
    try {
      writeFileSync(stage.marker, "", { mode: 0o600, flag: "wx", flush: true });
    } catch {
      return reply.code(403).send({ error: "此设备授权页面已经使用。" });
    }
    try {
      const { approved, oauthFile } = stage;
      const recordTaskGrant = prepareStagedTaskGrant(approved, oauthFile);
      const connection = await readNexusOAuthConnection(oauthFile, approved.resource, approved.accountId, approved.clientId);
      if (!stillEnrolled(approved)) throw new Error("Changed Mirror session");
      await redeemNexusDeviceAccess(connection, link.href);
      if (recordTaskGrant) {
        const recorded = stillEnrolled(approved) && recordTaskGrant();
        return reply.send({ ok: true, taskSync: recorded ? "pending" : "unverified" });
      }
      return reply.send({ ok: true });
    } catch {
      return reply.code(409).send({ error: "未确认设备权限，请在 NexusDock 中核对连接状态。" });
    }
  });
}

export function registerNexusEnrollmentCallback(app: FastifyInstance): void {
  const filename = process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE?.trim();
  registerDeviceAccess(app, filename);
  app.get(nexusEnrollmentCallbackPath, async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer")
      .header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
      .type("text/plain; charset=utf-8");
    if (!filename) return reply.code(404).send("当前没有待完成的 NexusDock 授权。");
    const pending = readEnrollment(filename);
    const response = callback.safeParse(request.query);
    if (!pending || pending.expiresAt <= Date.now() || !response.success || request.headers.host !== pending.redirect.host ||
        !tokenMatches(response.data.state, [pending.state]) || nexusEnrollmentSessionBinding() !== pending.sessionBinding) {
      return reply.code(403).send("授权链接无效或已过期。请从原来的 Mirror 实例重新开始。");
    }
    try {
      const consumed = `${filename}.used-${fingerprintValue(pending.state)}`;
      writeFileSync(consumed, "", { mode: 0o600, flag: "wx", flush: true });
      const stillCurrent = () => nexusEnrollmentSessionBinding() === pending.sessionBinding;
      await enrollNexusOAuthSession(path.join(path.dirname(filename), "oauth-session.json"), pending.resource,
        pending.accountId, pending.clientId, pending.redirect.href, response.data.code, pending.verifier, stillCurrent);
      return reply.send("Mirror 已收到 NexusDock 连接授权。工作区绑定和设备访问范围由管理员单独确认；本操作没有开始任何任务。");
    } catch {
      return reply.code(409).send("本次授权未保存，或链接已经使用。请核对 NexusDock 中的连接状态。");
    }
  });
}
