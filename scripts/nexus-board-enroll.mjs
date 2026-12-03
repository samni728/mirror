import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, linkSync, lstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

function trustedOrigin(value) {
  const url = URL.parse(value ?? "");
  if (!url || url.protocol !== "https:" || url.origin !== value) throw new Error("Use an exact HTTPS origin");
  return url;
}

async function request(target, options = {}) {
  const response = await fetch(target, { ...options, redirect: "error", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`NexusDock returned HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > 32_768) throw new Error("Unexpected NexusDock response");
  return JSON.parse(text);
}

async function prepare() {
  const issuer = trustedOrigin(process.argv[2]);
  const mirror = trustedOrigin(process.argv[3]);
  const pendingFile = process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE;
  const dataDir = process.env.MIRROR_DATA_DIR;
  if (!pendingFile || !dataDir || !path.isAbsolute(pendingFile) || !path.isAbsolute(dataDir) ||
      (statSync(path.dirname(pendingFile)).mode & 0o022) || existsSync(pendingFile) ||
      existsSync(path.join(path.dirname(pendingFile), "oauth-session.json"))) {
    throw new Error("An existing enrollment or OAuth file must be reviewed before starting");
  }
  const [{ verifyRequiredEgress }, { getSession }, { nexusEnrollmentCallbackPath, nexusEnrollmentSessionBinding },
    { ChatGptBackendClient }] = await Promise.all([
    import("../apps/server/dist/egress.js"),
    import("../apps/server/dist/store.js"),
    import("../apps/server/dist/workbench-nexus-enrollment.js"),
    import("../packages/protocol/dist/index.js"),
  ]);
  const sessionBinding = nexusEnrollmentSessionBinding();
  if (!sessionBinding) throw new Error("Mirror has no active ChatGPT session");
  const session = getSession();
  if (!session?.cachedAccessToken || !session.cachedAccessTokenExpiresAt ||
      session.cachedAccessTokenExpiresAt - Date.now() < 60_000) throw new Error("The current Mirror access session needs refreshing");
  await verifyRequiredEgress();
  const client = new ChatGptBackendClient({ accessToken: session.cachedAccessToken,
    sessionToken: session.sessionToken, deviceId: session.deviceId });
  await client.fetchMe(AbortSignal.timeout(20_000));
  if (sessionBinding !== nexusEnrollmentSessionBinding()) throw new Error("The Mirror session changed during verification");
  const owner = client.authenticatedWorkspaceOwner;
  const current = getSession()?.accountId;
  const scopedOwner = owner ? `workspace:${owner.workspaceId}:${owner.ownerId}` : undefined;
  const verified = current && current !== "default" ? current : client.accountId ?? scopedOwner;
  if (!verified || verified === "default" || (verified !== client.accountId && verified !== scopedOwner)) {
    throw new Error("Could not verify the active ChatGPT workspace owner");
  }

  const resource = new URL("/mcp", issuer).href;
  const metadata = await request(new URL("/.well-known/oauth-protected-resource/mcp", issuer));
  if (metadata.resource !== resource || !metadata.authorization_servers?.includes(issuer.origin)) {
    throw new Error("The NexusDock issuer does not describe this MCP resource");
  }
  const redirectUri = new URL(nexusEnrollmentCallbackPath, mirror).href;
  const registration = await request(new URL("/register", issuer), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Mirror 8802 · 项目任务", redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: "mcp" }),
  });
  const clientId = registration.client_id;
  if (typeof clientId !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/.test(clientId) ||
      registration.token_endpoint_auth_method !== "none" || !registration.redirect_uris?.includes(redirectUri)) {
    throw new Error("NexusDock returned invalid client metadata");
  }
  if (sessionBinding !== nexusEnrollmentSessionBinding()) throw new Error("The Mirror session changed during enrollment");
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const expiresAt = Date.now() + 30 * 60_000;
  writeFileSync(pendingFile, JSON.stringify({ issuer: issuer.origin, redirectUri, clientId, accountId: verified, sessionBinding,
    state, verifier, expiresAt }) + "\n", { flag: "wx", mode: 0o600, flush: true });
  const authorize = new URL("/oauth/authorize", issuer);
  authorize.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    resource, scope: "mcp", state, code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256" }).toString();
  console.log(JSON.stringify({ authorizeUrl: authorize.href, expiresAt: new Date(expiresAt).toISOString(),
    workspaceAlreadyBound: current === verified }));
}

async function readApprovedInstance() {
  const enrollmentFile = process.env.MIRROR_BOARD_NEXUS_ENROLLMENT_FILE;
  if (!enrollmentFile || !process.env.MIRROR_DATA_DIR || !path.isAbsolute(enrollmentFile) ||
      !path.isAbsolute(process.env.MIRROR_DATA_DIR) || (statSync(path.dirname(enrollmentFile)).mode & 0o022)) {
    throw new Error("Use the private enrollment files of the active Mirror instance");
  }
  const stat = lstatSync(enrollmentFile);
  if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size > 8192) {
    throw new Error("Use the private enrollment files of the active Mirror instance");
  }
  const original = JSON.parse(readFileSync(enrollmentFile, "utf8"));
  const [{ nexusEnrollmentSessionBinding, nexusEnrollmentCallbackPath, nexusDeviceAccessPath }, { nexusOAuthReadiness }] = await Promise.all([
    import("../apps/server/dist/workbench-nexus-enrollment.js"),
    import("../apps/server/dist/workbench-nexus-oauth.js"),
  ]);
  const mirror = trustedOrigin(new URL(original.redirectUri).origin);
  const issuer = trustedOrigin(original.issuer);
  const directory = path.dirname(enrollmentFile);
  if (new URL(nexusEnrollmentCallbackPath, mirror).href !== original.redirectUri ||
      nexusEnrollmentSessionBinding() !== original.sessionBinding ||
      nexusOAuthReadiness(path.join(directory, "oauth-session.json"), new URL("/mcp", issuer), original.accountId, original.clientId) === "authorization_required") {
    throw new Error("Complete application authorization for the current Mirror session first");
  }
  return { directory, mirror, original, nexusDeviceAccessPath, nexusEnrollmentSessionBinding };
}

async function prepareDeviceAccess() {
  const { directory, mirror, original, nexusDeviceAccessPath, nexusEnrollmentSessionBinding } = await readApprovedInstance();
  const { fingerprintValue } = await import("../apps/server/dist/store.js");
  const filename = path.join(directory, "oauth-device-access.json");
  const lock = filename + ".issuing";
  const descriptor = openSync(lock, "wx", 0o600);
  const temporary = filename + "." + randomBytes(12).toString("hex") + ".tmp";
  try {
    const existing = lstatSync(filename, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile() || (existing.mode & 0o7777) !== 0o600 || existing.size > 8192) {
        throw new Error("Review the existing device access page before reissuing");
      }
      const previous = JSON.parse(readFileSync(filename, "utf8"));
      if (typeof previous?.key !== "string" || !/^[A-Za-z0-9_-]{43,128}$/.test(previous.key) ||
          !Number.isSafeInteger(previous.expiresAt) || previous.expiresAt <= 0) {
        throw new Error("Review the existing device access page before reissuing");
      }
      if (existsSync(filename + ".used-" + fingerprintValue(previous.key))) {
        throw new Error("Review the submitted device authorization before reissuing");
      }
      if (previous.expiresAt > Date.now()) throw new Error("The current device access page is still active");
    }
    if (nexusEnrollmentSessionBinding() !== original.sessionBinding) {
      throw new Error("The Mirror session changed during enrollment");
    }
    const key = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + 30 * 60_000;
    writeFileSync(temporary, JSON.stringify({ key, expiresAt }) + "\n", { flag: "wx", mode: 0o600, flush: true });
    if (existing) renameSync(temporary, filename);
    else linkSync(temporary, filename);
    const deviceUrl = new URL(nexusDeviceAccessPath, mirror);
    deviceUrl.hash = key;
    console.log(JSON.stringify({ deviceUrl: deviceUrl.href, expiresAt: new Date(expiresAt).toISOString() }));
  } finally {
    closeSync(descriptor);
    rmSync(temporary, { force: true });
    rmSync(lock, { force: true });
  }
}

async function bindExistingWorkspace() {
  if (process.argv[3] !== "--offline") throw new Error("Bind the workspace in an offline Mirror data directory");
  const { original } = await readApprovedInstance();
  const [{ verifyRequiredEgress }, store, { ChatGptBackendClient }, { assertProjectMembership, requireNativeProject }] =
    await Promise.all([
      import("../apps/server/dist/egress.js"),
      import("../apps/server/dist/store.js"),
      import("../packages/protocol/dist/index.js"),
      import("../apps/server/dist/workbench-project.js"),
    ]);
  const session = store.getSession();
  if (!session?.cachedAccessToken || !session.cachedAccessTokenExpiresAt || session.cachedAccessTokenExpiresAt - Date.now() < 60_000) {
    throw new Error("The current Mirror access session needs refreshing");
  }
  await verifyRequiredEgress();
  const backend = new ChatGptBackendClient({ accessToken: session.cachedAccessToken, sessionToken: session.sessionToken,
    deviceId: session.deviceId });
  const signal = () => AbortSignal.timeout(20_000);
  await backend.fetchMe(signal());
  const owner = backend.authenticatedWorkspaceOwner;
  if (!owner || original.accountId !== `workspace:${owner.workspaceId}:${owner.ownerId}` ||
      !backend.confirmAccountOwner(owner.ownerId, owner.workspaceId)) {
    throw new Error("Could not verify the approved ChatGPT workspace owner");
  }
  const existing = store.listConversations("default");
  const remaining = new Set(existing.map(({ conversationId }) => conversationId));
  if (remaining.has(null)) throw new Error("Verify every legacy conversation before attaching this workspace");
  const verified = new Set();
  const confirm = (id) => { remaining.delete(id); verified.add(id); };
  const projects = store.getWorkbenchBoard("default").projects;
  for (const project of projects) {
    const projectId = project.upstreamProjectId;
    if (!projectId) continue;
    await requireNativeProject(backend, projectId, project.requireProjectOnlyMemory, signal());
    for (const { upstreamConversationId } of project.threads) {
      if (!upstreamConversationId) continue;
      assertProjectMembership(await backend.fetchConversation(upstreamConversationId, signal()), projectId, upstreamConversationId);
      confirm(upstreamConversationId);
    }
  }
  for (const archived of [false, true]) {
    let offset = 0;
    while (remaining.size) {
      const page = await backend.fetchConversations({ offset, limit: 100, archived }, signal());
      if (page.items.length === 0) break;
      for (const { id } of page.items) if (remaining.has(id)) confirm(id);
      offset += page.items.length;
      if (offset >= page.total) break;
    }
  }
  for (const id of remaining) {
    try {
      const snapshot = await backend.fetchConversation(id, signal());
      if ((snapshot.id === id || snapshot.conversation_id === id) && snapshot.mapping) confirm(id);
    } catch {
      throw new Error("Verify every legacy conversation before attaching this workspace");
    }
  }
  const account = store.bindVerifiedLegacyWorkspace(owner, original.sessionBinding, verified);
  if (account !== original.accountId) throw new Error("Could not verify the approved ChatGPT workspace owner");
  console.log(JSON.stringify({ workspaceBound: true, verifiedLegacyConversations: existing.length, legacyProjects: projects.length }));
}

const action = process.argv[2] === "--device-access" ? prepareDeviceAccess :
  process.argv[2] === "--bind-workspace" ? bindExistingWorkspace : prepare;
action().catch((failure) => {
  const detail = failure instanceof Error && /^(Use an exact HTTPS origin|Use the private enrollment files|Complete application authorization|An existing enrollment|Mirror has no active|The current Mirror access session|The Mirror session changed|The current device access page|Review the (existing device access page|submitted device authorization)|Could not verify|The NexusDock issuer|NexusDock returned|Bind the workspace in an offline|Verify every legacy conversation|Verify ownership of the legacy file|Resolve duplicate conversations|Mirror already has an account binding)/.test(failure.message)
    ? failure.message : "Unable to prepare enrollment";
  console.error(detail);
  process.exitCode = 1;
});
