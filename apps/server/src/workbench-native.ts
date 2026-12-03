import type { NormalizedConversationEvent } from "@mirror/protocol";

const toolBridge = "api_tool.call_tool";
const receiptStatus = "workbench_nexus_verified";
const nexusReceiptResource = /^\/(nexusdock|asdk_app_[a-f0-9]{32})\/(link_[a-f0-9]{32}\/(agentdock_context|task_manage))$/i;
const nexusSessionObservation = /^\/(nexusdock|asdk_app_[a-f0-9]{32})\/(link_[a-f0-9]{32}\/session_observe)$/i;
const chatGptLink = /(?:https?:)?\/\/(?:www\.)?chatgpt\.com(?::\d+)?\/[^\s<>()\[\]"']*/gi;
const nativeAppPath = /^\/apps\/(?:nexusdock|asdk_app_[a-f0-9]{32})(?:\/|$)/i;

function neutralizeAppLink(link: string): string {
  try {
    const url = new URL(link.startsWith("//") ? "https:" + link : link);
    if (nativeAppPath.test(decodeURIComponent(url.pathname))) return "[ChatGPT App link]";
  } catch {
    // Malformed text does not identify a ChatGPT App.
  }
  return link;
}

export function workbenchNexusPrompt(prompt: string, selected: boolean): string {
  const neutral = prompt.replace(/@nexusdock\b/gi, (mention) => "＠" + mention.slice(1))
    .replace(chatGptLink, neutralizeAppLink);
  return selected ? "@nexusdock " + neutral : neutral;
}

type NativeReceiptTool = "agentdock_context" | "task_manage";

export const followReportedOutcomes = ["running", "waiting_approval", "awaiting_review", "blocked", "executor_unknown", "no_change"] as const;

function isNativeReceiptTool(name: unknown): name is NativeReceiptTool {
  return name === "agentdock_context" || name === "task_manage";
}

export interface NativeReceipt {
  tool: NativeReceiptTool;
  callId: string;
  resultId: string;
  taskId?: string;
  nodeId?: string;
  action?: string;
  readOnlyTurn?: true;
  report?: { outcome: (typeof followReportedOutcomes)[number]; nexusProject: string };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  return value as Record<string, unknown>;
}

function toolPayload(value: unknown): Record<string, unknown> | undefined {
  try {
    return record(typeof value === "string" ? JSON.parse(value) : value);
  } catch {
    return undefined;
  }
}

function officialReference(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value) ? value : undefined;
}

function taskReference(value: unknown): Pick<NativeReceipt, "nodeId" | "taskId" | "action"> {
  const args = record(value);
  const nodeId = officialReference(args?.node_id);
  const taskId = officialReference(args?.task_id);
  const action = officialReference(args?.action);
  return nodeId && taskId ? { nodeId, taskId, ...(action ? { action } : {}) } : {};
}

export interface WorkbenchNexusMessageNode {
  message: Record<string, unknown>;
  parent?: unknown;
}

export function workbenchNexusReceipts(nodes: WorkbenchNexusMessageNode[]): NormalizedConversationEvent[] {
  if (nodes.at(-1)?.message.status !== "finished_successfully") return [];
  if (record(nodes[0]?.message.author)?.role !== "user") return [];

  const receipts: NormalizedConversationEvent[] = [];
  const calls = new Map<string, Array<Omit<NativeReceipt, "tool" | "resultId">>>();
  for (const { message, parent } of nodes) {
    if (typeof message.id !== "string" || !message.id || message.status !== "finished_successfully") continue;
    const author = record(message.author);
    const metadata = record(message.metadata);
    const turn = metadata?.turn_id;
    if (typeof turn !== "string" || !turn) continue;

    if (author?.role === "assistant" && message.recipient === toolBridge) {
      const code = record(message.content);
      const structured = toolPayload(metadata?.connector_tool_payload);
      const textual = code?.content_type === "code" ? toolPayload(code.text) : undefined;
      const path = structured?.path ?? textual?.path;
      if (typeof path !== "string" || !nexusReceiptResource.test(path)) continue;
      const key = turn + path.toLowerCase();
      const pending = calls.get(key) ?? [];
      const ref = /\/task_manage$/i.test(path) ? taskReference(structured?.args ?? textual?.args) : {};
      pending.push({ callId: message.id, ...ref });
      calls.set(key, pending);
    } else if (author?.role === "tool" && author.name === toolBridge) {
      const resource = record(metadata?.invoked_resource);
      if (resource?.app_name !== "nexusdock" || typeof resource.resource_uri !== "string") continue;
      const path = resource.resource_uri.toLowerCase();
      const match = nexusReceiptResource.exec(path);
      if (!match || !match[1].startsWith("asdk_app_")) continue;
      const tool = match[3];
      if (!isNativeReceiptTool(tool)) continue;
      const matching = [calls.get(turn + path), calls.get(turn + "/nexusdock/" + match[2])]
        .flatMap((pending) => pending?.map((call) => ({ call, pending })) ?? []);
      const matchCall = matching.find(({ call }) => call.callId === parent) ??
        matching.find(({ call }) => call.callId === metadata?.parent_id) ??
        (matching.length === 1 ? matching[0] : undefined);
      if (!matchCall) continue;
      const { call, pending } = matchCall;
      pending.splice(pending.indexOf(call), 1);
      receipts.push({
        kind: "tool", name: tool, messageId: message.id, status: receiptStatus,
        raw: { ...call, resultId: message.id }, displayHidden: true,
      });
    }
  }
  return receipts;
}

