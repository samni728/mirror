import { migrateDatabase } from "./schema.js";
import { mergeVerifiedWorkbenchReceipts, readWorkbenchNexusReceipts, workbenchNexusReceipts, workbenchNexusTurnReceipts,
  type NativeReceipt, type WorkbenchNexusMessageNode } from "./workbench-native.js";
import { projectConflict } from "./workbench-project.js";
import { resolveDataDirectory } from "./storage-config.js";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type {
  AuthenticatedWorkspaceOwner,
  ConversationSessionState,
  NormalizedConversationEvent,
  RemoteConversationSummary,
  UploadedFile,
} from "@mirror/protocol";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const DATA_DIR = resolveDataDirectory(PROJECT_ROOT, process.env.MIRROR_DATA_DIR);
const DATABASE_FILE = path.join(DATA_DIR, "mirror.db");
const KEY_FILE = path.join(DATA_DIR, "master.key");
const LEGACY_STORE_FILE = path.join(DATA_DIR, "store.json");

mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

function decodeConfiguredKey(value: string): Buffer {
  const key = /^[a-f\d]{64}$/i.test(value)
    ? Buffer.from(value, "hex")
    : Buffer.from(value, "base64");
  if (key.byteLength !== 32)
    throw new Error("MIRROR_STORE_KEY must decode to exactly 32 bytes");
  return key;
}

function loadEncryptionKey(): Buffer {
  if (process.env.MIRROR_STORE_KEY)
    return decodeConfiguredKey(process.env.MIRROR_STORE_KEY);
  if (existsSync(KEY_FILE)) {
    chmodSync(KEY_FILE, 0o600);
    return decodeConfiguredKey(readFileSync(KEY_FILE, "utf8").trim());
  }
  const key = randomBytes(32);
  writeFileSync(KEY_FILE, key.toString("base64"), { mode: 0o600 });
  return key;
}

const encryptionKey = loadEncryptionKey();

