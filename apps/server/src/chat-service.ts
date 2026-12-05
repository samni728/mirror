import { isVerifiedReadOnlyNexusTurn, readWorkbenchNexusReceipts, workbenchNexusTurnReceipts } from "./workbench-native.js";
import { assertProjectMembership, nativeConversationId, projectConflict, readNativeProject, requireNativeProject } from "./workbench-project.js";
import { abortable, turnDeadline } from "./deadlines.js";
import { randomUUID } from "node:crypto";
import {
  ChatGptBackendClient,
  type NormalizedConversationEvent,
  type SendMessageResult,
  type UploadedFile,
} from "@mirror/protocol";
import { getValidCredentials } from "./auth.js";
import {
  getSessionRevision,
  assertSessionRevision,
  consumeSessionTurnstileToken,
  onSessionChange,
  addMessage,
  createConversation,
  getConversation,
  getSession,
  appendRemoteConversation,
  getWorkbenchConversationProject,
  getWorkbenchProject,
  findVerifiedWorkbenchThread,
  listWorkbenchConversationIds,
  restoreVerifiedWorkbenchThreads,
  setWorkbenchVerifiedProject,
  updateConversation,
  updateMessage,
  deleteConversation,
  type StoredConversation,
} from "./store.js";

const activeTurns = new Map<string, AbortController>();
const synchronizing = new Set<string>();

/**
 * Serializes overlapping /v1/chat/completions calls that target the same
 * explicit metadata.conversation_id - a double-click, a retry fired before
 * the first request's response landed, an eager client, etc - so a second
 * concurrent call waits for the first to finish instead of racing it. Left
 * unserialized, both calls independently read the same "current head" and
 * each branch off it, sending two sibling messages under the same parent to
 * the real upstream conversation at once: this is what produces "two
 * assistant replies in a row with no user message in between" and a GPT
 * noticing a partial/garbled follow-up.
 */
const conversationLocks = new Map<string, Promise<unknown>>();
export function withConversationLock<T>(
  key: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (!key) return fn();
  const prior = conversationLocks.get(key) ?? Promise.resolve();
  const queued = prior.catch(() => undefined);
  const settled = queued.then(fn);
  const tracked = settled.catch(() => undefined);
  conversationLocks.set(key, tracked);
  tracked.finally(() => {
    if (conversationLocks.get(key) === tracked) conversationLocks.delete(key);
  });
  return settled;
}

export function assertConversationNotSynchronizing(id: string): void {
  if (synchronizing.has(id)) {
    throw Object.assign(new Error("This conversation is synchronizing"), { statusCode: 409 });
  }
}

export interface RunChatOptions {
  conversationId?: string | null;
  /** When creating a brand-new conversation (no conversationId given/found), use this as its id instead of a random one - lets an API caller pick their own conversation id up front. */
  newConversationId?: string;
  prompt: string;
  /** A project-context envelope for this turn. Store only the user's prompt. */
  upstreamPrompt?: string;
  useNexusDock?: boolean;
  scheduledFollow?: { projectId: string; upstreamId: string; onDispatch: (userMessageId: string) => void };
  model?: string;
  gizmoId?: string | null;
  timezone?: string;
  timezoneOffsetMin?: number;
  attachments?: UploadedFile[];
  /** Temporary/incognito chat: excluded from chatgpt.com history and model training. */
  private?: boolean;
  /** Do not retain locally and force upstream temporary-chat semantics. */
  ephemeral?: boolean;
  /** Optional Cloudflare Turnstile token override for sentinel requirements. */
  turnstileToken?: string | null;
  signal?: AbortSignal;
  onDelta?: (delta: string, full: string) => void;
  onEvent?: (event: NormalizedConversationEvent) => void;
}

function titleFromPrompt(prompt: string): string {
  const oneLine = prompt.replace(/\s+/g, " ").trim();
  return oneLine.length > 54
    ? `${oneLine.slice(0, 53)}…`
    : oneLine || "New chat";
}

function linkedAbortController(signal?: AbortSignal): AbortController {
  const controller = new AbortController();
  if (signal?.aborted) controller.abort(signal.reason);
  else
    signal?.addEventListener("abort", () => controller.abort(signal.reason), {
      once: true,
    });
  return controller;
}

