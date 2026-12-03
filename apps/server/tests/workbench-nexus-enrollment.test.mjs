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

  test("exchanges a device link only from the staged browser and the originally enrolled workspace", async (t) => {
    const { fingerprintValue } = await import("../dist/store.js");
    saveVerifiedSession("independent-device-test-session");
    const state = "b".repeat(48);
    const nonce = "k".repeat(43);
    const deviceDir = mkdtempSync(join(dir, "device-"));
    const stage = join(deviceDir, "oauth-request.json");
    const tokenFile = join(deviceDir, "oauth-session.json");
    const origin = "https://mirror.example:8802";
    const accountId = "workspace:example:owner";
    const priorStage = process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE;
    process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE = stage;
    t.after(() => { process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE = priorStage; });
    writeFileSync(stage, JSON.stringify({ issuer: "https://nexus.example", clientId: "mirror-fixture",
      state, verifier: "v".repeat(48), redirectUri: origin + nexusEnrollmentCallbackPath,
      accountId, sessionBinding: nexusEnrollmentSessionBinding(), expiresAt: Date.now() - 1 }), { mode: 0o600 });
    writeFileSync(stage + ".used-" + fingerprintValue(state), "", { mode: 0o600 });
    const nonceFile = join(deviceDir, "oauth-device-access.json");
    writeFileSync(nonceFile, JSON.stringify({ key: nonce, expiresAt: Date.now() + 60_000 }), { mode: 0o600 });
    writeFileSync(tokenFile, JSON.stringify({ url: "https://nexus.example/mcp", accountId,
      clientId: "mirror-fixture", accessToken: "fixture-access", refreshToken: "fixture-refresh",
      expiresAt: Date.now() + 3600_000 }), { mode: 0o600 });

    const scopedLink = "https://nexus.example/authorize#nxl_" + "c".repeat(43);
    const actions = [];
    t.mock.method(globalThis, "fetch", async (target, options) => {
      assert.equal(String(target), "https://nexus.example/mcp");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.get("authorization"), "Bearer fixture-access");
      const payload = JSON.parse(options.body);
      actions.push(payload.method);
      if (payload.method === "initialize") return Response.json({ jsonrpc: "2.0", id: payload.id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } });
      if (payload.method === "notifications/initialized") return new Response(null, { status: 202 });
      assert.deepEqual(payload.params, { name: "authorize_connection", arguments: { authorization_url: scopedLink } });
      return Response.json({ jsonrpc: "2.0", id: payload.id,
        result: { structuredContent: { ok: true, connection: { scoped: true } } } });
    });
    const app = Fastify();
    registerNexusEnrollmentCallback(app);
    const pathname = "/mirror/nexus-device-access";
    const sameOrigin = { host: "mirror.example:8802", origin };
    const send = (payload, headers = sameOrigin) => app.inject({
      method: "POST", url: pathname, headers, payload,
    });
    try {
      const page = await app.inject({ url: pathname, headers: { host: "mirror.example:8802" } });
      assert.equal(page.statusCode, 200);
      assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
      assert.doesNotMatch(page.body, /fixture-access|fixture-refresh/);
      assert.equal((await send({ key: nonce, authorizationUrl: scopedLink }, { ...sameOrigin, origin: "https://wrong.example" })).statusCode, 403);
      assert.equal((await send({ key: "x".repeat(43), authorizationUrl: scopedLink })).statusCode, 403);
      assert.equal((await send({ key: nonce, authorizationUrl: "https://wrong.example/authorize#nxl_" + "c".repeat(43) })).statusCode, 400);
      assert.deepEqual(actions, []);
      const result = await send({ key: nonce, authorizationUrl: scopedLink });
      assert.equal(result.statusCode, 200, result.body);
      assert.deepEqual(result.json(), { ok: true });
      assert.doesNotMatch(result.body, /fixture-access|fixture-refresh|nexus\.example/);
      assert.equal((await send({ key: nonce, authorizationUrl: scopedLink })).statusCode, 403);
      assert.deepEqual(actions, ["initialize", "notifications/initialized", "tools/call"]);
    } finally {
      await app.close();
    }
  });

  test("binds proven legacy history to the approved workspace and retains all local identities", async () => {
    const store = await import("../dist/store.js");
    saveVerifiedSession("legacy-8802-session", undefined, "original-device");
    store.updateMintedToken("cached-access", Date.now() + 3600_000, null);
    const before = store.getSession();
    const binding = nexusEnrollmentSessionBinding();
    const owner = { ownerId: "user-mirror-owner", workspaceId: "07aff353-8025-4fa5-a1af-c02346b97931" };
    const accountId = `workspace:${owner.workspaceId}:${owner.ownerId}`;
    const upstreamProjectId = "g-p-11111111111111111111111111111111";
    const project = store.createWorkbenchProject("default", {
      name: "Task", model: "auto", folder: "", instructions: "", memory: "", upstreamProjectId,
    });
    const thread = store.createWorkbenchThread("default", project.id, "Established shared Thread");
    const localId = store.getWorkbenchThread("default", thread.id).conversationId;
    const upstreamId = "d29d3a5a-cf92-424d-bed6-31e77cc8a113";
    store.updateConversation({ ...store.getConversation(localId), conversationId: upstreamId, gizmoId: upstreamProjectId });
    store.setWorkbenchVerifiedProject(localId, upstreamProjectId);
    store.saveOpenAiTranscript(localId, "default", "established-transcript");
    store.addMessage({
      conversationId: localId, upstreamNodeId: "saved-task-message", role: "user",
      content: "Saved task instructions", status: "completed", events: [],
    });

    assert.throws(() => store.bindVerifiedLegacyWorkspace(owner, binding, []), /legacy conversation/);
    assert.deepEqual(store.getSession(), before);
    assert.equal(store.findVerifiedWorkbenchThread("default", upstreamProjectId, upstreamId), localId);
    assert.throws(() => store.bindVerifiedLegacyWorkspace(owner, "other-session", [upstreamId]), /session changed/i);

    assert.equal(store.bindVerifiedLegacyWorkspace(owner, binding, [upstreamId]), accountId);
    assert.deepEqual(store.getSession(), { ...before, accountId, workspaceOwner: owner });
    assert.equal(nexusEnrollmentSessionBinding(), binding);
    assert.equal(store.getWorkbenchBoard(accountId).projects.find((item) => item.id === project.id).threads[0].id, thread.id);
    assert.equal(store.findVerifiedWorkbenchThread(accountId, upstreamProjectId, upstreamId), localId);
    assert.equal(store.findConversationByTranscript(accountId, "established-transcript").id, localId);
    assert.equal(store.findConversationByTranscript("default", "established-transcript"), null);
    assert.deepEqual(store.listMessages(localId).map(({ content }) => content), ["Saved task instructions"]);
    assert.equal(store.bindVerifiedLegacyWorkspace(owner, binding, [upstreamId]), accountId);
  });
});
