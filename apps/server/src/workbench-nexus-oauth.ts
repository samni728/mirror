import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { NexusConnection } from "./workbench-nexus.js";

const secret = z.string().regex(/^[A-Za-z0-9._~+/-]+={0,2}$/).max(4096);
const stateLimit = 32 * 1024;
const refreshAheadMs = 120_000;
const sessionSchema = z.object({
  url: z.string().max(2048),
  accountId: z.string().min(1).max(250),
  clientId: z.string().regex(/^[A-Za-z0-9._~-]{1,256}$/),
  accessToken: secret,
  refreshToken: secret,
  expiresAt: z.number().int().positive(),
}).strict();
const issuedTokens = z.object({
  access_token: secret, refresh_token: secret, token_type: z.string()
    .refine((type) => type.toLowerCase() === "bearer"), expires_in: z.number().int().min(60).max(86_400),
  scope: z.string().max(200).refine((scope) => scope.split(/\s+/).includes("mcp")),
});
type OAuthState = z.infer<typeof sessionSchema>;
const pending = new Map<string, Promise<NexusConnection>>();

function unauthorized(): Error {
  return new Error("NexusDock OAuth 凭据不可用，需要核对连接授权");
}

function rotationMarker(filename: string, token: string): string {
  return `${filename}.refresh-${createHash("sha256").update(token).digest("hex")}`;
}

function readSession(filename: string, url: URL, accountId: string): OAuthState {
  if (!path.isAbsolute(filename) || url.protocol !== "https:" || url.pathname !== "/mcp" ||
      url.username || url.password || url.search || url.hash || accountId === "default") {
    throw unauthorized();
  }
  let fd: number | undefined;
  try {
    if (statSync(path.dirname(filename)).mode & 0o022) throw unauthorized();
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size > stateLimit) throw unauthorized();
    const raw = readFileSync(fd, "utf8");
    if (Buffer.byteLength(raw) > stateLimit) throw unauthorized();
    const parsed = sessionSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.url !== url.href || parsed.data.accountId !== accountId) throw unauthorized();
    return parsed.data;
  } catch {
    throw unauthorized();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function readIssuedTokens(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw unauthorized();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > stateLimit) throw unauthorized();
      chunks.push(chunk.value);
    }
    const parsed = issuedTokens.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!parsed.success) throw unauthorized();
    return parsed.data;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function enrollNexusOAuthSession(
  filename: string, url: URL, accountId: string, clientId: string, redirectUri: string,
  code: string, verifier: string, stillCurrent: () => boolean,
): Promise<void> {
  try {
    if (existsSync(filename) || (statSync(path.dirname(filename)).mode & 0o022) || !stillCurrent()) throw unauthorized();
    const response = await fetch(new URL("/oauth/token", url), {
      method: "POST",
      headers: { accept: "application/json" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId,
        redirect_uri: redirectUri, code, code_verifier: verifier, resource: url.href }),
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw unauthorized();
    }
    const issued = await readIssuedTokens(response);
    if (!stillCurrent()) throw unauthorized();
    const state = sessionSchema.parse({ url: url.href, accountId, clientId, accessToken: issued.access_token,
      refreshToken: issued.refresh_token, expiresAt: Date.now() + issued.expires_in * 1_000 });
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600, flush: true });
      if (existsSync(filename)) throw unauthorized();
      // Link creates the published filename atomically and refuses to overwrite
      // a grant an operator may have installed while the user approved this one.
      linkSync(temporary, filename);
    } finally {
      rmSync(temporary, { force: true });
    }
  } catch {
    throw unauthorized();
  }
}

async function rotate(filename: string, url: URL, accountId: string, state: OAuthState): Promise<NexusConnection> {
  // If the issuer may have consumed the old refresh token, never repeat the
  // exchange. A newly authorized pair has a different marker name.
  const marker = rotationMarker(filename, state.refreshToken);
  let safeToRetry = false;
  try {
    writeFileSync(marker, "", { mode: 0o600, flag: "wx", flush: true });
  } catch {
    throw unauthorized();
  }
  try {
    const current = readSession(filename, url, accountId);
    if (current.refreshToken !== state.refreshToken || current.expiresAt > Date.now() + refreshAheadMs) {
      safeToRetry = true;
      if (current.expiresAt > Date.now() + refreshAheadMs) return { url, token: current.accessToken };
      throw unauthorized();
    }
    const response = await fetch(new URL("/oauth/token", url), {
      method: "POST",
      headers: { accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: state.clientId,
        refresh_token: state.refreshToken, resource: url.href }),
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      // NexusDock applies 429 before token processing.
      safeToRetry = response.status === 429;
      throw unauthorized();
    }
    const issued = await readIssuedTokens(response);
    const verified = readSession(filename, url, accountId);
    if (verified.clientId !== state.clientId || verified.refreshToken !== state.refreshToken) throw unauthorized();
    const next: OAuthState = { ...state, accessToken: issued.access_token, refreshToken: issued.refresh_token,
      expiresAt: Date.now() + issued.expires_in * 1_000 };
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(next) + "\n", { flag: "wx", mode: 0o600, flush: true });
      renameSync(temporary, filename);
    } finally {
      rmSync(temporary, { force: true });
    }
    safeToRetry = true;
    return { url, token: next.accessToken };
  } catch {
    throw unauthorized();
  } finally {
    if (safeToRetry) rmSync(marker, { force: true });
  }
}

export async function readNexusOAuthConnection(filename: string, url: URL, accountId: string, expectedClientId?: string): Promise<NexusConnection> {
  const state = readSession(filename, url, accountId);
  if (expectedClientId !== undefined && state.clientId !== expectedClientId) throw unauthorized();
  if (state.expiresAt > Date.now() + refreshAheadMs) return { url, token: state.accessToken };
  const key = JSON.stringify([filename, url.href, accountId]);
  let active = pending.get(key);
  if (!active) {
    active = rotate(filename, url, accountId, state).finally(() => pending.delete(key));
    pending.set(key, active);
  }
  return active;
}

export function nexusOAuthReadiness(filename: string, url: URL, accountId: string, expectedClientId?: string): "ready" | "pending" | "authorization_required" {
  try {
    const state = readSession(filename, url, accountId);
    if (expectedClientId !== undefined && state.clientId !== expectedClientId) return "authorization_required";
    if (existsSync(rotationMarker(filename, state.refreshToken))) {
      return pending.has(JSON.stringify([filename, url.href, accountId])) ? "pending" : "authorization_required";
    }
    return state.expiresAt > Date.now() ? "ready" : "pending";
  } catch {
    return "authorization_required";
  }
}