export async function runChat(
  opts: RunChatOptions,
): Promise<{
  conversation: StoredConversation;
  result: SendMessageResult;
  storedAssistantMessageId: string;
  nexusToolVerified?: boolean;
  nexusToolReceipts?: ReturnType<typeof readWorkbenchNexusReceipts>;
  nexusReadOnlyTurn?: boolean;
}> {
  // Do not throwIfAborted() here, before the conversation/messages
  // exist: an already-aborted signal must still leave a real
  // conversation row with the assistant message recorded as
  // "stopped" (see the try/catch below), not silently produce no
  // local record at all. The first real abort check happens inside
  // the try block via abortable()/controller.signal.
  const revision = getSessionRevision();
  const session = getSession();
  const transient = Boolean(opts.ephemeral);
  if (opts.scheduledFollow && (!opts.conversationId || transient)) throw projectConflict("A Follow requires an existing Thread");
  const conversation = transient ? {
    id: randomUUID(), accountId: session?.accountId ?? "default", model: opts.model ?? "auto",
    conversationId: null, currentNodeId: "client-created-root", gizmoId: opts.gizmoId,
    private: true, initialized: false, isBranch: false, title: "One-shot",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), init: null,
  } as StoredConversation : opts.conversationId
    ? getConversation(opts.conversationId)
    : createConversation({
        id: opts.newConversationId,
        model: opts.model ?? "auto",
        gizmoId: opts.gizmoId,
        private: opts.private || opts.ephemeral,
        title: titleFromPrompt(opts.prompt),
        accountId: session?.accountId ?? "default",
      });
  if (!conversation)
    throw Object.assign(new Error("Conversation not found"), {
      statusCode: 404,
    });
  if (conversation.accountId !== (session?.accountId ?? "default"))
    throw Object.assign(new Error("Conversation not found"), {
      statusCode: 404,
    });
  assertConversationNotSynchronizing(conversation.id);
  if (activeTurns.has(conversation.id))
    throw Object.assign(
      new Error("A response is already running for this conversation"),
      { statusCode: 409 },
    );

  const project = transient ? undefined : getWorkbenchConversationProject(conversation.accountId, conversation.id);
  const projectId = project?.upstreamProjectId;
  const follow = opts.scheduledFollow;
  function assertFollowScope(): void {
    if (follow && (projectId !== follow.projectId || conversation?.conversationId !== follow.upstreamId ||
      findVerifiedWorkbenchThread(conversation.accountId, follow.projectId, follow.upstreamId) !== conversation.id)) {
      throw projectConflict("The Follow Thread binding changed");
    }
  }
  assertFollowScope();
  const controller = linkedAbortController(opts.signal);
  const deadline = turnDeadline(controller);
  activeTurns.set(conversation.id, controller);
  const unsubscribe = onSessionChange(() => controller.abort(new DOMException("Session changed", "AbortError")));
  const recordMessage: typeof addMessage = (input) => transient
    ? { ...input, id: input.id ?? randomUUID(), createdAt: new Date().toISOString() }
    : addMessage(input);
  const startMessages = () => [recordMessage({
    conversationId: conversation.id,
    upstreamNodeId: null,
    role: "user",
    content: opts.prompt,
    status: "done",
    events: [],
    attachments: opts.attachments,
  }), recordMessage({
    conversationId: conversation.id,
    upstreamNodeId: null,
    role: "assistant",
    content: "",
    status: "streaming",
    events: [],
  })] as const;
  let messages = projectId || session?.workspaceOwner ? undefined : startMessages();

  let fullText = "";
  const events: NormalizedConversationEvent[] = [];
  let outcome: Awaited<ReturnType<typeof runChat>>;
  let committed = false;
  try {
    const creds = await abortable(getValidCredentials(), controller.signal);
    assertSessionRevision(revision);
    const client = new ChatGptBackendClient(creds);
    if (!creds.workspaceId && follow) {
      await abortable(client.fetchMe(controller.signal), controller.signal);
      if (!client.confirmAccountOwner(conversation.accountId)) throw projectConflict("The ChatGPT account changed");
    } else if (!creds.workspaceId) {
      await abortable(client.fetchMe(controller.signal).catch(() => undefined), controller.signal);
    }
    controller.signal.throwIfAborted();

    if (projectId && project) {
      await abortable(requireNativeProject(client, projectId, project.requireProjectOnlyMemory, controller.signal), controller.signal);
      if (conversation.conversationId) {
        const snapshot = await abortable(client.fetchConversation(conversation.conversationId, controller.signal), controller.signal);
        assertSessionRevision(revision);
        verifyWorkbenchMembership(conversation.id, snapshot, projectId, conversation.conversationId);
        if (snapshot.current_node !== conversation.currentNodeId) {
          throw projectConflict("This ChatGPT conversation changed. Synchronize the Thread before sending another message.");
        }
      }
    }

    // A verified native conversation already has an upstream head to continue.
    if (projectId ? !conversation.conversationId : !conversation.initialized) {
      const init = await abortable(client.initConversation(
        {
          timezone: opts.timezone ?? "UTC",
          timezoneOffsetMin: opts.timezoneOffsetMin ?? 0,
          gizmoId: projectId ?? conversation.gizmoId,
          requestedModel:
            conversation.model === "auto" ? null : conversation.model,
          conversationId: conversation.conversationId,
          historyAndTrainingDisabled: conversation.private,
        },
        controller.signal,
      ), controller.signal);
      if (projectId && init.raw.gizmo_id !== undefined && init.raw.gizmo_id !== projectId) {
        throw projectConflict("ChatGPT initialized a different Project or conversation. The Thread was kept unchanged.");
      }
      if (projectId) {
        const id = init.raw.conversation_id;
        if (typeof id !== "string" || !nativeConversationId.test(id)) {
          throw projectConflict("ChatGPT did not allocate an empty Project conversation. Open the native Project, start a chat, and link it to this Thread.");
        }
        const snapshot = await abortable(client.fetchConversation(id, controller.signal), controller.signal);
        assertSessionRevision(revision);
        assertProjectMembership(snapshot, projectId, id);
        appendRemoteConversation(conversation, snapshot, { id: projectId, attachConversationId: id });
        const binding = getConversation(conversation.id)!;
        conversation.conversationId = binding.conversationId;
        conversation.currentNodeId = binding.currentNodeId;
      }
      if (projectId) conversation.gizmoId = projectId;
      if (conversation.model === "auto") {
        conversation.model =
          init.defaultModelSlug ??
          init.intendedDefaultModelSlug ??
          conversation.model;
      }
      conversation.initialized = true;
      conversation.init = {
        defaultModelSlug: init.defaultModelSlug,
        intendedDefaultModelSlug: init.intendedDefaultModelSlug,
        limitsProgress: init.limitsProgress,
        blockedFeatures: init.blockedFeatures,
      };
      if (!transient) updateConversation(conversation);
    }

    if (!follow) messages ??= startMessages();
    const gizmoPayload =
      conversation.gizmoId && !conversation.conversationId
        ? await abortable(client
            .fetchGizmo(conversation.gizmoId, controller.signal)
            .catch(() => null), controller.signal)
        : null;
    const result = await abortable(client.sendMessage({
      prompt: opts.upstreamPrompt ?? opts.prompt,
      model: conversation.model,
      conversationId: conversation.conversationId,
      parentMessageId: conversation.currentNodeId,
      gizmoId: projectId ?? conversation.gizmoId,
      gizmoPayload,
      timezone: opts.timezone,
      timezoneOffsetMin: opts.timezoneOffsetMin,
      attachments: opts.attachments,
      historyAndTrainingDisabled: conversation.private,
      turnstileToken: opts.turnstileToken ?? consumeSessionTurnstileToken(),
      signal: controller.signal,
      onDispatch: follow && ((userMessageId) => {
        assertSessionRevision(revision);
        assertFollowScope();
        follow.onDispatch(userMessageId);
        messages ??= startMessages();
      }),
      onDelta: (delta, full) => {
        controller.signal.throwIfAborted();
        deadline.touch();
        fullText = full;
        if (!projectId) opts.onDelta?.(delta, full);
      },
      onEvent: (event) => {
        controller.signal.throwIfAborted();
        deadline.touch();
        events.push(event);
        if (!projectId) opts.onEvent?.(event);
      },
    }), controller.signal);

    controller.signal.throwIfAborted();
    assertSessionRevision(revision);
    if (!messages) throw projectConflict("The Follow provider dispatch was not recorded");
    const [user, assistant] = messages;
    if (projectId && conversation.conversationId !== result.conversationId) {
      fullText = "";
      events.length = 0;
      throw projectConflict("ChatGPT returned a different conversation. The Thread’s original link was retained.");
    }
    if (projectId) conversation.gizmoId = projectId;
    conversation.conversationId = result.conversationId;
    if (result.messageId) conversation.currentNodeId = result.messageId;
    if (!transient) updateConversation(conversation);
    if (!transient) updateMessage(user.id, user.content, "done", result.userMessageId, []);
    if (!transient) updateMessage(
      assistant.id,
      result.text || fullText,
      result.status ?? "done",
      result.messageId,
      events,
    );
    committed = true;
    let nexusToolVerified = opts.useNexusDock ? false : undefined;
    let nexusToolReceipts: ReturnType<typeof readWorkbenchNexusReceipts> | undefined;
    let nexusReadOnlyTurn = false;
    if (!transient && opts.useNexusDock && result.conversationId && result.messageId) {
      // Persist the completed turn before waiting for the optional proof.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      const snapshot = await abortable(client.fetchConversation(result.conversationId, signal), signal).catch(() => null);
      if (snapshot && getSessionRevision() === revision && (!projectId || snapshot.gizmo_id === projectId)) {
        const receipts = workbenchNexusTurnReceipts(snapshot, result.messageId, result.userMessageId);
        if (receipts.length) {
          updateMessage(assistant.id, result.text || fullText, result.status ?? "done", result.messageId, [...events, ...receipts]);
          nexusToolVerified = true;
          nexusToolReceipts = readWorkbenchNexusReceipts(receipts);
          nexusReadOnlyTurn = Boolean(follow && isVerifiedReadOnlyNexusTurn(snapshot, result.messageId, result.userMessageId, nexusToolReceipts));
        }
      }
    }
    outcome = {
      conversation: transient ? conversation : getConversation(conversation.id)!,
      result,
      storedAssistantMessageId: assistant.id,
      nexusToolVerified,
      ...(nexusToolReceipts ? { nexusToolReceipts } : {}),
      ...(nexusReadOnlyTurn ? { nexusReadOnlyTurn } : {}),
    };
    if (projectId) {
      for (const event of events) opts.onEvent?.(event);
      if (fullText) opts.onDelta?.(fullText, fullText);
    }
  } catch (error) {
    const message =
      error instanceof Error && error.name === "AbortError"
        ? "Generation stopped"
        : "Generation failed";
    if (!transient && messages && !committed) updateMessage(
      messages[1].id,
      projectId ? "" : fullText,
      message === "Generation stopped" ? "stopped" : "error",
      null,
      projectId ? [] : events,
    );
    throw error;
  } finally {
    deadline.close();
    activeTurns.delete(conversation.id);
    unsubscribe();
  }
  return outcome;
}

