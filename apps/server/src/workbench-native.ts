import type { NormalizedConversationEvent } from "@mirror/protocol";

const agentDockContext = "agentdock_context";
const nativeRecipient = "mcp__nexusdock__agentdock_context";
const receiptStatus = "workbench_nexus_verified";

interface NativeReceipt {
  tool: typeof agentDockContext;
  callId: string;
  resultId: string;
}

export function workbenchNexusReceipts(messages: Record<string, unknown>[]): NormalizedConversationEvent[] {
  if (messages.at(-1)?.status !== "finished_successfully") return [];
  const first = messages[0]?.author as { role?: unknown } | undefined;
  if (first?.role !== "user") return [];

  const receipts: NormalizedConversationEvent[] = [];
  let callId: string | undefined;
  for (const message of messages) {
    if (typeof message.id !== "string" || !message.id) continue;
    const author = message.author as { role?: unknown; name?: unknown } | undefined;
    if (author?.role === "assistant" && message.recipient === nativeRecipient) {
      callId = message.id;
    } else if (callId && author?.role === "tool" && author.name === nativeRecipient) {
      if (message.status === "finished_successfully") {
        receipts.push({
          kind: "tool", name: agentDockContext, messageId: message.id, status: receiptStatus,
          raw: { callId, resultId: message.id }, displayHidden: true,
        });
      }
      callId = undefined;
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
