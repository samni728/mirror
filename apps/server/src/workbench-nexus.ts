import { z } from "zod";

const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const responseLimit = 2 * 1024 * 1024;
const timeoutMs = 15_000;

const contextResult = z.object({
  structuredContent: z.object({
    nodes: z.array(z.object({
      name: z.string().transform(name => name.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 120)).pipe(z.string().min(1)),
      online: z.boolean(),
    })).max(500),
  }),
});

export type NexusTaskAuthorization = "device_access" | "connection";
export const nexusWatchdogState = z.enum(["running", "stalled", "blocked", "completed", "idle", "unknown"]);
const watchdogEnvelope = z.object({
  node_id: z.string(),
  observed_at: z.string().datetime(),
  coverage: z.enum(["read", "offline"]),
  tasks: z.array(z.object({
    task_id: z.string().regex(/^tsk_[a-f0-9]{16}$/),
    task_updated_at: z.string().datetime(),
    state: nexusWatchdogState,
    reason: z.string().max(600),
  })).max(100),
}).refine(({ coverage, tasks }) => coverage !== "offline" || tasks.length === 0);
type WatchdogEnvelope = z.infer<typeof watchdogEnvelope>;

function readWatchdogEnvelope(result: Record<string, unknown>, nodeId: string) {
  const parsed = watchdogEnvelope.safeParse(object(result._meta)["nexusdock/watchdog"]);
  if (parsed.success && parsed.data.node_id === nodeId) return parsed.data;
}

export class NexusDockStatusError extends Error {
  constructor(message: string, readonly authorization?: NexusTaskAuthorization, readonly offlineNodeId?: string) {
    super(message);
  }
}

export interface NexusConnection {
  url: URL;
  token: string;
}

