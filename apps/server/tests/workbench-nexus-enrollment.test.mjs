import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";

const dir = mkdtempSync(join(tmpdir(), "mirror-nexus-enrollment-"));
process.env.MIRROR_DATA_DIR = dir;
process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE = join(dir, "oauth-request.json");
const { saveVerifiedSession } = await import("../dist/store.js");
const { nexusEnrollmentCallbackPath, nexusEnrollmentSessionBinding, registerNexusEnrollmentCallback } = await import("../dist/workbench-nexus-enrollment.js");
test.after(() => rmSync(dir, { force: true, recursive: true }));

test.describe("server / NexusDock OAuth enrollment callback", () => {
  test("only exchanges the matching browser callback for the current session, once", async (t) => {
    saveVerifiedSession("synthetic-current-session");
    const state = "s".repeat(48);
    const redirectUri = "https://mirror.example:8802" + nexusEnrollmentCallbackPath;
    const input = { issuer: "https://nexus.example", clientId: "mirror-fixture", state, verifier: "v".repeat(48), redirectUri,
      accountId: "workspace:example:owner", sessionBinding: nexusEnrollmentSessionBinding(), expiresAt: Date.now() + 300_000 };
    writeFileSync(process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE, JSON.stringify(input), { mode: 0o600 });
    const fetch = t.mock.method(globalThis, "fetch", async (target, options) => {
      assert.equal(String(target), "https://nexus.example/oauth/token");
      assert.equal(options.redirect, "error");
      assert.deepEqual(Object.fromEntries(options.body), { grant_type: "authorization_code", client_id: "mirror-fixture",
        redirect_uri: redirectUri, code: "test-code", code_verifier: input.verifier, resource: "https://nexus.example/mcp" });
      return Response.json({ token_type: "Bearer", scope: "mcp", access_token: "fixture-access",
        refresh_token: "fixture-refresh", expires_in: 3600 });
    });
    const app = Fastify();
    registerNexusEnrollmentCallback(app);
    const request = (host, suppliedState) => app.inject({ url: `${nexusEnrollmentCallbackPath}?code=test-code&state=${suppliedState}`, headers: { host } });
    try {
      assert.equal((await request("wrong.example", state)).statusCode, 403);
      assert.equal((await request("mirror.example:8802", "x".repeat(48))).statusCode, 403);
      const response = await request("mirror.example:8802", state);
      assert.equal(response.statusCode, 200, response.body);
      assert.doesNotMatch(response.body, /fixture-access|fixture-refresh|test-code/);
      assert.notEqual((await request("mirror.example:8802", state)).statusCode, 200);
      assert.equal(fetch.mock.callCount(), 1);
      const session = join(dir, "oauth-session.json");
      const saved = JSON.parse(readFileSync(session, "utf8"));
      assert.equal(saved.accountId, "workspace:example:owner");
      assert.equal(saved.refreshToken, "fixture-refresh");
      assert.equal(statSync(session).mode & 0o777, 0o600);
    } finally {
      await app.close();
    }
  });
});
