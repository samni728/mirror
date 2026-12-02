import type { NormalizedConversationEvent } from "@mirror/protocol";

const agentDockContext = "agentdock_context";
const toolBridge = "api_tool.call_tool";
const receiptStatus = "workbench_nexus_verified";
const nexusContextResource = /^\/asdk_app_[a-f0-9]{32}\/link_[a-f0-9]{32}\/agentdock_context$/i;

interface NativeReceipt {
  tool: typeof agentDockContext;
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

export function workbenchNexusReceipts(messages: Record<string, unknown>[]): NormalizedConversationEvent[] {
  if (messages.at(-1)?.status !== "finished_successfully") return [];
  if (record(messages[0]?.author)?.role !== "user") return [];

  const receipts: NormalizedConversationEvent[] = [];
  const calls = new Map<string, string[]>();
  for (const message of messages) {
    if (typeof message.id !== "string" || !message.id || message.status !== "finished_successfully") continue;
    const author = record(message.author);
    const metadata = record(message.metadata);
    const turn = metadata?.turn_id;
    if (typeof turn !== "string" || !turn) continue;

    if (author?.role === "assistant" && message.recipient === toolBridge) {
      const path = toolPath(metadata?.connector_tool_payload);
      if (typeof path !== "string" || !nexusContextResource.test(path)) continue;
      const key = turn + "/" + path;
      const pending = calls.get(key) ?? [];
      pending.push(message.id);
      calls.set(key, pending);
    } else if (author?.role === "tool" && author.name === toolBridge) {
      const resource = record(metadata?.invoked_resource);
      if (resource?.app_name !== "nexusdock" || typeof resource.resource_uri !== "string") continue;
      const callId = calls.get(turn + "/" + resource.resource_uri)?.shift();
      if (!callId) continue;
      receipts.push({
        kind: "tool", name: agentDockContext, messageId: message.id, status: receiptStatus,
        raw: { callId, resultId: message.id }, displayHidden: true,
      });
    }
  }
  return receipts;
}

export function readWorkbenchNexusReceipts(events: NormalizedConversationEvent[]): NativeReceipt[] {
  return events.flatMap((event) => {
    if (event.kind !== "tool" || event.name !== agentDockContext || event.status !== receiptStatus) return [];
    const { callId, resultId } = event.raw;
    if (typeof callId !== "string" || typeof resultId !== "string") return [];
    return [{ tool: agentDockContext, callId, resultId }];
  });
}