export function parseNexusEndpoint(endpoint: string): URL | null {
  if (endpoint.length > 2048 || /[?#\\\s]/.test(endpoint)) return null;
  const url = URL.parse(endpoint);
  if (!url || url.protocol !== "https:" || url.username || url.password) return null;
  return url;
}

export function parseNexusConnection(endpoint: string, token: string): NexusConnection | null {
  if (!/^[A-Za-z0-9._~+/-]+={0,2}$/.test(token) || token.length > 4096) return null;
  const url = parseNexusEndpoint(endpoint);
  return url ? { url, token } : null;
}

function connectionConfig(): { url: URL; token: string } | null {
  if (process.env.MIRROR_WORKBENCH_ONLY !== "1") return null;
  const endpoint = process.env.MIRROR_NEXUSDOCK_MCP_URL?.trim() ?? "";
  const token = process.env.MIRROR_NEXUSDOCK_MCP_TOKEN?.trim() ?? "";
  return parseNexusConnection(endpoint, token);
}

export function workbenchNexusEnabled(): boolean {
  return connectionConfig() !== null;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function malformedResponse(): NexusDockStatusError {
  return new NexusDockStatusError("NexusDock 返回了无效的 MCP 响应");
}

function parsedReply(text: string): Record<string, unknown> {
  try {
    return object(JSON.parse(text));
  } catch {
    throw malformedResponse();
  }
}

async function readRpcReply(response: Response, id: number): Promise<Record<string, unknown>> {
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const isEventStream = type === "text/event-stream";
  if ((type !== "application/json" && !isEventStream) || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw malformedResponse();
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const eventBoundary = /\r\n\r\n|\n\n|\r\r/;
  let receivedBytes = 0;
  let pending = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      receivedBytes += chunk.value.byteLength;
      if (receivedBytes > responseLimit) throw malformedResponse();
      pending += decoder.decode(chunk.value, { stream: true });
      if (!isEventStream) continue;

      let boundary: RegExpExecArray | null;
      while ((boundary = eventBoundary.exec(pending))) {
        const event = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r\n|\n|\r/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).replace(/^ /, "")).join("\n");
        if (!data) continue;
        const message = parsedReply(data);
        if (message.id === id && !("method" in message)) return message;
      }
    }
    if (!isEventStream) return parsedReply(pending + decoder.decode());
    throw malformedResponse();
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function requestError(data: unknown, message: unknown): NexusDockStatusError {
  const prefix = typeof message === "string" ? message.slice(0, 40).split(":", 1)[0] : undefined;
  const code = object(data).code ?? prefix;
  if (code === "MCP_STEP_UP_REQUIRED" || code === "MFA_ENROLLMENT_REQUIRED") {
    return new NexusDockStatusError("NexusDock 连接需要在 NexusDock 中完成二次授权", "connection");
  }
  if (code === "MCP_SCOPE_DENIED") {
    return new NexusDockStatusError("NexusDock 当前连接缺少读取权限", "device_access");
  }
  if (code === "FOLLOW_LINK_REQUIRED" || code === "FOLLOW_CHANGED") {
    return new NexusDockStatusError("NexusDock 未核实任务原对话的项目绑定");
  }
  if (code === "FOLLOW_TASK_UNVERIFIED" || code === "FOLLOW_COORDINATION_REQUIRED") {
    return new NexusDockStatusError("NexusDock 未核实官方任务或共享调度对话");
  }
  return new NexusDockStatusError("NexusDock 未返回设备状态");
}

const coreFollowTask = z.object({
  project_id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  node_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/),
  task_id: z.string().regex(/^tsk_[a-f0-9]{16}$/),
}).strict();
const coreFollowSelection = z.object({
  coordination_url: z.string().regex(/^https:\/\/chatgpt\.com\/g\/g-p-[a-f0-9]{32}\/c\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/).optional(),
  tasks: z.array(coreFollowTask.extend({ enabled: z.boolean(), executor_check_at: z.string().datetime().optional() })).max(32),
}).strict();
export type CoreFollowTask = z.infer<typeof coreFollowTask>;
export type CoreFollowQuery = CoreFollowTask & { task_updated_at?: string };
export const coreFollowTaskKey = ({ project_id, node_id, task_id }: CoreFollowTask) => `${project_id}/${node_id}/${task_id}`;

type NexusTool = { name: "agentdock_context"; arguments: Record<string, never> } |
  { name: "authorize_connection"; arguments: { authorization_url: string } } |
  { name: "task_manage"; arguments: { action: "get"; node_id: string; task_id: string } } |
  { name: "task_manage"; arguments: { action: "list"; node_id: string; limit: number; status?: "active" | "blocked" } } |
  { name: "project_follow_selection"; arguments: { tasks: CoreFollowQuery[]; enabled?: boolean } };

async function withNexusToolSession<T>(config: NexusConnection, duration: number,
  run: (call: (tool: NexusTool) => Promise<Record<string, unknown>>) => Promise<T>, callerSignal?: AbortSignal) {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${config.token}`,
    "content-type": "application/json",
  });
  const timeout = AbortSignal.timeout(duration);
  const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout;
  const post = (message: Record<string, unknown>) => fetch(config.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    redirect: "error",
    signal,
  });
  async function request(id: number, method: string, params: Record<string, unknown>) {
    const response = await post({ id, method, params });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) {
        throw new NexusDockStatusError("NexusDock 拒绝当前连接的授权", "connection");
      }
      throw new NexusDockStatusError("NexusDock 请求失败");
    }
    const reply = await readRpcReply(response, id);
    if (reply.jsonrpc !== "2.0" || reply.id !== id) throw malformedResponse();
    if ("error" in reply) {
      const rpcError = object(reply.error);
      throw requestError(rpcError.data, rpcError.message);
    }
    return { result: object(reply.result), sessionId: response.headers.get("mcp-session-id") };
  }
  try {
    const { result: initialized, sessionId } = await request(1, "initialize", {
      protocolVersion: supportedVersions[0],
      capabilities: {},
      clientInfo: { name: "mirror-workbench", version: "0.1.0" },
    });
    const version = initialized.protocolVersion;
    if (typeof version !== "string" || !supportedVersions.includes(version) || !("tools" in object(initialized.capabilities))) {
      throw malformedResponse();
    }
    headers.set("mcp-protocol-version", version);
    if (sessionId) headers.set("mcp-session-id", sessionId);

    const notice = await post({ method: "notifications/initialized" });
    void notice.body?.cancel().catch(() => {});
    if (notice.status !== 202) throw new NexusDockStatusError("NexusDock 无法建立 MCP 会话");

    let nextId = 2;
    return await run(async (call) => {
      const { result } = await request(nextId++, "tools/call", call);
      if (result.isError) {
        const firstContent = Array.isArray(result.content) ? object(result.content[0]) : {};
        const error = requestError(result.structuredContent, firstContent.text);
        if (!error.authorization && call.name === "task_manage" &&
            readWatchdogEnvelope(result, call.arguments.node_id)?.coverage === "offline") {
          throw new NexusDockStatusError("NexusDock 确认设备离线", undefined, call.arguments.node_id);
        }
        throw error;
      }
      return result;
    });
  } catch (error) {
    if (error instanceof NexusDockStatusError) throw error;
    if (signal.aborted) throw new NexusDockStatusError("NexusDock 状态检查超时");
    throw new NexusDockStatusError("无法连接 NexusDock");
  }
}

function callNexusTool(config: NexusConnection, call: NexusTool, signal?: AbortSignal) {
  return withNexusToolSession(config, call.name === "project_follow_selection" ? 27_000 : timeoutMs,
    (invoke) => invoke(call), signal);
}

export type NexusInventoryPages = {
  pages: unknown[]; limited: boolean; authorization?: NexusTaskAuthorization;
  offline?: boolean; watchdog?: WatchdogEnvelope[];
};

export function readNexusTaskInventories(config: NexusConnection, nodes: string[], signal?: AbortSignal) {
  return withNexusToolSession(config, 120_000, async (invoke) => {
    const results = new Map<string, NexusInventoryPages>();
    async function readNode(node_id: string) {
      const list = (status?: "active" | "blocked") => invoke({ name: "task_manage", arguments: {
        action: "list", node_id, limit: 100, ...(status && { status }),
      } });
      let recent: Awaited<ReturnType<typeof list>>;
      try { recent = await list(); }
      catch (error) {
        const failure = error instanceof NexusDockStatusError ? error : undefined;
        results.set(node_id, { pages: [], limited: false, authorization: failure?.authorization,
          offline: failure?.offlineNodeId === node_id });
        return;
      }
      const limited = object(recent.structuredContent).count === 100;
      const replies = [recent];
      if (limited) {
        const active = await Promise.allSettled([list("active"), list("blocked")]);
        replies.push(...active.flatMap((page) => page.status === "fulfilled" ? [page.value] : []));
      }
      const watchdog = replies.flatMap((reply) => {
        const envelope = readWatchdogEnvelope(reply, node_id);
        return envelope?.coverage === "read" ? [envelope] : [];
      });
      results.set(node_id, { pages: replies.map((reply) => reply.structuredContent), limited, watchdog });
    }
    for (let index = 0; index < nodes.length && !signal?.aborted; index += 4) {
      await Promise.allSettled(nodes.slice(index, index + 4).map(readNode));
    }
    return results;
  }, signal);
}

export async function readNexusDockStatus(): Promise<{ checkedAt: string; nodes: Array<{ name: string; online: boolean }> }> {
  const config = connectionConfig();
  if (!config) throw new NexusDockStatusError("NexusDock 工作台连接未配置");
  const parsed = contextResult.safeParse(await callNexusTool(config, { name: "agentdock_context", arguments: {} }));
  if (!parsed.success) throw malformedResponse();
  return { checkedAt: new Date().toISOString(), nodes: parsed.data.structuredContent.nodes };
}

export async function readOfficialNexusTask(config: NexusConnection, nodeId: string, taskId: string, signal?: AbortSignal): Promise<unknown> {
  const result = await callNexusTool(config, { name: "task_manage", arguments: { action: "get", node_id: nodeId, task_id: taskId } }, signal);
  return result.structuredContent;
}

export async function readOrSetCoreFollow(config: NexusConnection, tasks: CoreFollowQuery[], enabled?: boolean) {
  const result = await callNexusTool(config, { name: "project_follow_selection", arguments: { tasks, enabled } });
  const parsed = coreFollowSelection.safeParse(result.structuredContent);
  const expected = new Map(tasks.map((task) => [coreFollowTaskKey(task), task]));
  if (!parsed.success || parsed.data.tasks.length !== expected.size) throw malformedResponse();
  for (const task of parsed.data.tasks) {
    const key = coreFollowTaskKey(task);
    const query = expected.get(key);
    if (!query || (enabled !== undefined && task.enabled !== enabled) ||
      (task.executor_check_at && (!query.task_updated_at || !task.enabled))) throw malformedResponse();
    expected.delete(key);
  }
  return parsed.data;
}

export async function redeemNexusDeviceAccess(config: NexusConnection, authorizationUrl: string): Promise<void> {
  const result = await callNexusTool(config, { name: "authorize_connection", arguments: { authorization_url: authorizationUrl } });
  if (object(result.structuredContent).ok !== true) throw malformedResponse();
}
