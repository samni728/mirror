import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import Fastify from "fastify";

const dir = mkdtempSync(join(tmpdir(), "mirror-nexus-enrollment-"));
process.env.MIRROR_DATA_DIR = dir;
process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE = join(dir, "oauth-request.json");
const { fingerprintValue, saveVerifiedSession } = await import("../dist/store.js");
const { nexusEnrollmentCallbackPath, nexusEnrollmentSessionBinding, registerNexusEnrollmentCallback } = await import("../dist/workbench-nexus-enrollment.js");
test.after(() => rmSync(dir, { force: true, recursive: true }));

test.describe("server / NexusDock OAuth enrollment callback", () => {
  test("reissues an expired private device page without touching the existing application grant", async () => {
    saveVerifiedSession("operator-device-renewal-session");
    const root = mkdtempSync(join(dir, "device-renewal-"));
    const requestFile = join(root, "oauth-request.json");
    const oauthFile = join(root, "oauth-session.json");
    const deviceFile = join(root, "oauth-device-access.json");
    const origin = "https://mirror.example:8802";
    const oldKey = "e".repeat(43);
    const owner = "workspace:example:owner";
    const save = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    save(requestFile, { issuer: "https://nexus.example", clientId: "mirror-fixture", state: "s".repeat(48),
      verifier: "v".repeat(48), redirectUri: origin + nexusEnrollmentCallbackPath, accountId: owner,
      sessionBinding: nexusEnrollmentSessionBinding(), expiresAt: Date.now() - 60_000 });
    save(oauthFile, { url: "https://nexus.example/mcp", accountId: owner, clientId: "mirror-fixture",
      accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: Date.now() + 3_600_000 });
    save(deviceFile, { key: oldKey, expiresAt: Date.now() - 1 });
    const applicationGrant = readFileSync(oauthFile);
    const issue = () => execFileSync(process.execPath, [
      fileURLToPath(new URL("../../../scripts/nexus-board-enroll.mjs", import.meta.url)), "--device-access",
    ], { env: { ...process.env, MIRROR_BOARD_NEXUS_ENROLLMENT_FILE: requestFile }, encoding: "utf8", stdio: "pipe" });
    const result = JSON.parse(issue());
    const url = new URL(result.deviceUrl);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, "/mirror/nexus-device-access");
    assert.notEqual(url.hash, "#" + oldKey);
    assert.ok(Date.parse(result.expiresAt) > Date.now());
    assert.deepEqual(readFileSync(oauthFile), applicationGrant);
    assert.equal(statSync(deviceFile).mode & 0o777, 0o600);
    const current = readFileSync(deviceFile);
    assert.throws(issue, (error) => error.status === 1 && /still active/.test(error.stderr));
    assert.deepEqual(readFileSync(deviceFile), current);

    const app = Fastify();
    const previous = process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE;
    process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE = requestFile;
    registerNexusEnrollmentCallback(app);
    process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE = previous;
    try {
      const send = (key) => app.inject({ method: "POST", url: url.pathname,
        headers: { host: url.host, origin }, payload: { key, authorizationUrl: "https://wrong.example/rejected" } });
      assert.equal((await send(oldKey)).statusCode, 403);
      assert.equal((await send(url.hash.slice(1))).statusCode, 400);
    } finally {
      await app.close();
    }
    save(deviceFile, { key: oldKey, expiresAt: Date.now() - 1 });
    save(deviceFile + ".used-" + fingerprintValue(oldKey), {});
    const submitted = readFileSync(deviceFile);
    assert.throws(issue, (error) => error.status === 1 && /submitted device authorization/.test(error.stderr));
    assert.deepEqual(readFileSync(deviceFile), submitted);
  });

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

  test("an accepted device grant starts the exact staged read-only task sync across a restart", async (t) => {
    const store = await import("../dist/store.js");
    const sync = await import("../dist/workbench-nexus-task-sync.js");
    const { registerBoardNexusEvidence } = await import("../dist/project-board-nexus-evidence.js");
    const { projectDailyBrief } = await import("../dist/workbench-daily-brief.js");
    const root = mkdtempSync(join(dir, "staged-task-sync-"));
    const requestFile = join(root, "oauth-request.json");
    const oauthFile = join(root, "oauth-session.json");
    const active = join(root, "task-sync.json");
    const staged = join(root, "task-sync.awaiting-device.json");
    const evidenceFile = join(root, "board-evidence.json");
    const previous = { MIRROR_BOARD_NEXUS_ENROLLMENT_FILE: process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE,
      MIRROR_BOARD_NEXUS_CONFIG_FILE: process.env.MIRROR_BOARD_NEXUS_CONFIG_FILE,
      MIRROR_BOARD_NEXUS_EVIDENCE_FILE: process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE };
    Object.assign(process.env, { MIRROR_BOARD_NEXUS_ENROLLMENT_FILE: requestFile, MIRROR_BOARD_NEXUS_CONFIG_FILE: active,
      MIRROR_BOARD_NEXUS_EVIDENCE_FILE: evidenceFile });
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const accountId = "workspace:task-proof:owner";
    const nodeId = "node_mac_fixture";
    const taskId = "tsk_1234567890abcdef";
    const clientId = "staged-read-fixture";
    const origin = "https://mirror.example:8802";
    const scopeUrl = "https://nexus.example/mcp";
    const nonce = "x".repeat(43);
    const link = "https://nexus.example/authorize#nxl_" + "l".repeat(43);
    store.saveVerifiedSession("scoped-handoff-session", accountId, "approved-device");
    const project = store.createWorkbenchProject(accountId, { name: "Staged project", folder: "", model: "auto", instructions: "", memory: "" });
    const otherProject = store.createWorkbenchProject(accountId, { name: "Other project", folder: "", model: "auto", instructions: "", memory: "" });
    const config = { url: scopeUrl, oauthSessionFile: oauthFile, accountId, targets: [{ projectId: project.id, nodeId, taskId }] };
    const write = (file, data) => writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    const oauth = { url: scopeUrl, accountId, clientId, accessToken: "staged-access", refreshToken: "staged-refresh", expiresAt: Date.now() + 3600_000 };
    write(staged, config);
    const snapshot = { id: taskId, title: "Read without dispatch", status: "active", completedSteps: 1, totalSteps: 2,
      review: "not_started", observedAt: new Date().toISOString() };
    write(evidenceFile, [
      { accountId, projectId: project.id, tasks: [{ ...snapshot, nodeId }] },
      { accountId, projectId: otherProject.id, tasks: [{ ...snapshot, nodeId: "node_other_fixture" }] },
    ]);
    write(oauthFile, oauth);
    write(requestFile, { issuer: "https://nexus.example", clientId, state: "s".repeat(48), verifier: "k".repeat(48),
      redirectUri: origin + nexusEnrollmentCallbackPath, accountId,
      sessionBinding: nexusEnrollmentSessionBinding(), expiresAt: Date.now() - 1000 });
    write(join(root, "oauth-device-access.json"), { key: nonce, expiresAt: Date.now() + 60_000 });
    const calls = [];
    let readStatus = "unavailable";
    t.mock.method(globalThis, "fetch", async (target, options) => {
      assert.equal(String(target), scopeUrl);
      assert.equal(options.headers.get("authorization"), "Bearer staged-access");
      const rpc = JSON.parse(options.body);
      if (rpc.method === "initialize") return Response.json({ jsonrpc: "2.0", id: rpc.id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      calls.push(rpc.params);
      if (rpc.params.name === "authorize_connection") {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: { ok: true } } });
      }
      if (readStatus === "unavailable") return Response.json({ jsonrpc: "2.0", id: rpc.id,
        result: { isError: true, structuredContent: { code: "TEMPORARILY_UNAVAILABLE" } } });
      if (readStatus === "denied") return Response.json({ jsonrpc: "2.0", id: rpc.id,
        result: { isError: true, structuredContent: { code: "MCP_SCOPE_DENIED" } } });
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: { action: "get", task: {
        id: taskId, status: "active", phase: "execute", title: "Read without dispatch",
        steps: [{ id: "work", status: "in_progress", phase: "execute" }], updated_at: new Date().toISOString(),
      } } } });
    });
    let stop = sync.startNexusTaskSync(() => accountId);
    const awaitCondition = async (test) => {
      for (let attempt = 0; attempt < 60; attempt++) {
        if (test()) return;
        await new Promise((ok) => setTimeout(ok, 5));
      }
      assert.fail("Expected staged read state was not recorded");
    };
    const app = Fastify();
    registerNexusEnrollmentCallback(app);
    registerBoardNexusEvidence(app, () => accountId);
    const official = async () => {
      const response = await app.inject({ url: "/api/workbench/board/official" });
      assert.equal(response.statusCode, 200);
      return response.json().tasks;
    };
    try {
      assert.deepEqual(calls, []);
      assert.equal(sync.nexusBoardAuthorization(accountId), "device_authorization_required");
      const waiting = await official();
      assert.deepEqual(waiting.filter((task) => task.connectionAuthorization).map((task) =>
        [task.projectId, task.nodeId, task.taskId, task.connectionAuthorization]), [[project.id, nodeId, taskId, "device_access"]]);
      const clock = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles",
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
      const brief = projectDailyBrief(store.getWorkbenchBoard(accountId), waiting, clock, new Date());
      assert.deepEqual(brief.attention.map(({ projectId, status, progress }) => [projectId, status, progress]),
        [[project.id, "device_access", 50]]);
      const approved = await app.inject({ method: "POST", url: "/mirror/nexus-device-access",
        headers: { host: "mirror.example:8802", origin }, payload: { key: nonce, authorizationUrl: link } });
      assert.deepEqual(approved.json(), { ok: true, taskSync: "pending" });
      assert.equal(sync.nexusBoardAuthorization(accountId), "verifying_device_access");
      assert.ok((await official()).every((task) => !task.connectionAuthorization));
      assert.deepEqual(calls, [{ name: "authorize_connection", arguments: { authorization_url: link } }]);
      stop();
      stop = sync.startNexusTaskSync(() => accountId);
      await awaitCondition(() => calls.length === 2);
      assert.ok((await official()).every((task) => !task.connectionAuthorization));
      assert.equal(sync.nexusBoardAuthorization(accountId), "verifying_device_access");
      stop();
      readStatus = "denied";
      stop = sync.startNexusTaskSync(() => accountId);
      await awaitCondition(() => sync.nexusBoardAuthorization(accountId) === "task_access_denied");
      assert.equal(calls.length, 3);
      assert.deepEqual(sync.readLiveBoardTasks(accountId, store.getWorkbenchBoard(accountId).projects), []);
      const denied = await official();
      assert.deepEqual(denied.filter((task) => task.connectionAuthorization).map((task) =>
        [task.projectId, task.nodeId, task.taskId, task.connectionAuthorization]), [[project.id, nodeId, taskId, "device_access"]]);
      assert.equal(denied.find((task) => task.projectId === project.id).available, false);
      stop();
      readStatus = "permitted";
      const foreign = sync.startNexusTaskSync(() => "workspace:different:owner");
      assert.equal(calls.length, 3);
      foreign();
      stop = sync.startNexusTaskSync(() => accountId);
      await awaitCondition(() => sync.nexusBoardAuthorization(accountId) === "ready");
      const [observed] = sync.readLiveBoardTasks(accountId, store.getWorkbenchBoard(accountId).projects);
      assert.deepEqual(calls.slice(1), Array.from({ length: 3 }, () => ({
        name: "task_manage", arguments: { action: "get", node_id: nodeId, task_id: taskId },
      })));
      assert.equal(observed.taskId, taskId);
      assert.equal(observed.available, true);
      assert.equal(observed.officialProjectVerified, false);
      assert.ok((await official()).every((task) => !task.connectionAuthorization));
      assert.deepEqual(sync.listLiveNexusTasks(accountId), []);
      write(staged, { ...config, targets: [{ ...config.targets[0], taskId: "tsk_1111111111111111" }] });
      assert.equal(sync.nexusBoardAuthorization(accountId), "device_authorization_required");
      assert.deepEqual(sync.readLiveBoardTasks(accountId, store.getWorkbenchBoard(accountId).projects), []);
    } finally {
      stop();
      await app.close();
    }
  });
});