export function stopConversation(id: string): boolean {
  const controller = activeTurns.get(id);
  if (!controller) return false;
  controller.abort(new DOMException("Stopped by user", "AbortError"));
  return true;
}

export function workbenchConversationBusy(id: string): boolean {
  return activeTurns.has(id) || synchronizing.has(id) || conversationLocks.has(id);
}

function assertWorkbenchIdle(id: string): void {
  if (workbenchConversationBusy(id)) {
    throw projectConflict("This conversation already has an active operation");
  }
}

export function assertWorkbenchProjectIdle(accountId: string, projectId: string): void {
  listWorkbenchConversationIds(accountId, projectId).forEach(assertWorkbenchIdle);
}

export async function inspectWorkbenchNativeProject(id: string, accountId: string) {
  const revision = getSessionRevision();
  const signal = AbortSignal.timeout(20_000);
  const credentials = await abortable(getValidCredentials(), signal);
  assertSessionRevision(revision);
  if ((getSession()?.accountId ?? "default") !== accountId) throw projectConflict("The ChatGPT session changed");
  const mode = await abortable(readNativeProject(new ChatGptBackendClient(credentials), id, signal), signal);
  assertSessionRevision(revision);
  return mode;
}

export async function readScheduledFollowConversation(accountId: string, projectId: string, upstreamId: string) {
  const localId = findVerifiedWorkbenchThread(accountId, projectId, upstreamId);
  if (!localId || getSession()?.accountId !== accountId) throw projectConflict("The shared Thread is not verified");
  const revision = getSessionRevision();
  const signal = AbortSignal.timeout(20_000);
  const credentials = await abortable(getValidCredentials(), signal);
  assertSessionRevision(revision);
  const client = new ChatGptBackendClient(credentials);
  if (!credentials.workspaceId) {
    await abortable(client.fetchMe(signal), signal);
    if (!client.confirmAccountOwner(accountId)) throw projectConflict("The ChatGPT account changed");
  }
  const snapshot = await abortable(client.fetchConversation(upstreamId, signal), signal);
  assertSessionRevision(revision);
  if (getSession()?.accountId !== accountId || findVerifiedWorkbenchThread(accountId, projectId, upstreamId) !== localId) {
    throw projectConflict("The shared Thread changed");
  }
  assertProjectMembership(snapshot, projectId, upstreamId);
  return snapshot;
}

