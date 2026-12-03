import type { NormalizedConversationEvent } from "@mirror/protocol";

const toolBridge = "api_tool.call_tool";
const receiptStatus = "workbench_nexus_verified";
const nexusReceiptResource = /^\/(nexusdock|asdk_app_[a-f0-9]{32})\/(link_[a-f0-9]{32}\/(agentdock_context|task_manage))$/i;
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

function isNativeReceiptTool(name: unknown): name is NativeReceiptTool {
  return name === "agentdock_context" || name === "task_manage";
}

interface NativeReceipt {
  tool: NativeReceiptTool;
  callId: string;
  resultId: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  return value as Record<string, unknown>;
}

function toolPath(value: unknown): unknown {
  try {
    return record(typeof value === "string" ? JSON.parse(value) : value)?.path;
  } catch {
    return undefined;
  }
}

export interface WorkbenchNexusMessageNode {
  message: Record<string, unknown>;
  parent?: unknown;
}

export function workbenchNexusReceipts(nodes: WorkbenchNexusMessageNode[]): NormalizedConversationEvent[] {
  if (nodes.at(-1)?.message.status !== "finished_successfully") return [];
  if (record(nodes[0]?.message.author)?.role !== "user") return [];

  const receipts: NormalizedConversationEvent[] = [];
  const calls = new Map<string, string[]>();
  for (const { message, parent } of nodes) {
    if (typeof message.id !== "string" || !message.id || message.status !== "finished_successfully") continue;
    const author = record(message.author);
    const metadata = record(message.metadata);
    const turn = metadata?.turn_id;
    if (typeof turn !== "string" || !turn) continue;

    if (author?.role === "assistant" && message.recipient === toolBridge) {
      const code = record(message.content);
      const path = toolPath(metadata?.connector_tool_payload) ??
        (code?.content_type === "code" ? toolPath(code.text) : undefined);
      if (typeof path !== "string" || !nexusReceiptResource.test(path)) continue;
      const key = turn + path.toLowerCase();
      const pending = calls.get(key) ?? [];
      pending.push(message.id);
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
        .flatMap((ids) => ids?.map((id) => ({ id, ids })) ?? []);
      const call = matching.find(({ id }) => id === parent) ??
        matching.find(({ id }) => id === metadata?.parent_id) ??
        (matching.length === 1 ? matching[0] : undefined);
      if (!call) continue;
      call.ids.splice(call.ids.indexOf(call.id), 1);
      receipts.push({
        kind: "tool", name: tool, messageId: message.id, status: receiptStatus,
        raw: { callId: call.id, resultId: message.id }, displayHidden: true,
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

export function readWorkbenchNexusReceipts(events: NormalizedConversationEvent[]): NativeReceipt[] {
  return events.flatMap((event) => {
    if (event.kind !== "tool" || !isNativeReceiptTool(event.name) || event.status !== receiptStatus) return [];
    const { callId, resultId } = event.raw;
    if (typeof callId !== "string" || typeof resultId !== "string") return [];
    return [{ tool: event.name, callId, resultId }];
  });
}
