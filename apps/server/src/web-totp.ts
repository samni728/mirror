import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import QRCode from "qrcode";
import { z } from "zod";
import { isLoopbackHostname, tokenMatches } from "./security.js";
import { readWebTotp, saveWebTotp, webTotpEnrolled } from "./store.js";
import { securityPage } from "./web-totp-page.js";

export const securityPath = "/mirror/security";
export const securityApi = "/api/mirror/security";
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const validKey = /^[A-Za-z0-9_-]{43}$/;
const codeBody = z.object({ code: z.string().regex(/^\d{6}$/) }).strict();
const setupBody = z.object({ key: z.string().max(128) }).strict();
const setupTtl = 10 * 60_000;
const sessionTtl = 12 * 60 * 60_000;
const failureTtl = 5 * 60_000;
const maxFailures = 8;

function randomKey(): string {
  return randomBytes(32).toString("base64url");
}

function base32(bytes: Buffer): string {
  let result = "", value = 0, bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += alphabet[(value >>> bits) & 31];
    }
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}

export function webTotpKeyUri(origin: URL, secret: string): string {
  const hostname = origin.hostname.replaceAll(":", "-");
  const account = origin.port ? `${hostname} ${origin.port}` : hostname;
  const params = new URLSearchParams({ secret, issuer: "Mirror" });
  return `otpauth://totp/Mirror:${encodeURIComponent(account)}?${params}`;
}

function totpCounter(seed: Buffer, code: string, lastCounter: number): number | undefined {
  const now = Math.floor(Date.now() / 30_000);
  for (const counter of [now, now - 1, now + 1]) {
    if (counter <= lastCounter || counter < 0) continue;
    const movingFactor = Buffer.alloc(8);
    movingFactor.writeBigUInt64BE(BigInt(counter));
    const digest = createHmac("sha1", seed).update(movingFactor).digest();
    const offset = digest[digest.length - 1]! & 15;
    const expected = String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
    if (tokenMatches(code, [expected])) return counter;
  }
}

function loadSetupKey(): string | undefined {
  const filename = process.env.MIRROR_WEB_TOTP_SETUP_FILE?.trim();
  if (!filename || !path.isAbsolute(filename)) return;
  let fd: number | undefined;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size > 64) return;
    const buffer = Buffer.alloc(65);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const key = buffer.subarray(0, length).toString().trim();
    if (length <= 64 && validKey.test(key)) return key;
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readCookie(header: string | undefined, name: string): string {
  const cookie = header?.split(";").map((entry) => entry.trim()).find((entry) => entry.startsWith(name + "="));
  const value = cookie?.slice(name.length + 1) ?? "";
  return validKey.test(value) ? value : "";
}

function nextPath(value: string | null, origin: URL): string {
  if (!value || !value.startsWith("/") || /[\\\u0000-\u001f\u007f]/.test(value)) return "/";
  const url = URL.parse(value, origin.origin);
  if (!url || url.origin !== origin.origin || url.pathname.startsWith("//") ||
      url.pathname === securityPath || url.pathname.startsWith(securityApi)) return "/";
  return url.pathname + url.search + url.hash;
}