function encrypt(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
  const ciphertext = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

function decrypt(value: string): string {
  const [version, iv, tag, ciphertext] = value.split(".");
  if (version !== "v1" || !iv || !tag || !ciphertext)
    throw new Error("Unsupported encrypted value");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey,
    Buffer.from(iv, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

const db = new DatabaseSync(DATABASE_FILE);
chmodSync(DATABASE_FILE, 0o600);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
migrateDatabase(db);
db.prepare(
  "UPDATE messages SET status = 'interrupted' WHERE status = 'streaming'",
).run();

let sessionRevision = 0;
const sessionListeners = new Set<() => void>();
export function getSessionRevision(): number { return sessionRevision; }
export function onSessionChange(listener: () => void): () => void { sessionListeners.add(listener); return () => { sessionListeners.delete(listener); }; }
function changedSession(): void { sessionRevision++; for (const listener of sessionListeners) listener(); }
export function assertSessionRevision(expected: number): void {
  if (expected !== sessionRevision) throw Object.assign(new Error("Session changed; retry with the current account"), {statusCode: 409});
}
export interface StoredSession {
  sessionToken: string;
  deviceId: string;
  savedAt: string;
  assetLinkGeneration?: string;
  accountId?: string;
  workspaceOwner?: AuthenticatedWorkspaceOwner;
  cachedAccessToken?: string;
  cachedAccessTokenExpiresAt?: number;
  turnstileToken?: string;
  turnstileTokenSavedAt?: number;
}

function readSetting(key: string): string | null {
  const row = db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function writeSetting(key: string, value: string): void {
  db.prepare(
    `INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
  ).run(key, value, new Date().toISOString());
}

const webTotpSetting = "web_totp";
export function webTotpEnrolled(): boolean {
  return readSetting(webTotpSetting) !== null;
}

export function readWebTotp() {
  const revision = readSetting(webTotpSetting);
  if (!revision) return;
  const value = JSON.parse(decrypt(revision)) as { seed: string; lastCounter: number };
  return { ...value, revision };
}

export function saveWebTotp(seed: string, lastCounter: number, revision?: string): boolean {
  const sealed = encrypt(JSON.stringify({ seed, lastCounter }));
  const time = new Date().toISOString();
  const result = revision === undefined
    ? db.prepare("INSERT OR IGNORE INTO settings(key, value, updated_at) VALUES (?, ?, ?)").run(webTotpSetting, sealed, time)
    : db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?").run(sealed, time, webTotpSetting, revision);
  return result.changes === 1;
}

export type DailyBriefSchedule = { timeZone: string; time: string };

export function getWorkbenchDailyBriefSchedule(accountId: string): DailyBriefSchedule | null {
  const value = readSetting(`workbench_daily_brief_schedule:${accountId}`);
  return value ? JSON.parse(value) as DailyBriefSchedule : null;
}

export function saveWorkbenchDailyBriefSchedule(accountId: string, schedule: DailyBriefSchedule): void {
  writeSetting(`workbench_daily_brief_schedule:${accountId}`, JSON.stringify(schedule));
}

export function getWorkbenchDailyBrief(accountId: string, timeZone: string): string | null {
  return readSetting(`workbench_daily_brief:${JSON.stringify([accountId, timeZone])}`);
}

export function saveWorkbenchDailyBrief(accountId: string, timeZone: string, day: string, payload: string): void {
  db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    WHERE json_extract(settings.value, '$.day') < ?
  `).run(`workbench_daily_brief:${JSON.stringify([accountId, timeZone])}`, payload, new Date().toISOString(), day);
}

function migrateLegacyStore(): void {
  if (!existsSync(LEGACY_STORE_FILE) || readSetting("session")) return;
  try {
    const legacy = JSON.parse(readFileSync(LEGACY_STORE_FILE, "utf8")) as {
      session?: StoredSession | null;
    };
    if (legacy.session?.sessionToken)
      writeSetting("session", encrypt(JSON.stringify(legacy.session)));
    unlinkSync(LEGACY_STORE_FILE);
  } catch {
    // Leave an unreadable legacy file untouched so recovery remains possible.
  }
}
migrateLegacyStore();
const storedSession = getSession();
if (storedSession?.accountId && !storedSession.workspaceOwner && process.env.MIRROR_WORKBENCH_ONLY !== "1") {
  claimDefaultAccountData(storedSession.accountId);
}

export function databaseHealthy(): boolean {
  return (db.prepare("SELECT 1 AS ok").get() as { ok: number }).ok === 1;
}

export function getSession(): StoredSession | null {
  const sealed = readSetting("session");
  return sealed ? (JSON.parse(decrypt(sealed)) as StoredSession) : null;
}

// Account-wide default system instructions (MIR-brainstorm #3/#6 hybrid):
// unlike a conversation's own system/developer messages (part of that one
// conversation's transcript, per the OpenAI request shape), this is a single
// sticky value the Playground's System box initializes from for every *new*
// conversation, stored server-side so it follows the account across
// browsers/devices instead of living in one browser's localStorage. Not
// encrypted - this is conversation-shaping text the account owner wrote
// themselves, the same trust level as a saved conversation's own content,
// not a credential.
const DEFAULT_SYSTEM_INSTRUCTIONS_KEY_PREFIX = "default_system_instructions:";

export function getDefaultSystemInstructions(accountId: string): string {
  return readSetting(`${DEFAULT_SYSTEM_INSTRUCTIONS_KEY_PREFIX}${accountId}`) ?? "";
}

export function setDefaultSystemInstructions(accountId: string, content: string): void {
  writeSetting(`${DEFAULT_SYSTEM_INSTRUCTIONS_KEY_PREFIX}${accountId}`, content);
}

const HOTKEYS_KEY_PREFIX = "hotkeys:";

// Per-account overrides only - the actual defaults live in the web app's
// hotkeys.ts (DEFAULT_HOTKEYS) so both sides don't need to agree on a
// duplicated default map. An action missing from what's returned here just
// means "use the built-in default" on the client.
export function getHotkeys(accountId: string): Record<string, string> {
  const raw = readSetting(`${HOTKEYS_KEY_PREFIX}${accountId}`);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      ([, value]) => typeof value === "string",
    );
    return Object.fromEntries(entries) as Record<string, string>;
  } catch {
    return {};
  }
}

export function setHotkeys(accountId: string, hotkeys: Record<string, string>): void {
  writeSetting(`${HOTKEYS_KEY_PREFIX}${accountId}`, JSON.stringify(hotkeys));
}

export function saveVerifiedSession(
  sessionToken: string,
  account?: string | AuthenticatedWorkspaceOwner,
  deviceId?: string,
  turnstileToken?: string,
): StoredSession {
  const workspaceOwner = typeof account === "object" ? account : undefined;
  const accountId = workspaceOwner ? `workspace:${workspaceOwner.workspaceId}:${workspaceOwner.ownerId}` : typeof account === "string" ? account : undefined;
  changedSession();
  const prior = getSession();
  const isSameSession = Boolean(
    prior &&
    prior.sessionToken === sessionToken &&
    (!accountId || !prior.accountId || prior.accountId === accountId),
  );
  const effectiveTurnstile =
    turnstileToken ?? (isSameSession ? prior?.turnstileToken : undefined);
  const effectiveTurnstileSavedAt = turnstileToken
    ? Date.now()
    : (isSameSession ? prior?.turnstileTokenSavedAt : undefined);
  const session: StoredSession = {
    sessionToken,
    deviceId: deviceId ?? (isSameSession ? prior?.deviceId : undefined) ?? randomUUID(),
    savedAt: new Date().toISOString(),
    assetLinkGeneration: randomUUID(),
    ...(accountId ? { accountId } : {}),
    ...(workspaceOwner ? { workspaceOwner } : {}),
    ...(effectiveTurnstile ? { turnstileToken: effectiveTurnstile } : {}),
    ...(effectiveTurnstileSavedAt ? { turnstileTokenSavedAt: effectiveTurnstileSavedAt } : {}),
  };
  writeSetting("session", encrypt(JSON.stringify(session)));
  return session;
}

export function setSessionTurnstileToken(turnstileToken: string | null): void {
  const session = getSession();
  if (!session) return;
  if (turnstileToken) {
    session.turnstileToken = turnstileToken;
    session.turnstileTokenSavedAt = Date.now();
  } else {
    delete session.turnstileToken;
    delete session.turnstileTokenSavedAt;
  }
  writeSetting("session", encrypt(JSON.stringify(session)));
}

/** Atomically remove and return the one pending, single-use challenge token. */
export function consumeSessionTurnstileToken(): string | null {
  const session = getSession();
  if (!session?.turnstileToken) return null;
  const token = session.turnstileToken;
  delete session.turnstileToken;
  const savedAt = session.turnstileTokenSavedAt;
  delete session.turnstileTokenSavedAt;
  writeSetting("session", encrypt(JSON.stringify(session)));
  return savedAt && Date.now() - savedAt <= 5 * 60_000 ? token : null;
}

export function setSessionAccountId(accountId: string): void {
  const session = getSession();
  if (!session || session.accountId === accountId) return;
  session.accountId = accountId;
  writeSetting("session", encrypt(JSON.stringify(session)));
  claimDefaultAccountData(accountId);
}

export function updateMintedToken(
  accessToken: string,
  expiresAt: number,
  rotatedSessionToken: string | null,
): void {
  const session = getSession();
  if (!session) return;
  session.cachedAccessToken = accessToken;
  session.cachedAccessTokenExpiresAt = expiresAt;
  if (rotatedSessionToken) session.sessionToken = rotatedSessionToken;
  writeSetting("session", encrypt(JSON.stringify(session)));
}

export function clearSession(): void {
  changedSession();
  db.prepare("DELETE FROM settings WHERE key = 'session'").run();
}

export interface AssetTicket {
  pointer: string;
  conversationId: string | null;
  messageId: string | null;
  fileName: string;
}

/** A sealed, file-scoped capability; contains no API key or upstream URL.
 * No extra history or file bytes are persisted, including for store:false. */
export function sealAssetTicket(asset: AssetTicket, now = Date.now()): string {
  const session = getSession();
  if (!session) throw new Error("No session configured");
  return encrypt(JSON.stringify({ purpose: "mirror-asset-v1", ...asset,
    accountId: session.accountId ?? "default", sessionGeneration: session.assetLinkGeneration ?? session.savedAt,
    expiresAt: now + 7 * 24 * 60 * 60 * 1000 }));
}

export function openAssetTicket(ticket: string, now = Date.now()): AssetTicket | null {
  try {
    if (ticket.length > 12000) return null;
    const asset = JSON.parse(decrypt(ticket));
    const session = getSession();
    if (!session || asset.purpose !== "mirror-asset-v1" || asset.accountId !== (session.accountId ?? "default") ||
      asset.sessionGeneration !== (session.assetLinkGeneration ?? session.savedAt) || !Number.isFinite(asset.expiresAt) || asset.expiresAt <= now ||
      typeof asset.pointer !== "string" || !/^(?:file-service:\/\/|sediment:\/\/|sandbox:\/)/.test(asset.pointer) ||
      typeof asset.fileName !== "string" ||
      !(asset.conversationId === null || typeof asset.conversationId === "string") ||
      !(asset.messageId === null || typeof asset.messageId === "string")) return null;
    return { pointer: asset.pointer, conversationId: asset.conversationId, messageId: asset.messageId, fileName: asset.fileName };
  } catch { return null; }
}

/** Attach proven legacy records while retaining the existing session and its enrollment binding. */
export function bindVerifiedLegacyWorkspace(
  owner: AuthenticatedWorkspaceOwner,
  expectedBinding: string,
  verifiedUpstreamIds: Iterable<string>,
): string {
  const accountId = `workspace:${owner.workspaceId}:${owner.ownerId}`;
  const verified = new Set(verifiedUpstreamIds);
  db.exec("BEGIN IMMEDIATE");
  let attached = false;
  try {
    const session = getSession();
    if (!session || fingerprintValue([session.deviceId, session.assetLinkGeneration ?? session.savedAt]) !== expectedBinding) {
      throw projectConflict("The Mirror session changed during workspace verification");
    }
    const alreadyBound = session.accountId === accountId && session.workspaceOwner?.workspaceId === owner.workspaceId &&
      session.workspaceOwner.ownerId === owner.ownerId;
    if (!alreadyBound) {
      if (session.accountId && session.accountId !== "default") throw projectConflict("Mirror already has an account binding");
      const legacy = db.prepare("SELECT upstream_id AS id FROM conversations WHERE account_id='default'").all() as
        Array<{ id: string | null }>;
      if (legacy.some(({ id }) => !id || !verified.has(id))) {
        throw projectConflict("Verify every legacy conversation before attaching this workspace");
      }
      if (db.prepare("SELECT 1 FROM files WHERE account_id='default' LIMIT 1").get()) {
        throw projectConflict("Verify ownership of the legacy file records before attaching this workspace");
      }
      const duplicate = db.prepare(`
        SELECT 1 FROM conversations prior JOIN conversations scoped ON scoped.upstream_id=prior.upstream_id
        WHERE prior.account_id='default' AND scoped.account_id=? LIMIT 1`).get(accountId);
      if (duplicate) throw projectConflict("Resolve duplicate conversations before attaching this workspace");
      db.prepare(`
        UPDATE openai_transcripts SET account_id=? WHERE account_id='default'
        AND conversation_id IN (SELECT id FROM conversations WHERE account_id='default')`).run(accountId);
      db.prepare("UPDATE conversations SET account_id=? WHERE account_id='default'").run(accountId);
      db.prepare("UPDATE workbench_projects SET account_id=? WHERE account_id='default'").run(accountId);
      const cursor = readSetting(syncCursorKey("default"));
      if (cursor && !readSetting(syncCursorKey(accountId))) writeSetting(syncCursorKey(accountId), cursor);
      writeSetting("session", encrypt(JSON.stringify({ ...session, accountId, workspaceOwner: owner })));
      attached = true;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (attached) changedSession();
  return accountId;
}

/** Attach pre-account-key local data from earlier builds to the verified account. */
export function claimDefaultAccountData(accountId: string): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE conversations SET account_id = ? WHERE account_id = 'default'").run(accountId);
    db.prepare("UPDATE files SET account_id = ? WHERE account_id = 'default'").run(accountId);
    db.prepare("UPDATE workbench_projects SET account_id = ? WHERE account_id = 'default'").run(accountId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export interface WorkbenchProject {
  id: string;
  name: string;
  folder: string;
  model: string;
  defaultThreadMode: WorkbenchThreadMode;
  instructions: string;
  memory: string;
  upstreamProjectId: string | null;
  requireProjectOnlyMemory: boolean;
  repository: string | null;
  branch: string;
  localCommit: string | null;
}

type WorkbenchRepositorySettings = Pick<WorkbenchProject, "repository" | "branch" | "localCommit">;
export type WorkbenchThreadMode = "chat" | "work";
interface WorkbenchThreadSummary {
  id: string;
  title: string;
  mode: WorkbenchThreadMode;
  updatedAt: string;
  upstreamConversationId: string | null;
  lastUserMessageAt?: string | null;
}

type WorkbenchOptionalSettings = "upstreamProjectId" | "requireProjectOnlyMemory" | "defaultThreadMode";
type ProjectSettings = Omit<WorkbenchProject, "id" | WorkbenchOptionalSettings | keyof WorkbenchRepositorySettings> &
  Partial<Pick<WorkbenchProject, WorkbenchOptionalSettings>>;
const projectFields = `p.id, p.name, p.folder, p.model, p.instructions, p.memory,
  p.default_thread_mode AS defaultThreadMode,
  p.upstream_project_id AS upstreamProjectId, p.require_project_only_memory AS requireProjectOnlyMemory,
  p.repository, p.branch, p.local_commit AS localCommit`;
type WorkbenchProjectRow = Omit<WorkbenchProject, "requireProjectOnlyMemory"> & { requireProjectOnlyMemory: number };

function mapWorkbenchProject(row: WorkbenchProjectRow): WorkbenchProject {
  return { ...row, requireProjectOnlyMemory: Boolean(row.requireProjectOnlyMemory) };
}

export function getWorkbenchProject(accountId: string, id: string): WorkbenchProject | undefined {
  const row = db.prepare(`SELECT ${projectFields} FROM workbench_projects p WHERE p.account_id = ? AND p.id = ?`)
    .get(accountId, id) as WorkbenchProjectRow | undefined;
  return row && mapWorkbenchProject(row);
}

export function getWorkbenchConversationProject(accountId: string, conversationId: string): WorkbenchProject | undefined {
  const row = db.prepare(`
    SELECT ${projectFields} FROM workbench_projects p JOIN workbench_threads t ON t.project_id = p.id
    WHERE p.account_id = ? AND t.conversation_id = ?
  `).get(accountId, conversationId) as WorkbenchProjectRow | undefined;
  return row && mapWorkbenchProject(row);
}

export function listWorkbenchConversationIds(accountId: string, projectId: string): string[] {
  return (db.prepare(`
    SELECT t.conversation_id AS id FROM workbench_threads t JOIN workbench_projects p ON p.id = t.project_id
    WHERE p.account_id = ? AND p.id = ?
  `).all(accountId, projectId) as Array<{ id: string }>).map(({ id }) => id);
}

export function listWorkbenchProjects(accountId: string) {
  const projects = (db.prepare(`SELECT ${projectFields} FROM workbench_projects p WHERE p.account_id = ? ORDER BY p.name, p.id`)
    .all(accountId) as WorkbenchProjectRow[]).map(mapWorkbenchProject);
  const threads = db.prepare(`
    SELECT t.project_id AS projectId, t.id, t.title, t.mode, c.updated_at AS updatedAt, c.upstream_id AS upstreamConversationId,
      (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = c.id
        AND m.role = 'user' AND m.status IN ('done', 'completed', 'finished_successfully')) AS lastUserMessageAt
    FROM workbench_threads t JOIN conversations c ON c.id = t.conversation_id
    WHERE c.account_id = ? ORDER BY c.updated_at DESC, c.id
  `).all(accountId) as unknown as Array<{ projectId: string } & WorkbenchThreadSummary>;
  const byProject = new Map<string, WorkbenchThreadSummary[]>();
  for (const { projectId, ...thread } of threads) {
    const items = byProject.get(projectId) ?? [];
    items.push(thread);
    byProject.set(projectId, items);
  }
  return projects.map((project) => ({
    ...project,
    threads: byProject.get(project.id) ?? [],
  }));
}

export function createWorkbenchProject(accountId: string, settings: ProjectSettings): WorkbenchProject {
  const id = randomUUID();
  const upstreamProjectId = settings.upstreamProjectId ?? null;
  const requireProjectOnlyMemory = settings.requireProjectOnlyMemory ?? false;
  db.prepare(`
    INSERT INTO workbench_projects (id, account_id, name, folder, model, instructions, memory,
      upstream_project_id, require_project_only_memory, default_thread_mode)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, accountId, settings.name, settings.folder, settings.model, settings.instructions, settings.memory,
    upstreamProjectId, Number(requireProjectOnlyMemory), settings.defaultThreadMode ?? "chat");
  return getWorkbenchProject(accountId, id)!;
}

export function updateWorkbenchProject(accountId: string, project: WorkbenchProject): WorkbenchProject {
  db.prepare(`
    UPDATE workbench_projects SET name = ?, folder = ?, model = ?, instructions = ?, memory = ?,
      upstream_project_id = ?, require_project_only_memory = ?, default_thread_mode = ?
    WHERE account_id = ? AND id = ?
  `).run(project.name, project.folder, project.model, project.instructions, project.memory,
    project.upstreamProjectId, Number(project.requireProjectOnlyMemory), project.defaultThreadMode, accountId, project.id);
  return project;
}

export function createWorkbenchThread(accountId: string, projectId: string, title: string, requestedMode?: WorkbenchThreadMode, taskId?: string) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const project = getWorkbenchProject(accountId, projectId);
    const mode = requestedMode ?? project?.defaultThreadMode ?? "chat";
    if (project && taskId) {
      const task = db.prepare("SELECT state, thread_id AS threadId FROM workbench_board_tasks WHERE id = ? AND project_id = ?")
        .get(taskId, projectId) as { state: BoardTaskState; threadId: string | null } | undefined;
      if (!task) throw Object.assign(new Error("Task not found in this project"), { statusCode: 404 });
      if (task.threadId || task.state === "completed") {
        throw Object.assign(new Error("This task is completed or already linked to a Thread"), { statusCode: 409 });
      }
    }
    const conversation = project && createConversation({ accountId, title, model: project.model });
    const thread = conversation && { id: randomUUID(), title, mode, updatedAt: conversation.updatedAt, upstreamConversationId: null };
    if (conversation && thread) {
      db.prepare("INSERT INTO workbench_threads (id, conversation_id, project_id, title, mode) VALUES (?, ?, ?, ?, ?)")
        .run(thread.id, conversation.id, projectId, title, mode);
      if (taskId) {
        db.prepare("UPDATE workbench_board_tasks SET thread_id = ?, updated_at = ? WHERE id = ?")
          .run(thread.id, thread.updatedAt, taskId);
      }
    }
    db.exec("COMMIT");
    return thread;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function getWorkbenchThread(accountId: string, id: string) {
  const binding = db.prepare(`
    SELECT t.project_id AS projectId, t.conversation_id AS conversationId, t.title, t.mode,
      t.verified_project_id AS verifiedProjectId FROM workbench_threads t
    JOIN workbench_projects p ON p.id = t.project_id
    JOIN conversations c ON c.id = t.conversation_id AND c.account_id = p.account_id
    WHERE p.account_id = ? AND t.id = ?
  `).get(accountId, id) as { projectId: string; conversationId: string; title: string; mode: WorkbenchThreadMode; verifiedProjectId: string | null } | undefined;
  if (!binding) return undefined;
  const conversation = getConversation(binding.conversationId)!;
  return {
    thread: { id, title: binding.title, projectId: binding.projectId, mode: binding.mode, updatedAt: conversation.updatedAt, upstreamConversationId: conversation.conversationId },
    conversationId: binding.conversationId,
    model: conversation.model,
    upstreamConversationId: conversation.conversationId,
    verifiedProjectId: binding.verifiedProjectId,
  };
}

type BoardTaskState = "planned" | "in_progress" | "blocked" | "review" | "completed";
type BoardRelationKind = "depends_on" | "affects" | "related";

interface BoardTaskFields {
  title: string;
  state: BoardTaskState;
  dueDate: string | null;
  threadId: string | null;
  progress: number;
}

interface BoardTask extends BoardTaskFields {
  id: string;
  projectId: string;
  updatedAt: string;
}

interface BoardRelation {
  sourceId: string;
  targetId: string;
  kind: BoardRelationKind;
  summary: string;
  updatedAt: string;
}

const boardTaskFields = `t.id, t.project_id AS projectId, t.title, t.state, t.due_date AS dueDate,
  t.thread_id AS threadId, t.updated_at AS updatedAt, t.progress`;
const boardRelationFields = `source_id AS sourceId, target_id AS targetId, kind, summary, updated_at AS updatedAt`;

export function getWorkbenchBoard(accountId: string) {
  db.exec("BEGIN");
  try {
    const projects = listWorkbenchProjects(accountId).map(({ id, name, upstreamProjectId, threads, repository, branch, localCommit }) =>
      ({ id, name, upstreamProjectId, threads, repository, branch, localCommit }));
    const tasks = db.prepare(`
      SELECT ${boardTaskFields} FROM workbench_board_tasks t JOIN workbench_projects p ON p.id = t.project_id
      WHERE p.account_id = ? ORDER BY t.updated_at DESC, t.id
    `).all(accountId) as unknown as BoardTask[];
    const followUps = db.prepare(`
      SELECT f.task_id AS taskId, f.thread_id AS threadId
      FROM workbench_task_follow_up_threads f
      JOIN workbench_board_tasks t ON t.id = f.task_id
      JOIN workbench_projects p ON p.id = t.project_id
      WHERE p.account_id = ? AND f.thread_id IS NOT t.thread_id
      ORDER BY f.task_id, f.thread_id
    `).all(accountId) as Array<{ taskId: string; threadId: string }>;
    const threadsByTask = new Map<string, string[]>();
    for (const { taskId, threadId } of followUps) {
      const threads = threadsByTask.get(taskId) ?? [];
      threads.push(threadId);
      threadsByTask.set(taskId, threads);
    }
    const relations = db.prepare(`
      SELECT ${boardRelationFields} FROM workbench_board_relations
      JOIN workbench_projects s ON s.id = source_id JOIN workbench_projects t ON t.id = target_id
      WHERE s.account_id = ? AND t.account_id = ? ORDER BY updated_at DESC, source_id, target_id
    `).all(accountId, accountId) as unknown as BoardRelation[];
    db.exec("COMMIT");
    return { projects, tasks: tasks.map((task): BoardTask & { followUpThreadIds?: string[] } => {
      const followUpThreadIds = threadsByTask.get(task.id);
      return followUpThreadIds ? { ...task, followUpThreadIds } : task;
    }), relations };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function getWorkbenchBoardTask(accountId: string, taskId: string): BoardTask | undefined {
  return db.prepare(`
    SELECT ${boardTaskFields} FROM workbench_board_tasks t JOIN workbench_projects p ON p.id = t.project_id
    WHERE p.account_id = ? AND t.id = ?
  `).get(accountId, taskId) as BoardTask | undefined;
}

export function saveWorkbenchBoardTask(
  accountId: string,
  change: { projectId: string; fields: BoardTaskFields } | { taskId: string; fields: Partial<BoardTaskFields> },
): BoardTask | undefined {
  db.exec("BEGIN IMMEDIATE");
  try {
    const updatedAt = new Date().toISOString();
    const existing = "taskId" in change ? getWorkbenchBoardTask(accountId, change.taskId) : undefined;
    const task = "projectId" in change
      ? { id: randomUUID(), projectId: change.projectId, ...change.fields, updatedAt }
      : existing && { ...existing, ...change.fields, updatedAt };
    if (!task || !getWorkbenchProject(accountId, task.projectId)) {
      db.exec("COMMIT");
      return;
    }
    if (task.threadId && getWorkbenchThread(accountId, task.threadId)?.thread.projectId !== task.projectId) {
      throw Object.assign(new Error("Thread must belong to this project"), { statusCode: 400 });
    }
    writeWorkbenchBoardTask(task);
    db.exec("COMMIT");
    return task;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function writeWorkbenchBoardTask(task: BoardTask): void {
  db.prepare(`
    INSERT INTO workbench_board_tasks (id, project_id, title, state, due_date, thread_id, updated_at, progress)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      title = excluded.title, state = excluded.state, due_date = excluded.due_date,
      thread_id = excluded.thread_id, updated_at = excluded.updated_at, progress = excluded.progress
  `).run(task.id, task.projectId, task.title, task.state, task.dueDate, task.threadId, task.updatedAt, task.progress);
}

interface NexusTaskLink {
  nodeId: string;
  taskId: string;
  localTaskId: string;
  projectId: string;
  observedSummary: string;
}

export function listWorkbenchNexusTaskLinks(accountId: string): NexusTaskLink[] {
  return db.prepare(`
    SELECT l.node_id AS nodeId, l.task_id AS taskId, l.local_task_id AS localTaskId, t.project_id AS projectId,
      l.observed_summary AS observedSummary
    FROM workbench_nexus_task_links l JOIN workbench_board_tasks t ON t.id = l.local_task_id
    JOIN workbench_projects p ON p.id = t.project_id
    WHERE l.account_id = ? AND p.account_id = ?
  `).all(accountId, accountId) as unknown as NexusTaskLink[];
}

export function assignWorkbenchNexusTask(
  accountId: string, destination: string | { threadId: string } | NativeTaskSource, source: Pick<NexusTaskLink, "nodeId" | "taskId">,
  snapshot: { fields: Pick<BoardTaskFields, "title" | "state" | "progress">; observedSummary: string }, existingTaskId?: string,
): BoardTask {
  db.exec("BEGIN IMMEDIATE");
  try {
    const threadId = typeof destination === "string" ? null :
      "threadId" in destination ? destination.threadId : attachConversationForTask(accountId, destination, snapshot.fields.title);
    const projectId = typeof destination === "string" ? destination :
      getWorkbenchThread(accountId, threadId!)?.thread.projectId;
    if (!projectId) throw Object.assign(new Error("找不到这条原对话。"), { statusCode: 404 });
    if (!getWorkbenchProject(accountId, projectId)) {
      throw Object.assign(new Error("项目未找到"), { statusCode: 404 });
    }
    const links = listWorkbenchNexusTaskLinks(accountId);
    const already = links.find((link) => link.nodeId === source.nodeId && link.taskId === source.taskId);
    if (already) {
      if (already.projectId !== projectId || (existingTaskId && already.localTaskId !== existingTaskId)) {
        throw projectConflict("这条正式任务已经归入项目。");
      }
      const task = getWorkbenchBoardTask(accountId, already.localTaskId)!;
      if (threadId && task.threadId && task.threadId !== threadId) throw projectConflict("该任务已有原对话，请刷新后查看。");
      const result = threadId && !task.threadId ? { ...task, threadId, updatedAt: new Date().toISOString() } : task;
      if (result !== task) writeWorkbenchBoardTask(result);
      db.exec("COMMIT");
      return result;
    }
    const existing = existingTaskId && getWorkbenchBoardTask(accountId, existingTaskId);
    if (existingTaskId && (!existing || existing.projectId !== projectId)) {
      throw projectConflict("请选择该项目中的任务。");
    }
    if (existingTaskId && links.some((link) => link.localTaskId === existingTaskId)) {
      throw projectConflict("选中的计划任务已关联另一条正式任务。");
    }
    const task = existing || { id: randomUUID(), projectId, ...snapshot.fields, threadId, dueDate: null,
      updatedAt: new Date().toISOString() };
    if (!existing) writeWorkbenchBoardTask(task);
    db.prepare(`INSERT INTO workbench_nexus_task_links (account_id, node_id, task_id, local_task_id, observed_summary)
      VALUES (?, ?, ?, ?, ?)`).run(accountId, source.nodeId, source.taskId, task.id, snapshot.observedSummary);
    db.exec("COMMIT");
    return task;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export type ConversationTaskProject = WorkbenchProject | Pick<WorkbenchProject, "name" | "upstreamProjectId">;
type NativeTaskSource = {
  upstreamConversationId: string;
  snapshot: Record<string, unknown>;
  upstreamGizmoId: string | null;
  project: ConversationTaskProject;
};

function resolveConversationTaskProject(accountId: string, requested: ConversationTaskProject, existingId?: string) {
  if ("id" in requested || existingId) {
    const id = "id" in requested ? requested.id : existingId!;
    const project = getWorkbenchProject(accountId, id);
    if (!project || project.upstreamProjectId !== requested.upstreamProjectId ||
      ("id" in requested && project.requireProjectOnlyMemory !== requested.requireProjectOnlyMemory) ||
      (!("id" in requested) && !project.upstreamProjectId && project.name !== requested.name)) {
      throw projectConflict("The Workbench project changed. Reload and select the project again.");
    }
    return project;
  }

  if (requested.upstreamProjectId) {
    const matches = db.prepare(`SELECT ${projectFields} FROM workbench_projects p
      WHERE p.account_id = ? AND p.upstream_project_id = ? LIMIT 2`)
      .all(accountId, requested.upstreamProjectId) as unknown as WorkbenchProjectRow[];
    if (matches.length > 1 || matches[0]?.requireProjectOnlyMemory) {
      throw projectConflict("Select the existing project so its ChatGPT Project settings can be verified.");
    }
    if (matches[0]) return mapWorkbenchProject(matches[0]);
  }
  return createWorkbenchProject(accountId, { ...requested, folder: "", model: "auto", instructions: "", memory: "" });
}

function attachConversationForTask(accountId: string, source: NativeTaskSource, title: string): string {
  const matches = db.prepare(`SELECT c.id, t.id AS threadId FROM conversations c
    LEFT JOIN workbench_threads t ON t.conversation_id = c.id
    WHERE c.account_id = ? AND c.upstream_id = ? AND c.is_branch = 0 LIMIT 2`)
    .all(accountId, source.upstreamConversationId) as Array<{ id: string; threadId: string | null }>;
  if (matches.length > 1) throw projectConflict("More than one local copy of this conversation exists.");
  const available = matches[0];
  const bound = available?.threadId ? getWorkbenchThread(accountId, available.threadId) : undefined;
  const project = resolveConversationTaskProject(accountId, source.project, bound?.thread.projectId);
  if (bound) {
    if (bound.thread.projectId !== project.id) throw projectConflict("This conversation is already linked to another project.");
    if (project.upstreamProjectId && bound.verifiedProjectId !== project.upstreamProjectId) {
      setWorkbenchVerifiedProject(bound.conversationId, project.upstreamProjectId);
    }
    return bound.thread.id;
  }

  const nativeTitle = typeof source.snapshot.title === "string" ? source.snapshot.title.trim().slice(0, 120) : "";
  const conversation = available ? getConversation(available.id)! :
    createConversation({ accountId, title: nativeTitle || title, model: project.model });
  if (conversation.private) throw projectConflict("A private conversation cannot be registered as a task.");
  const threadId = randomUUID();
  db.prepare("INSERT INTO workbench_threads (id, conversation_id, project_id, title, mode) VALUES (?, ?, ?, ?, ?)")
    .run(threadId, conversation.id, project.id, nativeTitle || conversation.title, project.defaultThreadMode);

  if (listMessages(conversation.id).length) {
    verifyRestorableWorkbenchHistory(conversation.id, conversation.currentNodeId, source.snapshot);
    writeRemoteConversation(conversation, source.snapshot, project.upstreamProjectId ? { id: project.upstreamProjectId } : undefined);
  } else {
    if (available) db.prepare("UPDATE conversations SET upstream_id = NULL WHERE id = ?").run(conversation.id);
    writeRemoteConversation(conversation, source.snapshot, {
      id: project.upstreamProjectId, attachConversationId: source.upstreamConversationId, allowHistory: true,
    });
  }
  db.prepare("UPDATE conversations SET initialized = 1, gizmo_id = ? WHERE id = ?")
    .run(source.upstreamGizmoId, conversation.id);
  return threadId;
}

export function registerWorkbenchConversationTask(
  accountId: string, source: { threadId: string } | NativeTaskSource,
  assignment: { title: string; dueDate: string | null } | { taskId: string; followUp?: boolean },
): { task: BoardTask; created: boolean } {
  db.exec("BEGIN IMMEDIATE");
  try {
    let original: BoardTask | undefined;
    if ("taskId" in assignment) {
      original = getWorkbenchBoardTask(accountId, assignment.taskId);
      if (!original) throw Object.assign(new Error("Task not found"), { statusCode: 404 });
      if (!("threadId" in source) && (!("id" in source.project) || source.project.id !== original.projectId)) {
        throw projectConflict("该任务所属项目已变更，请刷新后重试。");
      }
    }
    const title = "title" in assignment ? assignment.title : original!.title;
    const threadId = "threadId" in source ? source.threadId : attachConversationForTask(accountId, source, title);
    const thread = getWorkbenchThread(accountId, threadId);
    if (!thread) throw Object.assign(new Error("Thread not found"), { statusCode: 404 });
    const { projectId } = thread.thread;

    if (original && original.projectId !== projectId) throw projectConflict("请选择该任务所属项目的对话。");
    if (original && "taskId" in assignment && assignment.followUp) {
      if (!original.threadId) throw projectConflict("请先关联任务的原对话。");
      if (original.threadId !== threadId) {
        db.prepare("INSERT OR IGNORE INTO workbench_task_follow_up_threads (task_id, thread_id) VALUES (?, ?)")
          .run(original.id, threadId);
      }
      db.exec("COMMIT");
      return { task: original, created: false };
    }
    if (original?.threadId && original.threadId !== threadId) throw projectConflict("该任务已有原对话，请刷新后查看。");
    const linked = original ? [] : db.prepare(`SELECT ${boardTaskFields} FROM workbench_board_tasks t
      WHERE t.project_id = ? AND (t.thread_id = ? OR EXISTS (
        SELECT 1 FROM workbench_task_follow_up_threads f WHERE f.task_id = t.id AND f.thread_id = ?
      ))
      ORDER BY (t.thread_id = ?) DESC, t.updated_at DESC, t.id LIMIT 2`)
      .all(projectId, threadId, threadId, threadId) as unknown as BoardTask[];
    if (linked.length > 1 && linked[0].threadId !== threadId) {
      throw projectConflict("此对话关联了多条任务，请先选定要继续的任务。");
    }
    const existing = original ?? linked[0];
    const updatedAt = new Date().toISOString();
    const task: BoardTask = existing
      ? (original && !original.threadId ? { ...original, threadId, updatedAt } : existing)
      : { id: randomUUID(), projectId, threadId, title, state: "planned", progress: 0,
        dueDate: "dueDate" in assignment ? assignment.dueDate : null, updatedAt };
    if (task !== existing) writeWorkbenchBoardTask(task);
    db.exec("COMMIT");
    return { task, created: !existing };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function updateWorkbenchRepository(accountId: string, projectId: string, patch: Partial<WorkbenchRepositorySettings>) {
  return db.prepare(`
    UPDATE workbench_projects SET repository = CASE WHEN ? THEN ? ELSE repository END,
      branch = COALESCE(?, branch), local_commit = CASE WHEN ? THEN ? ELSE local_commit END
    WHERE account_id = ? AND id = ? RETURNING id, repository, branch, local_commit AS localCommit
  `).get(Number(patch.repository !== undefined), patch.repository ?? null, patch.branch ?? null,
    Number(patch.localCommit !== undefined), patch.localCommit ?? null, accountId, projectId) as
    (WorkbenchRepositorySettings & { id: string }) | undefined;
}

export function saveWorkbenchBoardRelation(accountId: string, sourceId: string, targetId: string, kind: BoardRelationKind, summary: string) {
  return db.prepare(`
    INSERT INTO workbench_board_relations (source_id, target_id, kind, summary, updated_at)
    SELECT s.id, t.id, ?, ?, ? FROM workbench_projects s, workbench_projects t
    WHERE s.id = ? AND t.id = ? AND s.account_id = ? AND t.account_id = ?
    ON CONFLICT (source_id, target_id) DO UPDATE SET kind = excluded.kind, summary = excluded.summary, updated_at = excluded.updated_at
    RETURNING ${boardRelationFields}
  `).get(kind, summary, new Date().toISOString(), sourceId, targetId, accountId, accountId) as BoardRelation | undefined;
}

export function deleteWorkbenchBoardRelation(accountId: string, sourceId: string, targetId: string): boolean {
  const result = db.prepare(`
    DELETE FROM workbench_board_relations WHERE source_id = ? AND target_id = ?
    AND EXISTS (SELECT 1 FROM workbench_projects WHERE id = source_id AND account_id = ?)
    AND EXISTS (SELECT 1 FROM workbench_projects WHERE id = target_id AND account_id = ?)
  `).run(sourceId, targetId, accountId, accountId);
  return result.changes > 0 || Boolean(getWorkbenchProject(accountId, sourceId) && getWorkbenchProject(accountId, targetId));
}

interface LocalAgentProfileFields {
  name: string;
  role: string;
  instructions: string;
}

interface LocalAgentProfile extends LocalAgentProfileFields {
  updatedAt: string;
}

interface WorkbenchLocalNoteFields {
  title: string;
  content: string;
}

interface WorkbenchLocalNote extends WorkbenchLocalNoteFields {
  id: string;
  updatedAt: string;
}

const localAgentProfileFields = "name, role, instructions, updated_at AS updatedAt";
const localNoteFields = "id, title, content, updated_at AS updatedAt";

export function getLocalAgentProject(accountId: string, projectId: string) {
  db.exec("BEGIN");
  try {
    if (!getWorkbenchProject(accountId, projectId)) {
      db.exec("COMMIT");
      return;
    }
    const profile = db.prepare(`SELECT ${localAgentProfileFields} FROM workbench_local_agent_profiles WHERE project_id = ?`)
      .get(projectId) as LocalAgentProfile | undefined;
    const notes = db.prepare(`SELECT ${localNoteFields} FROM workbench_local_notes WHERE project_id = ? ORDER BY updated_at DESC, id`)
      .all(projectId) as unknown as WorkbenchLocalNote[];
    db.exec("COMMIT");
    return { profile: profile ?? null, notes };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function saveLocalAgentProfile(accountId: string, projectId: string, patch: Partial<LocalAgentProfileFields>) {
  const { name, role, instructions } = patch;
  return db.prepare(`
    INSERT INTO workbench_local_agent_profiles (project_id, name, role, instructions, updated_at)
    SELECT id, ?, ?, ?, ? FROM workbench_projects WHERE id = ? AND account_id = ?
    ON CONFLICT (project_id) DO UPDATE SET name = COALESCE(?, workbench_local_agent_profiles.name),
      role = COALESCE(?, workbench_local_agent_profiles.role), instructions = COALESCE(?, workbench_local_agent_profiles.instructions),
      updated_at = excluded.updated_at
    RETURNING ${localAgentProfileFields}
  `).get(name ?? "", role ?? "", instructions ?? "", new Date().toISOString(), projectId, accountId,
    name ?? null, role ?? null, instructions ?? null) as LocalAgentProfile | undefined;
}

export function createWorkbenchLocalNote(accountId: string, projectId: string, fields: WorkbenchLocalNoteFields) {
  return db.prepare(`
    INSERT INTO workbench_local_notes (id, project_id, title, content, updated_at)
    SELECT ?, p.id, ?, ?, ? FROM workbench_projects p WHERE p.id = ? AND p.account_id = ?
      AND (SELECT COUNT(*) FROM workbench_local_notes n WHERE n.project_id = p.id) < 50
    RETURNING ${localNoteFields}
  `).get(randomUUID(), fields.title, fields.content, new Date().toISOString(), projectId, accountId) as WorkbenchLocalNote | undefined;
}

export function updateWorkbenchLocalNote(accountId: string, projectId: string, noteId: string, patch: Partial<WorkbenchLocalNoteFields>) {
  return db.prepare(`
    UPDATE workbench_local_notes SET title = COALESCE(?, title), content = COALESCE(?, content), updated_at = ?
    WHERE id = ? AND project_id = ? AND EXISTS (SELECT 1 FROM workbench_projects p WHERE p.id = ? AND p.account_id = ?)
    RETURNING ${localNoteFields}
  `).get(patch.title ?? null, patch.content ?? null, new Date().toISOString(), noteId, projectId, projectId, accountId) as WorkbenchLocalNote | undefined;
}

export interface LiveNexusTaskScope {
  projectId: string;
  nodeId: string;
  taskId: string;
  nexusProject: string;
}

export interface LiveNexusTaskEvidence {
  title: string;
  status: "active" | "blocked" | "cancelled" | "completed" | "unknown";
  phase: string;
  stepId: string | null;
  stepStatus: string | null;
  checkpointVersion: string;
  checkpointAt?: string;
  requiresApproval?: boolean;
  officialProjectVerified: boolean;
  completedSteps: number;
  totalSteps: number;
  progress: number | null;
  review: "not_started" | "pass" | "failed" | "unknown";
  observedAt: string;
  updatedAt: string;
}

export type LiveNexusTask = LiveNexusTaskScope & LiveNexusTaskEvidence & { enabled: boolean; available: boolean };
export type LiveNexusTaskStorageScope = LiveNexusTaskScope & { endpointFingerprint: string };

const liveNexusScopeWhere = `account_id = ? AND project_id = ? AND node_id = ? AND task_id = ? AND nexus_project = ?
  AND endpoint_fingerprint = ?
  AND EXISTS (SELECT 1 FROM workbench_projects p WHERE p.id = project_id AND p.account_id = workbench_live_nexus_tasks.account_id)`;

function liveNexusScopeValues(accountId: string, scope: LiveNexusTaskStorageScope): [string, string, string, string, string, string] {
  return [accountId, scope.projectId, scope.nodeId, scope.taskId, scope.nexusProject, scope.endpointFingerprint];
}

export function getStoredLiveNexusTask(accountId: string, scope: LiveNexusTaskStorageScope): LiveNexusTask | undefined {
  const row = db.prepare(`SELECT enabled, available, evidence_json AS evidence FROM workbench_live_nexus_tasks WHERE ${liveNexusScopeWhere}`)
    .get(...liveNexusScopeValues(accountId, scope)) as { enabled: number; available: number; evidence: string } | undefined;
  if (!row) return;
  const evidence = JSON.parse(row.evidence) as LiveNexusTaskEvidence;
  return { projectId: scope.projectId, nodeId: scope.nodeId, taskId: scope.taskId, nexusProject: scope.nexusProject,
    ...evidence, enabled: Boolean(row.enabled), available: Boolean(row.available) };
}

export function storeLiveNexusTask(accountId: string, scope: LiveNexusTaskStorageScope, evidence: LiveNexusTaskEvidence, version: string): boolean {
  const result = db.prepare(`
    INSERT INTO workbench_live_nexus_tasks (account_id, project_id, node_id, task_id, nexus_project, endpoint_fingerprint, evidence_json, evidence_version)
    SELECT ?, ?, ?, ?, ?, ?, ?, ? FROM workbench_projects p WHERE p.id = ? AND p.account_id = ?
    ON CONFLICT (account_id, project_id, node_id, task_id, nexus_project, endpoint_fingerprint) DO UPDATE SET
      evidence_json = excluded.evidence_json, evidence_version = excluded.evidence_version, available = 1
    WHERE excluded.evidence_version >= workbench_live_nexus_tasks.evidence_version
  `).run(...liveNexusScopeValues(accountId, scope), JSON.stringify(evidence), version, scope.projectId, accountId);
  return result.changes > 0;
}

export function markLiveNexusTaskUnavailable(accountId: string, scope: LiveNexusTaskStorageScope): void {
  db.prepare(`UPDATE workbench_live_nexus_tasks SET available = 0 WHERE ${liveNexusScopeWhere}`)
    .run(...liveNexusScopeValues(accountId, scope));
}

export function setLiveNexusTaskFollow(accountId: string, scope: LiveNexusTaskStorageScope, enabled: boolean): LiveNexusTask | undefined {
  const row = db.prepare(`
    UPDATE workbench_live_nexus_tasks SET enabled = ? WHERE ${liveNexusScopeWhere}
    AND (? = 0 OR (available = 1 AND json_extract(evidence_json, '$.officialProjectVerified') = 1))
  `).run(Number(enabled), ...liveNexusScopeValues(accountId, scope), Number(enabled));
  return row.changes > 0 ? getStoredLiveNexusTask(accountId, scope) : undefined;
}

export function setLiveNexusTaskFollows(accountId: string, scopes: LiveNexusTaskStorageScope[], enabled: boolean): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const scope of scopes) {
      if (!setLiveNexusTaskFollow(accountId, scope, enabled)) {
        db.exec("ROLLBACK");
        return false;
      }
    }
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function setWorkbenchVerifiedProject(conversationId: string, projectId: string | null): void {
  db.prepare("UPDATE workbench_threads SET verified_project_id = ? WHERE conversation_id = ?")
    .run(projectId, conversationId);
}

export function findVerifiedWorkbenchThread(accountId: string, projectId: string, upstreamId: string): string | undefined {
  const matches = db.prepare(`
    SELECT c.id FROM workbench_threads t
    JOIN workbench_projects p ON p.id = t.project_id
    JOIN conversations c ON c.id = t.conversation_id AND c.account_id = p.account_id
    WHERE p.account_id = ? AND p.upstream_project_id = ? AND t.verified_project_id = p.upstream_project_id
      AND c.upstream_id = ? AND c.is_private = 0 AND c.is_branch = 0 LIMIT 2
  `).all(accountId, projectId, upstreamId) as Array<{ id: string }>;
  return matches.length === 1 ? matches[0].id : undefined;
}

type WorkbenchFollowOutcome = { state: "completed"; nexusToolVerified?: boolean } |
  { state: "not_dispatched"; reason: "active_turn" | "preflight_rejected" } |
  { state: "uncertain"; reason: "outcome_unknown" };

type FollowDispatchPhase = "legacy" | "preflight" | "released" | "sending";
export type WorkbenchFollowReceipt = (WorkbenchFollowOutcome | { state: "entered"; dispatchPhase: FollowDispatchPhase }) & { scopeHash: string };

export function getWorkbenchFollowReceipt(key: string): WorkbenchFollowReceipt | undefined {
  const row = db.prepare(`
    SELECT scope_hash AS scopeHash, state, reason, nexus_tool_verified AS nativeEvidence, dispatch_owner AS dispatchOwner
    FROM workbench_follow_receipts WHERE idempotency_key = ?
  `).get(key) as (WorkbenchFollowReceipt & { nativeEvidence: number | null; dispatchOwner: string | null }) | undefined;
  if (!row) return;
  const { nativeEvidence, dispatchOwner, ...receipt } = row;
  if (receipt.state === "entered") {
    const dispatchPhase = dispatchOwner === "released" ? "released" :
      dispatchOwner?.startsWith("preflight:") ? "preflight" : dispatchOwner?.startsWith("sending:") ? "sending" : "legacy";
    return { ...receipt, dispatchPhase };
  }
  return receipt.state === "completed" && nativeEvidence !== null
    ? { ...receipt, nexusToolVerified: nativeEvidence === 1 } : receipt;
}

export function enterWorkbenchFollow(key: string, scopeHash: string, owner?: string,
  external?: { accountId: string; scope: string }): boolean {
  return db.prepare(`
    INSERT INTO workbench_follow_receipts (idempotency_key, scope_hash, state, updated_at, dispatch_owner, external_account_id, external_scope_json)
    VALUES (?, ?, 'entered', ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO UPDATE
    SET dispatch_owner = excluded.dispatch_owner, updated_at = excluded.updated_at
    WHERE workbench_follow_receipts.state = 'entered' AND workbench_follow_receipts.dispatch_owner = 'released'
      AND workbench_follow_receipts.scope_hash = excluded.scope_hash AND excluded.dispatch_owner IS NOT NULL
  `).run(key, scopeHash, new Date().toISOString(), owner ? `preflight:${owner}` : null,
    external?.accountId ?? null, external?.scope ?? null).changes === 1;
}

export function listExternalWorkbenchFollows(accountId: string) {
  return db.prepare(`SELECT external_scope_json AS scope, updated_at AS updatedAt FROM workbench_follow_receipts
    WHERE external_account_id = ? ORDER BY updated_at DESC, idempotency_key DESC LIMIT 160`).all(accountId) as
    Array<{ scope: string; updatedAt: string }>;
}

export function releaseWorkbenchFollowPreflight(key: string, scopeHash: string, expiredBefore: string): boolean {
  return db.prepare(`
    UPDATE workbench_follow_receipts SET dispatch_owner = 'released', updated_at = ?
    WHERE idempotency_key = ? AND scope_hash = ? AND state = 'entered'
      AND dispatch_owner LIKE 'preflight:%' AND updated_at <= ?
  `).run(new Date().toISOString(), key, scopeHash, expiredBefore).changes === 1;
}

export function markWorkbenchFollowDispatch(key: string, owner: string, accountId: string, userMessageId?: string): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    // Another process can replace the verified session without changing this process's revision counter.
    const claimed = getSession()?.accountId === accountId && db.prepare(`
      UPDATE workbench_follow_receipts SET dispatch_owner = ?, updated_at = ?, upstream_user_id = ?
      WHERE idempotency_key = ? AND state = 'entered' AND dispatch_owner = ?
    `).run(`sending:${owner}`, new Date().toISOString(), userMessageId ?? null, key, `preflight:${owner}`).changes === 1;
    db.exec("COMMIT");
    return claimed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function finishWorkbenchFollow(key: string, outcome: WorkbenchFollowOutcome, owner?: string, proofs: NativeReceipt[] = []): void {
  const nativeEvidence = outcome.state === "completed" ? outcome.nexusToolVerified : undefined;
  db.prepare(`
    UPDATE workbench_follow_receipts SET state = ?, reason = ?, updated_at = ?, nexus_tool_verified = ?,
      nexus_proofs_json = ?, dispatch_owner = NULL
    WHERE idempotency_key = ? AND state = 'entered'
      AND ((? IS NULL AND dispatch_owner IS NULL) OR dispatch_owner IN (?, ?))
  `).run(outcome.state, "reason" in outcome ? outcome.reason : null, new Date().toISOString(),
    nativeEvidence === undefined ? null : Number(nativeEvidence), JSON.stringify(proofs), key, owner ?? null,
    owner ? `preflight:${owner}` : null, owner ? `sending:${owner}` : null);
}

export function readWorkbenchFollowRecovery(key: string, scopeHash: string): { userMessageId: string | null; proofs: NativeReceipt[] } | undefined {
  const saved = db.prepare(`SELECT upstream_user_id AS userMessageId, nexus_proofs_json AS proofsJson
    FROM workbench_follow_receipts WHERE idempotency_key = ? AND scope_hash = ?`).get(key, scopeHash) as
    { userMessageId: string | null; proofsJson: string } | undefined;
  if (!saved) return;
  let proofs: NativeReceipt[] = [];
  try {
    const parsed: unknown = JSON.parse(saved.proofsJson);
    if (Array.isArray(parsed)) proofs = parsed;
  } catch { /* An unreadable proof does not verify a task. */ }
  return { userMessageId: saved.userMessageId, proofs };
}

export function recoverWorkbenchFollowReceipt(key: string, scopeHash: string, userMessageId: string, proofs: NativeReceipt[]): boolean {
  return db.prepare(`UPDATE workbench_follow_receipts SET state = 'completed', reason = NULL, updated_at = ?,
    nexus_tool_verified = 1, nexus_proofs_json = ?, dispatch_owner = NULL
    WHERE idempotency_key = ? AND scope_hash = ? AND upstream_user_id = ?
      AND (state IN ('completed', 'uncertain') OR (state = 'entered' AND dispatch_owner LIKE 'sending:%'))`)
    .run(new Date().toISOString(), JSON.stringify(proofs), key, scopeHash, userMessageId).changes === 1;
}

export interface StoredConversation extends ConversationSessionState {
  id: string;
  accountId: string;
  title: string;
  init?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  isBranch: boolean;
}

function mapConversation(row: Record<string, unknown>): StoredConversation {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    conversationId: row.upstream_id ? String(row.upstream_id) : null,
    currentNodeId: String(row.current_node_id),
    model: String(row.model),
    gizmoId: row.gizmo_id ? String(row.gizmo_id) : null,
    initialized: Boolean(row.initialized),
    private: Boolean(row.is_private),
    isBranch: Boolean(row.is_branch),
    title: String(row.title),
    init: row.init_json ? JSON.parse(String(row.init_json)) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function createConversation(input: {
  id?: string;
  model: string;
  gizmoId?: string | null;
  private?: boolean;
  title?: string;
  accountId?: string;
}): StoredConversation {
  const now = new Date().toISOString();
  const id = input.id ?? randomUUID();
  db.prepare(
    `INSERT INTO conversations
    (id, account_id, upstream_id, current_node_id, model, gizmo_id, title, initialized, is_private, created_at, updated_at)
    VALUES (?, ?, NULL, 'client-created-root', ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    id,
    input.accountId ?? "default",
    input.model,
    input.gizmoId ?? null,
    input.title ?? "New chat",
    input.private ? 1 : 0,
    now,
    now,
  );
  return getConversation(id)!;
}

export function getConversation(id: string): StoredConversation | null {
  const row = db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapConversation(row) : null;
}

export function listConversations(
  accountId = "default",
  page?: { limit: number; offset: number },
): StoredConversation[] {
  const rows = page
    ? (db
        .prepare(
          "SELECT * FROM conversations WHERE account_id = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?",
        )
        .all(accountId, page.limit, page.offset) as Record<string, unknown>[])
    : (db
        .prepare(
          "SELECT * FROM conversations WHERE account_id = ? ORDER BY updated_at DESC",
        )
        .all(accountId) as Record<string, unknown>[]);
  return rows.map(mapConversation);
}

export function countConversations(accountId = "default"): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS count FROM conversations WHERE account_id = ?")
      .get(accountId) as { count: number }
  ).count;
}

/**
 * Where an account's incremental remote-sidebar sync last left off (see
 * index.ts's GET /api/conversations). ChatGPT's own conversations listing
 * has no cheap "give me the true total up front" answer (its `total` field
 * climbs as you page further rather than reporting a stable count - see the
 * comment in index.ts), so rather than walking a caller's *entire* upstream
 * history on every request - correct, but multi-minute on any account with
 * a large history - the sync resumes from here each time and only pulls
 * however many more pages the currently requested page of the local list
 * actually needs.
 */
export interface ConversationSyncCursor {
  activeOffset: number;
  activeDone: boolean;
  archivedOffset: number;
  archivedDone: boolean;
}
const DEFAULT_SYNC_CURSOR: ConversationSyncCursor = {
  activeOffset: 0,
  activeDone: false,
  archivedOffset: 0,
  archivedDone: false,
};
function syncCursorKey(accountId: string): string {
  return `conversation_sync_cursor:${accountId}`;
}
export function getConversationSyncCursor(
  accountId: string,
): ConversationSyncCursor {
  const raw = readSetting(syncCursorKey(accountId));
  if (!raw) return { ...DEFAULT_SYNC_CURSOR };
  try {
    return { ...DEFAULT_SYNC_CURSOR, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SYNC_CURSOR };
  }
}
export function setConversationSyncCursor(
  accountId: string,
  cursor: ConversationSyncCursor,
): void {
  writeSetting(syncCursorKey(accountId), JSON.stringify(cursor));
}

export function updateConversation(conversation: StoredConversation): void {
  db.prepare(
    `UPDATE conversations SET upstream_id=?, current_node_id=?, model=?, gizmo_id=?, title=?, initialized=?, init_json=?, is_private=?, is_branch=?, updated_at=? WHERE id=?`,
  ).run(
    conversation.conversationId,
    conversation.currentNodeId,
    conversation.model,
    conversation.gizmoId ?? null,
    conversation.title,
    conversation.initialized ? 1 : 0,
    conversation.init ? JSON.stringify(conversation.init) : null,
    conversation.private ? 1 : 0,
    conversation.isBranch ? 1 : 0,
    new Date().toISOString(),
    conversation.id,
  );
}

export function setConversationModel(
  id: string,
  model: string,
): StoredConversation | null {
  db.prepare("UPDATE conversations SET model=?, updated_at=? WHERE id=?").run(
    model,
    new Date().toISOString(),
    id,
  );
  return getConversation(id);
}

/** Mirror the official sidebar while preserving Mirror's stable local ids. */
export function syncRemoteConversations(
  items: RemoteConversationSummary[],
  accountId: string,
): void {
  const find = db.prepare(
    "SELECT id FROM conversations WHERE account_id=? AND upstream_id=? AND is_branch=0 ORDER BY created_at LIMIT 1",
  );
  const insert = db.prepare(`INSERT INTO conversations
    (id, account_id, upstream_id, current_node_id, model, gizmo_id, title, initialized, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'auto', ?, ?, 1, ?, ?)`);
  const update =
    db.prepare(`UPDATE conversations SET title=?, gizmo_id=CASE WHEN NOT EXISTS
      (SELECT 1 FROM workbench_threads t JOIN workbench_projects p ON p.id = t.project_id
      WHERE t.conversation_id=conversations.id AND p.upstream_project_id IS NOT NULL)
      THEN COALESCE(?, gizmo_id) ELSE gizmo_id END,
    current_node_id=CASE WHEN NOT EXISTS
      (SELECT 1 FROM messages WHERE conversation_id=conversations.id)
      AND NOT EXISTS (SELECT 1 FROM workbench_threads t JOIN workbench_projects p ON p.id = t.project_id
      WHERE t.conversation_id=conversations.id AND p.upstream_project_id IS NOT NULL)
      THEN COALESCE(?, current_node_id) ELSE current_node_id END,
    updated_at=? WHERE id=?`);
  db.exec("BEGIN");
  try {
    for (const item of items) {
      const row = find.get(accountId, item.id) as { id: string } | undefined;
      if (row)
        update.run(
          item.title,
          item.gizmoId,
          item.currentNodeId,
          item.updateTime,
          row.id,
        );
      else
        insert.run(
          randomUUID(),
          accountId,
          item.id,
          item.currentNodeId ?? "client-created-root",
          item.gizmoId,
          item.title,
          item.createTime,
          item.updateTime,
        );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function textFromRemoteMessage(message: Record<string, unknown>): string {
  const content =
    message.content && typeof message.content === "object"
      ? (message.content as Record<string, unknown>)
      : {};
  const parts = Array.isArray(content.parts) ? content.parts : [];
  return parts
    .filter((part): part is string => typeof part === "string")
    .join("");
}

function remoteEntry(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function visibleRemoteMessage(node: unknown): {
  message: Record<string, unknown>; id: string; role: StoredMessage["role"];
} | undefined {
  const message = remoteEntry(remoteEntry(node)?.message);
  const role = remoteEntry(message?.author)?.role;
  if (!message || typeof message.id !== "string" || (role !== "assistant" && role !== "user")) return;
  if (message.recipient && message.recipient !== "all") return;
  if (remoteEntry(message.metadata)?.is_visually_hidden_from_conversation) return;
  return { message, id: message.id, role };
}

function restoreWorkbenchReceipts(conversationId: string, snapshot: Record<string, unknown>, tip: string): void {
  const mapping = remoteEntry(snapshot.mapping);
  if (!mapping) return;
  const replies = new Map<string, { message: StoredMessage; userId: string }>();
  let reply: StoredMessage | undefined;
  let userId: string | null = null;
  function recordReply() {
    if (reply?.upstreamNodeId && userId) replies.set(reply.upstreamNodeId, { message: reply, userId });
    reply = undefined;
  }
  for (const message of listMessages(conversationId)) {
    if (message.role === "user") {
      recordReply();
      userId = message.upstreamNodeId;
    } else if (message.role === "assistant" && message.upstreamNodeId) {
      reply = message;
    }
  }
  recordReply();
  const seen = new Set<string>();
  let cursor = tip;
  while (replies.size && cursor && Object.hasOwn(mapping, cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    const item = replies.get(cursor);
    if (item) {
      replies.delete(cursor);
      const { message, userId } = item;
      const events = mergeVerifiedWorkbenchReceipts(message.events, workbenchNexusTurnReceipts(snapshot, cursor, userId));
      if (events !== message.events) updateMessage(message.id, message.content, message.status, cursor, events);
    }
    const parent = remoteEntry(mapping[cursor])?.parent;
    cursor = typeof parent === "string" ? parent : "";
  }
}

function hasCompletedRemoteReply(mapping: Record<string, unknown>, tip: string): boolean {
  const seen = new Set<string>();
  let cursor = tip;
  while (Object.hasOwn(mapping, cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    const node = remoteEntry(mapping[cursor]);
    if (!node) return false;
    const visible = visibleRemoteMessage(node);
    if (visible) return visible.role === "assistant" && visible.message.status === "finished_successfully";
    // A completed visible reply can be followed by a hidden, terminal assistant note.
    const message = remoteEntry(node.message);
    if (remoteEntry(message?.author)?.role !== "assistant" ||
      remoteEntry(message?.content)?.content_type !== "text" ||
      remoteEntry(message?.metadata)?.is_visually_hidden_from_conversation !== true ||
      message?.status !== "finished_successfully" || message?.end_turn !== true ||
      message?.recipient !== "all" || typeof node.parent !== "string") return false;
    cursor = node.parent;
  }
  return false;
}

function verifyRestorableWorkbenchHistory(conversationId: string, head: string, snapshot: Record<string, unknown>): void {
  const mapping = remoteEntry(snapshot.mapping);
  const tip = snapshot.current_node;
  if (!mapping || typeof tip !== "string" || !hasCompletedRemoteReply(mapping, tip)) {
    throw projectConflict("The ChatGPT conversation does not have a confirmed final reply");
  }
  const messages = listMessages(conversationId);
  if (!messages.length || messages.some(({ upstreamNodeId, status, attachments }) =>
    !upstreamNodeId || (status !== "done" && status !== "finished_successfully") || attachments?.length)) {
    throw projectConflict("The original Thread contains messages or files whose ownership could not be verified");
  }

  const seen = new Set<string>();
  let remaining = messages.length;
  let reachedHead = false;
  let cursor = tip;
  while (Object.hasOwn(mapping, cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor === head) reachedHead = true;
    const entry = remoteEntry(mapping[cursor]);
    const message = visibleRemoteMessage(entry);
    const prior = messages[remaining - 1];
    if (reachedHead && message && prior?.upstreamNodeId === message.id && prior.role === message.role) remaining--;
    if (reachedHead && remaining === 0) return;
    if (typeof entry?.parent !== "string") break;
    cursor = entry.parent;
  }
  throw projectConflict("The original Thread no longer matches this ChatGPT conversation branch");
}

export function restoreVerifiedWorkbenchThreads(
  accountId: string,
  verifiedProject: WorkbenchProject,
  evidence: Array<{ upstreamConversationId: string; snapshot: Record<string, unknown> }>,
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const project = getWorkbenchProject(accountId, verifiedProject.id);
    if (!project?.upstreamProjectId || project.upstreamProjectId !== verifiedProject.upstreamProjectId ||
      project.requireProjectOnlyMemory !== verifiedProject.requireProjectOnlyMemory) {
      throw projectConflict("The Workbench Project settings changed. Reload and try again.");
    }
    const find = db.prepare(`
      SELECT t.id, t.title, t.mode, t.project_id AS projectId, c.id AS conversationId,
        c.current_node_id AS head, c.account_id AS accountId, c.updated_at AS updatedAt
      FROM workbench_threads t JOIN conversations c ON c.id=t.conversation_id
      JOIN workbench_projects p ON p.id=t.project_id AND p.account_id=c.account_id
      WHERE c.upstream_id=? AND c.is_private=0 AND c.is_branch=0
        AND (p.account_id=? OR (p.account_id='default' AND p.upstream_project_id IS NULL))
      LIMIT 2`);
    const moveConversation = db.prepare("UPDATE conversations SET account_id=?, gizmo_id=? WHERE id=? AND account_id='default'");
    const moveThread = db.prepare("UPDATE workbench_threads SET project_id=?, verified_project_id=? WHERE id=?");
    const moveTranscript = db.prepare("UPDATE openai_transcripts SET account_id=? WHERE conversation_id=? AND account_id='default'");
    const result = evidence.map(({ upstreamConversationId, snapshot }) => {
      const matches = find.all(upstreamConversationId, accountId) as Array<{
        id: string; title: string; mode: WorkbenchThreadMode; projectId: string; conversationId: string;
        head: string; accountId: string; updatedAt: string;
      }>;
      if (matches.length !== 1) throw projectConflict("Choose a conversation with exactly one original Workbench Thread");
      const thread = matches[0];
      if (thread.accountId === "default") {
        verifyRestorableWorkbenchHistory(thread.conversationId, thread.head, snapshot);
        moveConversation.run(accountId, project.upstreamProjectId, thread.conversationId);
        moveThread.run(project.id, project.upstreamProjectId, thread.id);
        moveTranscript.run(accountId, thread.conversationId);
      } else if (thread.projectId !== project.id) {
        throw projectConflict("This conversation already belongs to another Workbench Project");
      }
      return {
        id: thread.id, title: thread.title, mode: thread.mode, updatedAt: thread.updatedAt, upstreamConversationId,
        needsSync: snapshot.current_node !== thread.head,
      };
    });
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

type RemoteConversationProject = { id: string | null; attachConversationId?: string; allowHistory?: boolean };

export function appendRemoteConversation(
  conversation: StoredConversation,
  snapshot: Record<string, unknown>,
  project?: RemoteConversationProject,
): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    const imported = writeRemoteConversation(conversation, snapshot, project);
    db.exec("COMMIT");
    return imported;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function writeRemoteConversation(
  conversation: StoredConversation,
  snapshot: Record<string, unknown>,
  project?: RemoteConversationProject,
): number {
  const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });
  const mapping = remoteEntry(snapshot.mapping);
  const tip = snapshot.current_node;
  if (!mapping || typeof tip !== "string" || !tip) {
    throw conflict("ChatGPT has not returned a complete conversation snapshot");
  }
  const attachmentId = project?.attachConversationId;
  let anchor = conversation.currentNodeId;
  if (attachmentId) {
    const seen = new Set<string>();
    let cursor = tip;
    while (Object.hasOwn(mapping, cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      const node = remoteEntry(mapping[cursor]);
      if (!node) break;
      if (!project.allowHistory && visibleRemoteMessage(node)) {
        throw conflict("ChatGPT did not initialize an empty Project conversation. Link the intended chat from ChatGPT.");
      }
      if (node.parent === null) {
        if (visibleRemoteMessage(node)) break;
        anchor = cursor;
        break;
      }
      if (typeof node.parent !== "string" || !node.parent) break;
      cursor = node.parent;
    }
    if (remoteEntry(mapping[anchor])?.parent !== null) throw conflict("ChatGPT has not returned the full conversation branch");
  }
  const changed = tip !== anchor;

  const chain: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  let cursor = tip;
  while (cursor !== anchor) {
    const node = Object.hasOwn(mapping, cursor) && remoteEntry(mapping[cursor]);
    if (!node || visited.has(cursor) || typeof node.parent !== "string") {
      throw conflict("The ChatGPT conversation is on a different branch");
    }
    visited.add(cursor);
    chain.push(node);
    cursor = node.parent;
  }
  if (changed && !hasCompletedRemoteReply(mapping, tip)) {
    throw conflict("The latest ChatGPT reply is not confirmed complete yet");
  }

  const visibleChain: Array<NonNullable<ReturnType<typeof visibleRemoteMessage>> & {
    events: NormalizedConversationEvent[];
  }> = [];
  let turn: WorkbenchNexusMessageNode[] = [];
  let finalReply: typeof visibleChain[number] | undefined;
  let finalReplyIndex = 0;
  function finishTurn() {
    if (finalReply) finalReply.events = workbenchNexusReceipts(turn.slice(0, finalReplyIndex));
    turn = [];
    finalReply = undefined;
  }
  for (const node of chain.reverse()) {
    const visible = visibleRemoteMessage(node);
    if (visible?.role === "user") finishTurn();
    const raw = remoteEntry(node.message);
    if (raw) turn.push({ message: raw, parent: node.parent });
    if (!visible) continue;

    const item = { ...visible, events: [] };
    visibleChain.push(item);
    if (visible.role === "assistant") {
      finalReply = item;
      finalReplyIndex = turn.length;
    }
  }
  finishTurn();

  if (attachmentId) {
    const duplicate = db.prepare(`
      SELECT 1 FROM conversations c JOIN workbench_threads t ON t.conversation_id = c.id
      WHERE c.account_id = ? AND c.upstream_id = ? AND c.id <> ? LIMIT 1
    `).get(conversation.accountId, attachmentId, conversation.id);
    if (duplicate) throw conflict("That ChatGPT conversation is already linked to another Thread");
    const result = db.prepare(`
      UPDATE conversations SET upstream_id = ?, current_node_id = ?, gizmo_id = ?, updated_at = ?
      WHERE id = ? AND account_id = ? AND upstream_id IS NULL AND current_node_id = ?
    `).run(attachmentId, tip, project.id, new Date().toISOString(), conversation.id,
      conversation.accountId, conversation.currentNodeId);
    if (result.changes !== 1) throw conflict("The local conversation changed during synchronization");
  } else if (changed) {
    const result = db.prepare(`
      UPDATE conversations SET current_node_id = ?, gizmo_id = COALESCE(?, gizmo_id), updated_at = ?
      WHERE id = ? AND account_id = ? AND upstream_id = ? AND current_node_id = ?
    `).run(tip, project?.id ?? null, new Date().toISOString(), conversation.id, conversation.accountId,
      conversation.conversationId ?? "", conversation.currentNodeId);
    if (result.changes !== 1) throw conflict("The local conversation changed during synchronization");
  } else {
    const current = getConversation(conversation.id);
    if (current?.currentNodeId !== tip || current.accountId !== conversation.accountId ||
      current.conversationId !== conversation.conversationId) throw conflict("The local conversation changed during synchronization");
    if (project && current.gizmoId !== project.id) {
      db.prepare("UPDATE conversations SET gizmo_id = ? WHERE id = ?").run(project.id, current.id);
    }
  }

  const existing = new Set(listMessages(conversation.id).map(({ upstreamNodeId }) => upstreamNodeId));
  let imported = 0;
  for (const { message, id, role, events } of visibleChain) {
    if (existing.has(id)) continue;
    addMessage({
      conversationId: conversation.id, upstreamNodeId: id, role,
      content: textFromRemoteMessage(message),
      status: message.status === "finished_successfully" || role === "user" ? "done" : "interrupted",
      events,
    });
    existing.add(id);
    imported++;
  }
  if (imported && getOpenAiTranscript(conversation.id)) {
    const transcript = [
      ...getInstructions(conversation.id),
      ...listMessages(conversation.id).map(({ role, content }) => ({ role, content })),
    ];
    saveOpenAiTranscript(conversation.id, conversation.accountId, fingerprintValue(transcript));
  }
  if (project) setWorkbenchVerifiedProject(conversation.id, project.id);
  restoreWorkbenchReceipts(conversation.id, snapshot, tip);
  return imported;
}

export function importRemoteConversation(
  localId: string,
  raw: Record<string, unknown>,
): StoredConversation | null {
  const conversation = getConversation(localId);
  if (!conversation) return null;
  const mapping =
    raw.mapping && typeof raw.mapping === "object"
      ? (raw.mapping as Record<string, unknown>)
      : {};
  const current =
    typeof raw.current_node === "string"
      ? raw.current_node
      : conversation.currentNodeId;
  const chain: Array<Record<string, unknown>> = [];
  let cursor: string | null = current;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node: unknown = mapping[cursor];
    if (!node || typeof node !== "object") break;
    chain.push(node as Record<string, unknown>);
    cursor =
      typeof (node as Record<string, unknown>).parent === "string"
        ? String((node as Record<string, unknown>).parent)
        : null;
  }
  chain.reverse();
  const existing = new Set(
    listMessages(localId)
      .map((message) => message.upstreamNodeId)
      .filter(Boolean),
  );
  for (const node of chain) {
    const message =
      node.message && typeof node.message === "object"
        ? (node.message as Record<string, unknown>)
        : null;
    if (!message || typeof message.id !== "string" || existing.has(message.id))
      continue;
    const author =
      message.author && typeof message.author === "object"
        ? (message.author as Record<string, unknown>)
        : {};
    const role = author.role;
    if (role !== "user" && role !== "assistant") continue;
    addMessage({
      conversationId: localId,
      upstreamNodeId: message.id,
      role,
      content: textFromRemoteMessage(message),
      status: String(message.status ?? "done"),
      events: [],
    });
    existing.add(message.id);
  }
  conversation.currentNodeId = current;
  conversation.model =
    typeof raw.default_model_slug === "string"
      ? raw.default_model_slug
      : conversation.model;
  conversation.gizmoId =
    typeof raw.gizmo_id === "string" ? raw.gizmo_id : conversation.gizmoId;
  conversation.title =
    typeof raw.title === "string" ? raw.title : conversation.title;
  updateConversation(conversation);
  return getConversation(localId);
}

export interface StoredMessage {
  id: string;
  conversationId: string;
  upstreamNodeId: string | null;
  role: "user" | "assistant";
  content: string;
  status: string;
  events: NormalizedConversationEvent[];
  attachments?: UploadedFile[];
  createdAt: string;
}

export function addMessage(
  input: Omit<StoredMessage, "id" | "createdAt"> & { id?: string },
): StoredMessage {
  const message: StoredMessage = {
    ...input,
    id: input.id ?? randomUUID(),
    createdAt: new Date().toISOString(),
  };
  db.prepare(
    `INSERT INTO messages(id, conversation_id, upstream_node_id, role, content, status, events_json, attachments_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    message.id,
    message.conversationId,
    message.upstreamNodeId,
    message.role,
    message.content,
    message.status,
    JSON.stringify(message.events),
    JSON.stringify(message.attachments ?? []),
    message.createdAt,
  );
  return message;
}

export function updateMessage(
  id: string,
  content: string,
  status: string,
  upstreamNodeId: string | null,
  events: NormalizedConversationEvent[],
): void {
  db.prepare(
    "UPDATE messages SET content=?, status=?, upstream_node_id=?, events_json=? WHERE id=?",
  ).run(content, status, upstreamNodeId, JSON.stringify(events), id);
}

export function listMessages(conversationId: string): StoredMessage[] {
  const rows = db
    .prepare(
      "SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid",
    )
    .all(conversationId) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    conversationId: String(row.conversation_id),
    upstreamNodeId: row.upstream_node_id ? String(row.upstream_node_id) : null,
    role: row.role as StoredMessage["role"],
    content: String(row.content),
    status: String(row.status),
    events: JSON.parse(String(row.events_json)),
    attachments: JSON.parse(String(row.attachments_json)),
    createdAt: String(row.created_at),
  }));
}

export function readRecentTaskQueryReceipts(conversationId: string) {
  const replies = db.prepare(`SELECT events_json AS eventsJson, created_at AS recordedAt FROM messages
    WHERE conversation_id = ? AND role = 'assistant' AND upstream_node_id IS NOT NULL
      AND status IN ('done', 'finished_successfully') AND events_json <> '[]'
    ORDER BY created_at DESC, rowid DESC LIMIT 100`).all(conversationId) as Array<{ eventsJson: string; recordedAt: string }>;
  const latest = new Map<string, { nodeId: string; taskId: string; resultId: string; recordedAt: string }>();
  for (const reply of replies) {
    let events: unknown;
    try { events = JSON.parse(reply.eventsJson); }
    catch { continue; }
    if (!Array.isArray(events)) continue;
    for (const { tool, action, nodeId, taskId, resultId } of readWorkbenchNexusReceipts(events).reverse()) {
      if (tool !== "task_manage" || action !== "get" || !nodeId || !taskId) continue;
      const key = `${nodeId}/${taskId}`;
      if (!latest.has(key)) latest.set(key, { nodeId, taskId, resultId, recordedAt: reply.recordedAt });
    }
  }
  return [...latest.values()];
}

export function saveFile(file: UploadedFile, accountId = "default"): void {
  db.prepare(
    `INSERT INTO files(id, account_id, metadata_json, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json`,
  ).run(file.fileId, accountId, JSON.stringify(file), new Date().toISOString());
}

export function ownsFile(fileId: string, accountId: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM files WHERE id=? AND account_id=?")
      .get(fileId, accountId),
  );
}

export function ownsUpstreamConversation(
  upstreamId: string,
  accountId: string,
): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM conversations WHERE upstream_id=? AND account_id=?",
      )
      .get(upstreamId, accountId),
  );
}

export function deleteConversation(id: string): void {
  db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
}

export function branchConversation(
  sourceId: string,
  currentNodeId: string,
  title = "Branched chat",
  throughMessageId?: string,
): StoredConversation | null {
  const source = getConversation(sourceId);
  if (!source) return null;
  const branch = createConversation({
    model: source.model,
    gizmoId: source.gizmoId,
    private: source.private,
    title,
    accountId: source.accountId,
  });
  branch.conversationId = source.conversationId;
  branch.currentNodeId = currentNodeId;
  branch.initialized = source.initialized;
  branch.init = source.init;
  branch.isBranch = true;
  updateConversation(branch);
  if (throughMessageId) {
    for (const message of listMessages(sourceId)) {
      addMessage({ ...message, id: undefined, conversationId: branch.id });
      if (message.id === throughMessageId) break;
    }
  }
  const instructions = getInstructions(sourceId);
  saveInstructions(branch.id, instructions);
  saveOpenAiContext(branch.id, fingerprintValue(instructions));
  saveOpenAiTranscript(branch.id, source.accountId, fingerprintValue([
    ...instructions, ...listMessages(branch.id).map(({ role, content }) => ({ role, content })),
  ]));
  return getConversation(branch.id);
}

export function fingerprintValue(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function saveOpenAiContext(
  conversationId: string,
  instructionsHash: string,
): void {
  db.prepare(
    `INSERT INTO openai_contexts(conversation_id, instructions_hash, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET instructions_hash=excluded.instructions_hash, updated_at=excluded.updated_at`,
  ).run(conversationId, instructionsHash, new Date().toISOString());
}

export function getOpenAiContext(conversationId: string): string | null {
  const row = db
    .prepare(
      "SELECT instructions_hash FROM openai_contexts WHERE conversation_id = ?",
    )
    .get(conversationId) as { instructions_hash: string } | undefined;
  return row?.instructions_hash ?? null;
}

/**
 * Fingerprint of "the full transcript this conversation's caller would
 * resend next time" (everything they sent this turn, including our own
 * reply, since a resent history necessarily echoes back what we returned).
 * Two things read this:
 *  - findConversationByTranscript: a caller with no metadata.conversation_id
 *    at all (a plain OpenAI-only client that manages its own history, e.g. a
 *    browser extension's "custom API" mode) gets matched back to the same
 *    Mirror conversation purely by recognizing its resent history, instead
 *    of spawning a brand-new upstream ChatGPT thread on every message.
 *  - the explicit metadata.conversation_id path compares the caller's
 *    freshly resent prior transcript against this to detect that they
 *    edited an earlier turn (e.g. in the Playground) rather than merely
 *    appending one - see rebaseConversationUpstream/replaceMessages below.
 */
export function saveOpenAiTranscript(
  conversationId: string,
  accountId: string,
  transcriptHash: string,
): void {
  db.prepare(
    `INSERT INTO openai_transcripts(conversation_id, account_id, transcript_hash, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET transcript_hash=excluded.transcript_hash, updated_at=excluded.updated_at`,
  ).run(conversationId, accountId, transcriptHash, new Date().toISOString());
}

export function getOpenAiTranscript(conversationId: string): string | null {
  const row = db
    .prepare(
      "SELECT transcript_hash FROM openai_transcripts WHERE conversation_id = ?",
    )
    .get(conversationId) as { transcript_hash: string } | undefined;
  return row?.transcript_hash ?? null;
}

export function findConversationByTranscript(
  accountId: string,
  transcriptHash: string,
): StoredConversation | null {
  const row = db
    .prepare(
      `SELECT conversation_id FROM openai_transcripts
       WHERE account_id = ? AND transcript_hash = ? ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(accountId, transcriptHash) as { conversation_id: string } | undefined;
  return row ? getConversation(row.conversation_id) : null;
}

/**
 * Rebases a conversation inside its existing upstream ChatGPT thread while
 * keeping its Mirror id intact. ChatGPT does not expose an operation for
 * overwriting an already-generated assistant node, but its conversation
 * graph can accept a new branch under the same conversation_id. For a user
 * edit, currentNodeId is the real message immediately before the edited user
 * turn, so the replacement is sent as a normal user bubble rather than a
 * flattened transcript. Other rebase callers may explicitly choose root.
 */
export function rebaseConversationUpstream(
  id: string,
  overrides: {
    model?: string;
    gizmoId?: string | null;
    private?: boolean;
    currentNodeId?: string;
  } = {},
): void {
  const existing = getConversation(id);
  if (!existing) return;
  db.prepare(
    `UPDATE conversations SET current_node_id=?,
     model=?, gizmo_id=?, is_private=?, updated_at=? WHERE id=?`,
  ).run(
    overrides.currentNodeId ?? "client-created-root",
    overrides.model && overrides.model !== "auto" ? overrides.model : existing.model,
    overrides.gizmoId !== undefined ? overrides.gizmoId : (existing.gizmoId ?? null),
    (overrides.private !== undefined ? overrides.private : Boolean(existing.private)) ? 1 : 0,
    new Date().toISOString(),
    id,
  );
}

/** Replaces a conversation's locally stored message history wholesale (used
 * alongside rebaseConversationUpstream when a caller's edited transcript
 * becomes the new ground truth). Replayed prefix messages generally have no
 * real upstream node id because they were not sent as individual turns. The
 * fresh user/assistant pair can retain the ids, status and structured events
 * runChat observed for the real synthetic-context turn. */
export function replaceMessages(
  conversationId: string,
  entries: Array<{
    id?: string;
    upstreamNodeId?: string | null;
    role: "user" | "assistant";
    content: string;
    status?: string;
    events?: NormalizedConversationEvent[];
    attachments?: UploadedFile[];
  }>,
): void {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(
      conversationId,
    );
    for (const entry of entries) {
      addMessage({
        id: entry.id,
        conversationId,
        upstreamNodeId: entry.upstreamNodeId ?? null,
        role: entry.role,
        content: entry.content,
        status: entry.status ?? "done",
        events: entry.events ?? [],
        attachments: entry.attachments,
      });
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function saveInstructions(id: string, messages: Array<{role: string; content: string}>): void {
  db.prepare("INSERT INTO conversation_instructions VALUES (?, ?) ON CONFLICT(conversation_id) DO UPDATE SET messages_json=excluded.messages_json").run(id, JSON.stringify(messages.filter(m => m.role === "system" || m.role === "developer")));
}
export function getInstructions(id: string): Array<{role: string; content: string}> {
  const row = db.prepare("SELECT messages_json FROM conversation_instructions WHERE conversation_id=?").get(id) as {messages_json: string} | undefined;
  return row ? JSON.parse(row.messages_json) : [];
}

/** Search only local history owned by this account; never initiates upstream sync. */
export function searchConversations(accountId: string, query: string): StoredConversation[] {
  const rows = db.prepare(`SELECT c.* FROM conversations c WHERE account_id = ? AND
    (instr(lower(title), lower(?)) > 0 OR EXISTS
      (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND instr(lower(m.content), lower(?)) > 0))
    ORDER BY updated_at DESC LIMIT 100`).all(accountId, query, query) as Record<string, unknown>[];
  return rows.map(mapConversation);
}

export function relatedConversations(accountId: string, upstreamId: string): StoredConversation[] {
  return (db.prepare("SELECT * FROM conversations WHERE account_id = ? AND upstream_id = ? ORDER BY updated_at DESC")
    .all(accountId, upstreamId) as Record<string, unknown>[]).map(mapConversation);
}