/** Read only the branch that ends at the assistant reply, stopping at its user message. */
export function workbenchNexusTurnReceipts(
  snapshot: Record<string, unknown>,
  replyId: string,
  expectedUserId: string | null,
): NormalizedConversationEvent[] {
  const mapping = record(snapshot.mapping);
  if (!mapping) return [];
  const nodes: WorkbenchNexusMessageNode[] = [];
  const seen = new Set<string>();
  let cursor = replyId;
  while (cursor && !seen.has(cursor) && Object.hasOwn(mapping, cursor)) {
    seen.add(cursor);
    const node = record(mapping[cursor]);
    const message = record(node?.message);
    if (message) {
      nodes.push({ message, parent: node?.parent });
      if (record(message.author)?.role === "user") {
        if (expectedUserId && message.id !== expectedUserId) return [];
        return workbenchNexusReceipts(nodes.reverse());
      }
    }
    cursor = typeof node?.parent === "string" ? node.parent : "";
  }
  return [];
}

function isPairedSessionObservation(call: Record<string, unknown>, response: unknown, taskNodes: ReadonlySet<string>): boolean {
  const callMetadata = record(call.metadata);
  const content = record(call.content);
  const structured = toolPayload(callMetadata?.connector_tool_payload);
  const textual = content?.content_type === "code" ? toolPayload(content.text) : undefined;
  const path = structured?.path ?? textual?.path;
  const requested = typeof path === "string" ? nexusSessionObservation.exec(path.toLowerCase()) : null;
  const args = record(structured?.args ?? textual?.args);
  const node = officialReference(args?.node_id);
  if (!requested || !node || !taskNodes.has(node) || args?.action !== "status" ||
      typeof args.session_id !== "string" || !/^session-[a-f0-9]{24}$/.test(args.session_id)) return false;

  const reply = record(record(response)?.message);
  const author = record(reply?.author);
  const metadata = record(reply?.metadata);
  const resource = record(metadata?.invoked_resource);
  const returned = typeof resource?.resource_uri === "string" ? nexusSessionObservation.exec(resource.resource_uri.toLowerCase()) : null;
  return author?.role === "tool" && author.name === toolBridge && resource?.app_name === "nexusdock" &&
    typeof callMetadata?.turn_id === "string" && callMetadata.turn_id.length > 0 && callMetadata.turn_id === metadata?.turn_id &&
    Boolean(returned?.[1].startsWith("asdk_app_") && returned[2] === requested[2] &&
      (requested[1] === "nexusdock" || requested[1] === returned[1]));
}

export function isVerifiedReadOnlyNexusTurn(
  snapshot: Record<string, unknown>, replyId: string, userId: string | null, receipts: NativeReceipt[],
): boolean {
  const mapping = record(snapshot.mapping);
  if (!mapping || !userId || snapshot.current_node !== replyId || !receipts.length ||
      receipts.some(({ tool, action }) => tool === "task_manage" && action !== "get")) return false;

  // A receipt only identifies a paired call. Require the entire turn so a
  // missing, unknown, or parallel tool invocation cannot be treated as read-only.
  const childrenByParent = new Map<string, string[]>();
  for (const [id, item] of Object.entries(mapping)) {
    const parent = record(item)?.parent;
    if (typeof parent !== "string") continue;
    const children = childrenByParent.get(parent) ?? [];
    children.push(id);
    childrenByParent.set(parent, children);
  }
  const calls = new Set(receipts.map(({ callId }) => callId));
  const results = new Set(receipts.map(({ resultId }) => resultId));
  const taskNodes = new Set(receipts.flatMap(({ tool, nodeId, taskId }) => tool === "task_manage" && nodeId && taskId ? [nodeId] : []));
  const visited = new Set<string>();
  let cursor = userId;
  while (!visited.has(cursor) && Object.hasOwn(mapping, cursor)) {
    visited.add(cursor);
    const node = record(mapping[cursor]);
    const message = record(node?.message);
    const role = record(message?.author)?.role;
    const content = record(message?.content)?.content_type;
    const children = childrenByParent.get(cursor) ?? [];
    const declared = node?.children;
    if (!message || message.id !== cursor || message.status !== "finished_successfully" ||
        !Array.isArray(declared) || declared.length !== children.length ||
        declared.some((id, index) => id !== children[index])) return false;
    if (cursor === replyId) {
      return role === "assistant" && message.recipient === "all" && message.end_turn === true && content === "text" &&
        children.length === 0 && calls.size === 0 && results.size === 0;
    }
    if (children.length !== 1 || message.end_turn === true) return false;
    if (cursor === userId) {
      if (role !== "user" || message.recipient !== "all") return false;
    } else if (role === "tool") {
      if (!results.delete(cursor)) return false;
    } else if (role === "assistant" && message.recipient === toolBridge) {
      if (!calls.delete(cursor)) {
        const next = children[0];
        if (!isPairedSessionObservation(message, mapping[next], taskNodes)) return false;
        results.add(next);
      }
    } else if (role !== "assistant" || message.recipient !== "all" ||
        (content !== "text" && content !== "thoughts" && content !== "reasoning_recap")) return false;
    cursor = children[0];
  }
  return false;
}

