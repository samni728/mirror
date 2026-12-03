import { ChatGptBackendClient } from "@mirror/protocol";

export const nativeProjectId = /^g-p-[a-f0-9]{32}$/;
export const nativeConversationId = /^[A-Za-z0-9_-]{1,128}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function projectConflict(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 409 });
}

export async function readNativeProject(client: ChatGptBackendClient, id: string, signal: AbortSignal) {
  const raw = await client.fetchGizmo(id, signal);
  const outer = record(raw.gizmo);
  const project = record(outer?.gizmo) ?? outer ?? raw;
  if (project.id !== id) throw projectConflict("ChatGPT did not verify the selected Project");
  if (Object.hasOwn(project, "memory_scope")) {
    if (project.memory_scope === "global") return "default";
    if (project.memory_scope === "project_v2") return "project_only";
    return "unknown";
  }
  const mode = project.memory_mode;
  return mode === "default" || mode === "project_only" ? mode : "unknown";
}

export async function requireNativeProject(
  client: ChatGptBackendClient,
  projectId: string,
  requireProjectOnlyMemory: boolean,
  signal: AbortSignal,
): Promise<void> {
  const mode = await readNativeProject(client, projectId, signal);
  if (requireProjectOnlyMemory && mode !== "project_only") {
    throw projectConflict("ChatGPT has not confirmed project-only memory. Verify memory in ChatGPT Project settings before using this Thread.");
  }
}

export function assertProjectMembership(snapshot: Record<string, unknown>, projectId: string, conversationId: string): void {
  if (snapshot.gizmo_id !== projectId ||
    (snapshot.conversation_id !== undefined && snapshot.conversation_id !== conversationId) ||
    (snapshot.id !== undefined && snapshot.id !== conversationId)) {
    throw projectConflict("ChatGPT did not confirm that this conversation belongs to the selected Project. Move it in ChatGPT and synchronize again.");
  }
}