export function createWebTotp() {
  const configured = process.env.MIRROR_WEB_TOTP_ORIGIN?.trim();
  if (!configured) {
    if (webTotpEnrolled()) throw new Error("MIRROR_WEB_TOTP_ORIGIN is required for the existing browser authenticator");
    return;
  }
  const parsedOrigin = URL.parse(configured);
  if (!parsedOrigin || parsedOrigin.origin !== configured ||
      (parsedOrigin.protocol !== "https:" && !(parsedOrigin.protocol === "http:" && isLoopbackHostname(parsedOrigin.hostname)))) {
    throw new Error("MIRROR_WEB_TOTP_ORIGIN must be the HTTPS browser origin or a loopback development origin");
  }
  const origin = parsedOrigin;
  if (!webTotpEnrolled() && !loadSetupKey()) {
    throw new Error("First browser authenticator enrollment requires a private MIRROR_WEB_TOTP_SETUP_FILE");
  }
  const secure = origin.protocol === "https:";
  const sessionCookie = secure ? "__Host-mirror-web" : "mirror-web";
  const setupCookie = sessionCookie + "-setup";
  const browserSessions = new Map<string, number>();
  const setups = new Map<string, { seed: Buffer; expiresAt: number }>();
  let failures = 0, retryAfter = 0;

  function cookie(name: string, key: string, maxAge?: number): string {
    return `${name}=${key}; Path=/;${secure ? " Secure;" : ""} HttpOnly; SameSite=Strict${maxAge === undefined ? "" : `; Max-Age=${maxAge}`}`;
  }

  function authorized(header?: string): boolean {
    const id = readCookie(header, sessionCookie);
    const expiry = browserSessions.get(id);
    if (expiry === undefined) return false;
    if (expiry > Date.now()) return true;
    browserSessions.delete(id);
    return false;
  }

  function openSession(req: FastifyRequest, reply: FastifyReply): void {
    const now = Date.now();
    for (const [id, expiresAt] of browserSessions) if (expiresAt <= now) browserSessions.delete(id);
    browserSessions.delete(readCookie(req.headers.cookie, sessionCookie));
    const id = randomKey();
    browserSessions.set(id, now + sessionTtl);
    reply.header("Set-Cookie", cookie(sessionCookie, id));
  }

  function trustedRequest(req: FastifyRequest): boolean {
    return req.headers.host === origin.host && req.protocol + ":" === origin.protocol;
  }

  function sameOrigin(header?: string): boolean {
    return header === origin.origin;
  }

  function rateLimited(reply: FastifyReply): boolean {
    const now = Date.now();
    if (now >= retryAfter) failures = 0;
    if (failures < maxFailures) return false;
    reply.header("Retry-After", Math.ceil((retryAfter - now) / 1000))
      .code(429).send({ error: "尝试次数过多，请稍后再试。" });
    return true;
  }

  function rejectCode(reply: FastifyReply, message: string) {
    if (!failures) retryAfter = Date.now() + failureTtl;
    failures++;
    return reply.code(401).send({ error: message });
  }

  function register(app: FastifyInstance): void {
    app.get(securityPath, (req, reply) => {
      const state = !webTotpEnrolled() ? "setup" : authorized(req.headers.cookie) ? "settings" : "login";
      const next = nextPath(new URL(req.url, origin).searchParams.get("next"), origin);
      return sendSecurityPage(reply, state, next);
    });

    function post(action: string, handler: (req: FastifyRequest, reply: FastifyReply) => unknown) {
      app.post(`${securityApi}/${action}`, { bodyLimit: 2048 }, (req, reply) => {
        reply.header("Cache-Control", "no-store");
        if (!sameOrigin(req.headers.origin)) return reply.code(403).send({ error: "请从当前 Mirror 页面操作。" });
        if (action !== "logout" && rateLimited(reply)) return;
        return handler(req, reply);
      });
    }

    post("setup", async (req, reply) => {
      if (webTotpEnrolled()) return reply.code(409).send({ error: "动态码已经绑定。" });
      const parsed = setupBody.safeParse(req.body);
      const key = loadSetupKey();
      if (!parsed.success || !key || !tokenMatches(parsed.data.key, [key])) {
        return rejectCode(reply, "一次性设置密钥无效。");
      }
      const seed = randomBytes(20);
      const secret = base32(seed);
      const qr = await QRCode.toDataURL(webTotpKeyUri(origin, secret), { width: 240 });
      if (webTotpEnrolled()) return reply.code(409).send({ error: "动态码已经绑定。" });
      const now = Date.now();
      for (const [id, setup] of setups) if (setup.expiresAt <= now) setups.delete(id);
      setups.delete(readCookie(req.headers.cookie, setupCookie));
      const id = randomKey();
      setups.set(id, { seed, expiresAt: now + setupTtl });
      reply.header("Set-Cookie", cookie(setupCookie, id, setupTtl / 1000));
      return { qr, secret };
    });

    post("confirm", (req, reply) => {
      if (webTotpEnrolled()) return reply.code(409).send({ error: "动态码已经绑定。" });
      const setup = setups.get(readCookie(req.headers.cookie, setupCookie));
      if (!setup || setup.expiresAt <= Date.now()) return reply.code(401).send({ error: "绑定步骤已过期，请重新开始。" });
      const parsed = codeBody.safeParse(req.body);
      const counter = parsed.success ? totpCounter(setup.seed, parsed.data.code, -1) : undefined;
      if (counter === undefined) return rejectCode(reply, "请核对动态码并重试。");
      if (!saveWebTotp(setup.seed.toString("base64url"), counter)) {
        return reply.code(409).send({ error: "动态码已经绑定。" });
      }
      setups.clear();
      failures = 0;
      openSession(req, reply);
      reply.header("Set-Cookie", cookie(setupCookie, "", 0));
      return { ok: true };
    });

    post("login", (req, reply) => {
      const record = readWebTotp();
      if (!record) return reply.code(409).send({ error: "请先绑定动态码。" });
      const parsed = codeBody.safeParse(req.body);
      const counter = parsed.success ? totpCounter(Buffer.from(record.seed, "base64url"), parsed.data.code, record.lastCounter) : undefined;
      if (counter === undefined || !saveWebTotp(record.seed, counter, record.revision)) {
        return rejectCode(reply, "动态码无效或已使用，请等下一组动态码。");
      }
      failures = 0;
      openSession(req, reply);
      return { ok: true };
    });

    post("logout", (req, reply) => {
      browserSessions.delete(readCookie(req.headers.cookie, sessionCookie));
      return reply.header("Set-Cookie", cookie(sessionCookie, "", 0)).code(204).send();
    });
  }

  return { authorized, trustedRequest, sameOrigin, register, origin: origin.origin };
}

export function sendSecurityPage(reply: FastifyReply, state: Parameters<typeof securityPage>[0], next = "/") {
  const nonce = randomBytes(18).toString("base64");
  return reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer")
    .header("Content-Security-Policy", `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`)
    .type("text/html; charset=utf-8").send(securityPage(state, next, nonce));
}
