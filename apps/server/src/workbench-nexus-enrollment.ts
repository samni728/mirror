import { closeSync, constants, fstatSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { tokenMatches } from "./security.js";
import { fingerprintValue, getSession } from "./store.js";
import { enrollNexusOAuthSession } from "./workbench-nexus-oauth.js";

export const nexusEnrollmentCallbackPath = "/api/workbench/nexus-oauth/callback";
const oauthValue = z.string().regex(/^[A-Za-z0-9._~-]{1,512}$/);
const stateValue = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
const enrollment = z.object({
  issuer: z.string().max(2048), redirectUri: z.string().max(2048), clientId: oauthValue,
  state: stateValue, verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  accountId: z.string().min(1).max(250).refine((value) => value !== "default"),
  sessionBinding: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int().positive(),
}).strict();
const callback = z.object({ code: oauthValue, state: stateValue }).passthrough();

export function nexusEnrollmentSessionBinding(): string | undefined {
  const session = getSession();
  if (!session) return;
  return fingerprintValue([session.deviceId, session.assetLinkGeneration ?? session.savedAt]);
}

function readEnrollment(filename: string) {
  let fd: number | undefined;
  try {
    if (!path.isAbsolute(filename) || (statSync(path.dirname(filename)).mode & 0o022)) return;
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size > 8192) return;
    const raw = readFileSync(fd, "utf8");
    if (Buffer.byteLength(raw) > 8192) return;
    const parsed = enrollment.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.expiresAt <= Date.now()) return;
    const issuer = URL.parse(parsed.data.issuer);
    const redirect = URL.parse(parsed.data.redirectUri);
    if (!issuer || issuer.protocol !== "https:" || issuer.origin !== parsed.data.issuer ||
        !redirect || redirect.protocol !== "https:" || redirect.pathname !== nexusEnrollmentCallbackPath ||
        redirect.username || redirect.password || redirect.search || redirect.hash) return;
    return { ...parsed.data, redirect, resource: new URL("/mcp", issuer) };
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function registerNexusEnrollmentCallback(app: FastifyInstance): void {
  const filename = process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE?.trim();
  app.get(nexusEnrollmentCallbackPath, async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer")
      .header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
      .type("text/plain; charset=utf-8");
    if (!filename) return reply.code(404).send("当前没有待完成的 NexusDock 授权。");
    const pending = readEnrollment(filename);
    const response = callback.safeParse(request.query);
    if (!pending || !response.success || request.headers.host !== pending.redirect.host ||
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