export function recoverWorkbenchNexusTurn(snapshot: Record<string, unknown>, userId: string): { receipts: NativeReceipt[]; text: string } | undefined {
  const mapping = record(snapshot.mapping);
  if (!mapping || typeof snapshot.current_node !== "string") return;
  const visited = new Set<string>();
  let cursor = snapshot.current_node;
  let replyId = cursor;
  while (cursor && !visited.has(cursor) && Object.hasOwn(mapping, cursor)) {
    visited.add(cursor);
    const node = record(mapping[cursor]);
    const message = record(node?.message);
    const parent = typeof node?.parent === "string" ? node.parent : "";
    if (record(message?.author)?.role === "user") {
      if (message?.id === userId) {
        const reply = record(record(mapping[replyId])?.message);
        const content = record(reply?.content);
        if (record(reply?.author)?.role !== "assistant" || reply?.status !== "finished_successfully" ||
          reply.recipient !== "all" || reply.end_turn !== true || content?.content_type !== "text") return;
        const parts = content.parts;
        const text = Array.isArray(parts) && parts.every((part) => typeof part === "string") ? parts.join("\n") : "";
        return { receipts: readWorkbenchNexusReceipts(workbenchNexusTurnReceipts(snapshot, replyId, userId)), text };
      }
      replyId = parent;
    }
    cursor = parent;
  }
}

export function readWorkbenchNexusReceipts(events: NormalizedConversationEvent[]): NativeReceipt[] {
  return events.flatMap((event) => {
    if (event.kind !== "tool" || !isNativeReceiptTool(event.name) || event.status !== receiptStatus) return [];
    const { callId, resultId } = event.raw;
    if (typeof callId !== "string" || typeof resultId !== "string") return [];
    const ref = event.name === "task_manage" ? taskReference({
      node_id: event.raw.nodeId, task_id: event.raw.taskId, action: event.raw.action,
    }) : {};
    return [{ tool: event.name, callId, resultId, ...ref }];
  });
}

export function mergeVerifiedWorkbenchReceipts(
  existing: NormalizedConversationEvent[], verified: NormalizedConversationEvent[],
): NormalizedConversationEvent[] {
  if (!verified.length) return existing;
  const newReceipts = new Map(readWorkbenchNexusReceipts(verified).map((receipt) => [receipt.resultId, receipt]));
  const savedIds = new Set<string>();
  let enriched = false;
  const result = existing.map((event) => {
    if (event.kind !== "tool") return event;
    const [saved] = readWorkbenchNexusReceipts([event]);
    if (!saved) return event;
    savedIds.add(saved.resultId);
    const incoming = newReceipts.get(saved.resultId);
    if (saved.tool !== "task_manage" || incoming?.tool !== saved.tool || incoming.callId !== saved.callId ||
      !incoming.nodeId || !incoming.taskId) return event;
    const fields = { nodeId: incoming.nodeId, taskId: incoming.taskId, ...(incoming.action && { action: incoming.action }) };
    const pairs = Object.entries(fields);
    if (pairs.some(([key, value]) => event.raw[key] !== undefined && event.raw[key] !== value) ||
      pairs.every(([key]) => event.raw[key] !== undefined)) return event;
    enriched = true;
    return { ...event, raw: { ...event.raw, ...fields } };
  });
  const added = verified.filter((event) => event.kind === "tool" && event.messageId && !savedIds.has(event.messageId));
  return enriched || added.length ? [...result, ...added] : existing;
}
