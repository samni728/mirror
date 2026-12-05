import { ChatGptBackendClient } from "@mirror/protocol";

export const nativeProjectId = /^g-p-[a-f0-9]{32}$/;
export const nativeConversationId = /^[A-Za-z0-9_-]{1,128}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function projectConflict(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 409 });
}

export async function readNativeProjectDetails(client: ChatGptBackendClient, id: string, signal: AbortSignal) {
  const raw = await client.fetchGizmo(id, signal);
  const outer = record(raw.gizmo);
  const project = record(outer?.gizmo) ?? outer ?? raw;
  if (project.id !== id) throw projectConflict("ChatGPT did not verify the selected Project");
  const display = record(project.display);
  const name = [display?.name, project.name, project.title].find((value): value is string =>
    typeof value === "string" && Boolean(value.trim()))?.trim().slice(0, 120);
  const mode = Object.hasOwn(project, "memory_scope")
    ? project.memory_scope === "global" ? "default" : project.memory_scope === "project_v2" ? "project_only" : "unknown"
    : project.memory_mode === "default" || project.memory_mode === "project_only" ? project.memory_mode : "unknown";
  return { name, mode };
}

export async function readNativeProject(client: ChatGptBackendClient, id: string, signal: AbortSignal) {
  return (await readNativeProjectDetails(client, id, signal)).mode;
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
