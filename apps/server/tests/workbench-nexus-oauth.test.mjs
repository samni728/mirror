import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { readNexusOAuthConnection, nexusOAuthReadiness } = await import("../dist/workbench-nexus-oauth.js");
const url = new URL("https://nexus.example/mcp");
const accountId = "workspace:example:owner";
const initial = { url: url.href, accountId, clientId: "mirror-test", accessToken: "access-old",
  refreshToken: "refresh-old", expiresAt: Date.now() - 60_000 };

test.describe("server / NexusDock OAuth credential", () => {
  test("concurrent requests exchange the expired grant once and persist the rotated pair", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "mirror-nexus-oauth-"));
    t.after(() => rmSync(directory, { force: true, recursive: true }));
    const file = join(directory, "session.json");
    writeFileSync(file, JSON.stringify(initial), { mode: 0o600 });
    const requests = [];
    t.mock.method(globalThis, "fetch", async (target, options) => {
      requests.push(String(target));
      assert.equal(options.redirect, "error");
      assert.deepEqual(Object.fromEntries(options.body), { client_id: "mirror-test", grant_type: "refresh_token",
        refresh_token: "refresh-old", resource: url.href });
      return Response.json({ access_token: "access-new", refresh_token: "refresh-new", expires_in: 3600, token_type: "Bearer", scope: "mcp" });
    });
    const results = await Promise.all([readNexusOAuthConnection(file, url, accountId), readNexusOAuthConnection(file, url, accountId)]);
    assert.deepEqual(results.map(({ token }) => token), ["access-new", "access-new"]);
    assert.deepEqual(requests, ["https://nexus.example/oauth/token"]);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(stored.refreshToken, "refresh-new");
    assert.equal(stored.accessToken, "access-new");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal((await readNexusOAuthConnection(file, url, accountId)).token, "access-new");
    assert.equal(requests.length, 1);
  });

  test("an uncertain rotation cannot replay the old refresh credential and a replacement can be used", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "mirror-nexus-oauth-"));
    t.after(() => rmSync(directory, { force: true, recursive: true }));
    const file = join(directory, "session.json");
    writeFileSync(file, JSON.stringify(initial), { mode: 0o600 });
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("connection closed"); });
    await assert.rejects(readNexusOAuthConnection(file, new URL("https://other.example/mcp"), accountId));
    await assert.rejects(readNexusOAuthConnection(file, url, "other-owner"));
    assert.equal(fetch.mock.callCount(), 0);
    await assert.rejects(readNexusOAuthConnection(file, url, accountId));
    await assert.rejects(readNexusOAuthConnection(file, url, accountId));
    assert.equal(nexusOAuthReadiness(file, url, accountId), "authorization_required");
    assert.equal(fetch.mock.callCount(), 1);
    writeFileSync(file, JSON.stringify({ ...initial, refreshToken: "admin-replacement", accessToken: "new-authorized-access",
      expiresAt: Date.now() + 3_600_000 }));
    assert.equal((await readNexusOAuthConnection(file, url, accountId)).token, "new-authorized-access");
    assert.equal(nexusOAuthReadiness(file, url, accountId), "ready");
  });
});
