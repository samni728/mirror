import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const data = mkdtempSync(path.join(tmpdir(), "mirror-web-totp-"));
const origin = "https://mirror.example:8802";
const setupKey = "x".repeat(43);
const apiKey = "explicit-fixture-api-key";
const setupFile = path.join(data, "setup-key");
writeFileSync(setupFile, setupKey + "\n", { mode: 0o600 });
Object.assign(process.env, {
  MIRROR_DATA_DIR: data, MIRROR_WEB_TOTP_ORIGIN: origin, MIRROR_WEB_TOTP_SETUP_FILE: setupFile,
  MIRROR_ALLOWED_HOSTS: "mirror.example", MIRROR_TRUST_PROXY: "127.0.0.1", MIRROR_API_KEY: apiKey, MIRROR_WORKBENCH_ONLY: "1",
});
const { buildApp } = await import("../dist/index.js");
const { controlCookie } = await import("../dist/security.js");
const { webTotpKeyUri } = await import("../dist/web-totp.js");
const requestHeaders = { host: "mirror.example:8802", "x-forwarded-proto": "https" };

function codeAt(secret, milliseconds) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret].map((char) => alphabet.indexOf(char).toString(2).padStart(5, "0")).join("");
  const binary = Buffer.from((bits.match(/.{8}/g) ?? []).map((bits) => Number.parseInt(bits, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(milliseconds / 30_000)));
  const digest = createHmac("sha1", binary).update(counter).digest();
  const offset = digest.at(-1) & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

function responseCookie(response, name) {
  return [response.headers["set-cookie"]].flat().find((value) => value?.startsWith(name + "="))?.split(";")[0];
}

test.describe("server / Mirror web authenticator", () => {
  test("uses a Google Authenticator label with exactly one issuer separator", () => {
    const uri = new URL(webTotpKeyUri(new URL(origin), "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"));
    assert.equal(uri.protocol, "otpauth:");
    assert.equal(uri.hostname, "totp");
    assert.equal(decodeURIComponent(uri.pathname), "/Mirror:mirror.example 8802");
    assert.equal(uri.searchParams.get("issuer"), "Mirror");
    assert.equal(uri.searchParams.get("secret"), "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567");
  });

  test("protects browser requests and the one-time QR enrollment while preserving API-key access", async (t) => {
    const now = 1_800_000_010_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    let app = await buildApp();
    const get = (url, headers = {}) => app.inject({ url, headers: { ...requestHeaders, ...headers } });
    const post = (action, payload, headers = {}) => app.inject({ url: "/api/mirror/security/" + action,
      method: "POST", payload, headers: { ...requestHeaders, origin, ...headers } });
    try {
      const page = await get("/?view=chat", { accept: "text/html" });
      assert.equal(page.statusCode, 303);
      assert.equal(page.headers.location, "/mirror/security?next=%2F%3Fview%3Dchat");
      assert.equal(page.headers["set-cookie"], undefined);
      assert.equal((await get("/api/workbench/board", { cookie: controlCookie().split(";")[0] })).statusCode, 401);
      assert.equal((await get("/backend-api/conversation/example")).statusCode, 401);
      assert.equal((await get("/api/workbench/board", { authorization: "Bearer " + apiKey })).statusCode, 200);
      assert.equal((await get("/v1/capabilities", { origin: "https://other.example", authorization: "Bearer " + apiKey })).statusCode, 200);
      assert.equal((await get("/v1/capabilities", { origin: "https://other.example" })).statusCode, 401);
      assert.equal((await get("/api/health")).statusCode, 200);
      const security = await get("/mirror/security");
      assert.equal(security.statusCode, 200);
      assert.match(security.body, /绑定 Google Authenticator/);
      assert.equal(security.headers["cache-control"], "no-store");
      assert.doesNotMatch(security.body, /otpauth:\/\//);
      assert.equal((await post("setup", { key: apiKey })).statusCode, 401);
      assert.equal((await post("setup", { key: setupKey }, { origin: "https://another.example" })).statusCode, 403);

      const setup = await post("setup", { key: setupKey });
      assert.equal(setup.statusCode, 200);
      assert.match(setup.json().qr, /^data:image\/png;base64,/);
      assert.match(setup.json().secret, /^[A-Z2-7]{32}$/);
      const stage = responseCookie(setup, "__Host-mirror-web-setup");
      assert.ok(stage);
      assert.match(String(setup.headers["set-cookie"]), /Secure; HttpOnly; SameSite=Strict/);
      const code = codeAt(setup.json().secret, now);
      assert.equal((await post("confirm", { code })).statusCode, 401);
      const confirmed = await post("confirm", { code }, { cookie: stage });
      assert.equal(confirmed.statusCode, 200);
      const session = responseCookie(confirmed, "__Host-mirror-web");
      assert.ok(session);
      assert.equal((await get("/api/workbench/board", { cookie: session })).statusCode, 200);
      assert.equal((await get("/api/workbench/board", { cookie: session, "x-forwarded-proto": "http" })).statusCode, 403);
      assert.match((await get("/mirror/security", { cookie: session })).body, /动态码已启用/);
      assert.equal((await post("setup", { key: setupKey })).statusCode, 409);
      assert.equal((await post("confirm", { code }, { cookie: stage })).statusCode, 409);
      assert.equal((await post("login", { code })).statusCode, 401);

      const db = new DatabaseSync(path.join(data, "mirror.db"), { readOnly: true });
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key='web_totp'").get();
        assert.match(row.value, /^v1\./);
        assert.ok(!row.value.includes(setup.json().secret));
      } finally { db.close(); }
      assert.equal((await post("logout", {}, { cookie: session })).statusCode, 204);
      assert.equal((await get("/api/workbench/board", { cookie: session })).statusCode, 401);
      await app.close();
      app = await buildApp();
      assert.equal((await post("login", { code })).statusCode, 401);
      const later = now + 30_000;
      t.mock.timers.setTime(later);
      const next = await post("login", { code: codeAt(setup.json().secret, later) });
      assert.equal(next.statusCode, 200);
      const nextSession = responseCookie(next, "__Host-mirror-web");
      assert.ok(nextSession);
      assert.equal((await get("/api/workbench/board", { authorization: "Bearer " + apiKey })).statusCode, 200);
      const expired = later + 12 * 3600_000;
      t.mock.timers.setTime(expired);
      assert.equal((await get("/api/workbench/board", { cookie: nextSession })).statusCode, 401);
      const valid = new Set([-30_000, 0, 30_000].map((offset) => codeAt(setup.json().secret, expired + offset)));
      const wrong = ["000000", "000001", "000002", "000003"].find((candidate) => !valid.has(candidate));
      const attempts = await Promise.all(Array.from({ length: 9 }, () => post("login", { code: wrong })));
      assert.equal(attempts.filter(({ statusCode }) => statusCode === 429).length > 0, true);
    } finally {
      await app.close();
      rmSync(data, { recursive: true, force: true });
    }
  });
});