export async function restoreWorkbenchThreads(projectId: string, accountId: string, conversationIds: string[]) {
  const project = getWorkbenchProject(accountId, projectId);
  if (!project?.upstreamProjectId) throw projectConflict("Link this Workbench Project to a ChatGPT Project first");
  const nativeId = project.upstreamProjectId;
  const revision = getSessionRevision();
  const signal = AbortSignal.timeout(25_000);
  const credentials = await abortable(getValidCredentials(), signal);
  assertSessionRevision(revision);
  const client = new ChatGptBackendClient(credentials);
  if (!credentials.workspaceId) {
    await abortable(client.fetchMe(signal), signal);
    if (!client.confirmAccountOwner(accountId)) throw projectConflict("Sign in to the verified ChatGPT account before restoring Threads");
  }
  await abortable(requireNativeProject(client, nativeId, project.requireProjectOnlyMemory, signal), signal);
  const evidence = await abortable(Promise.all(conversationIds.map(async (upstreamConversationId) => {
    const snapshot = await client.fetchConversation(upstreamConversationId, signal);
    assertProjectMembership(snapshot, nativeId, upstreamConversationId);
    return { upstreamConversationId, snapshot };
  })), signal);
  assertSessionRevision(revision);
  return restoreVerifiedWorkbenchThreads(accountId, project, evidence);
}

function verifyWorkbenchMembership(id: string, snapshot: Record<string, unknown>, projectId: string, upstreamId: string): void {
  try {
    assertProjectMembership(snapshot, projectId, upstreamId);
  } catch (error) {
    setWorkbenchVerifiedProject(id, null);
    throw error;
  }
  setWorkbenchVerifiedProject(id, projectId);
}

export async function syncWebConversation(id: string, accountId: string, attachConversationId?: string): Promise<number> {
  const conversation = getConversation(id);
  if (conversation?.accountId !== accountId) {
    throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
  }
  const project = getWorkbenchConversationProject(accountId, id);
  const projectId = project?.upstreamProjectId;
  if (attachConversationId && !projectId) throw projectConflict("Bind the Workbench project to a ChatGPT Project first");
  if (attachConversationId && conversation.conversationId && attachConversationId !== conversation.conversationId) {
    throw projectConflict("This Thread is already linked to a different ChatGPT conversation");
  }
  const upstreamId = conversation.conversationId ?? attachConversationId;
  if (!upstreamId) {
    throw Object.assign(new Error("Send a message to bind the Thread to ChatGPT first"), { statusCode: 409 });
  }
  assertWorkbenchIdle(id);
  const revision = getSessionRevision();
  const signal = AbortSignal.timeout(20_000);
  synchronizing.add(id);
  try {
    let snapshot: Record<string, unknown>;
    try {
      const credentials = await abortable(getValidCredentials(), signal);
      assertSessionRevision(revision);
      const client = new ChatGptBackendClient(credentials);
      if (projectId && project) await abortable(requireNativeProject(client, projectId, project.requireProjectOnlyMemory, signal), signal);
      snapshot = await abortable(client.fetchConversation(upstreamId, signal), signal);
    } catch (error) {
      assertSessionRevision(revision);
      if ((error as { statusCode?: number }).statusCode === 409) throw error;
      const statusCode = signal.aborted ? 504 : (error as { statusCode?: number }).statusCode === 401 ? 401 : 502;
      throw Object.assign(new Error(statusCode === 401 ? "The ChatGPT session needs to be configured" :
        statusCode === 504 ? "ChatGPT synchronization timed out" : "Could not read the conversation from ChatGPT"),
      { statusCode });
    }
    assertSessionRevision(revision);
    if (projectId) {
      if (conversation.conversationId) verifyWorkbenchMembership(id, snapshot, projectId, upstreamId);
      else assertProjectMembership(snapshot, projectId, upstreamId);
    }
    return appendRemoteConversation(conversation, snapshot, projectId ? {
      id: projectId,
      attachConversationId: conversation.conversationId ? undefined : attachConversationId,
      allowHistory: true,
    } : undefined);
  } finally {
    synchronizing.delete(id);
  }
}
