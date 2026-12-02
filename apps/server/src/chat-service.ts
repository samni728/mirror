import { workbenchNexusTurnReceipts } from "./workbench-native.js";
import { abortable, turnDeadline } from "./deadlines.js";
import { randomUUID } from "node:crypto";
import {
  ChatGptBackendClient,
  type ConversationInitResult,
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
}> {
  // Do not throwIfAborted() here, before the conversation/messages
  // exist: an already-aborted signal must still leave a real
  // conversation row with the assistant message recorded as
  // "stopped" (see the try/catch below), not silently produce no
  // local record at all. The first real abort check happens inside
  // the try block via abortable()/controller.signal.
  const revision = getSessionRevision();
  const transient = Boolean(opts.ephemeral);
  const conversation = transient ? {
    id: randomUUID(), accountId: getSession()?.accountId ?? "default", model: opts.model ?? "auto",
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
        accountId: getSession()?.accountId ?? "default",
      });
  if (!conversation)
    throw Object.assign(new Error("Conversation not found"), {
      statusCode: 404,
    });
  if (conversation.accountId !== (getSession()?.accountId ?? "default"))
    throw Object.assign(new Error("Conversation not found"), {
      statusCode: 404,
    });
  assertConversationNotSynchronizing(conversation.id);
  if (activeTurns.has(conversation.id))
    throw Object.assign(
      new Error("A response is already running for this conversation"),
      { statusCode: 409 },
    );

  const controller = linkedAbortController(opts.signal);
  const deadline = turnDeadline(controller);
  activeTurns.set(conversation.id, controller);
  const unsubscribe = onSessionChange(() => controller.abort(new DOMException("Session changed", "AbortError")));
  const recordMessage: typeof addMessage = (input) => transient
    ? { ...input, id: input.id ?? randomUUID(), createdAt: new Date().toISOString() }
    : addMessage(input);
  const user = recordMessage({
    conversationId: conversation.id,
    upstreamNodeId: null,
    role: "user",
    content: opts.prompt,
    status: "done",
    events: [],
    attachments: opts.attachments,
  });
  const assistant = recordMessage({
    conversationId: conversation.id,
    upstreamNodeId: null,
    role: "assistant",
    content: "",
    status: "streaming",
    events: [],
  });

  let fullText = "";
  const events: NormalizedConversationEvent[] = [];
  let outcome: Awaited<ReturnType<typeof runChat>>;
  try {
    const creds = await abortable(getValidCredentials(), controller.signal);
    assertSessionRevision(revision);
    const client = new ChatGptBackendClient(creds);
    await abortable(client.fetchMe(controller.signal).catch(() => undefined), controller.signal);
    controller.signal.throwIfAborted();

    let init: ConversationInitResult | null = null;
    if (!conversation.initialized) {
      init = await abortable(client.initConversation(
        {
          timezone: opts.timezone ?? "UTC",
          timezoneOffsetMin: opts.timezoneOffsetMin ?? 0,
          gizmoId: conversation.gizmoId,
          requestedModel:
            conversation.model === "auto" ? null : conversation.model,
          conversationId: conversation.conversationId,
          historyAndTrainingDisabled: conversation.private,
        },
        controller.signal,
      ), controller.signal);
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
      gizmoId: conversation.gizmoId,
      gizmoPayload,
      timezone: opts.timezone,
      timezoneOffsetMin: opts.timezoneOffsetMin,
      attachments: opts.attachments,
      historyAndTrainingDisabled: conversation.private,
      turnstileToken: opts.turnstileToken ?? consumeSessionTurnstileToken(),
      signal: controller.signal,
      onDelta: (delta, full) => {
        controller.signal.throwIfAborted();
        deadline.touch();
        fullText = full;
        opts.onDelta?.(delta, full);
      },
      onEvent: (event) => {
        controller.signal.throwIfAborted();
        deadline.touch();
        events.push(event);
        opts.onEvent?.(event);
      },
    }), controller.signal);

    controller.signal.throwIfAborted();
    assertSessionRevision(revision);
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
    if (!transient && opts.useNexusDock && result.conversationId && result.messageId) {
      // Persist the completed turn before waiting for the optional proof.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      const snapshot = await abortable(client.fetchConversation(result.conversationId, signal), signal).catch(() => null);
      if (snapshot && getSessionRevision() === revision) {
        const receipts = workbenchNexusTurnReceipts(snapshot, result.messageId, result.userMessageId);
        if (receipts.length) updateMessage(assistant.id, result.text || fullText, result.status ?? "done", result.messageId, [...events, ...receipts]);
      }
    }
    outcome = {
      conversation: transient ? conversation : getConversation(conversation.id)!,
      result,
      storedAssistantMessageId: assistant.id,
    };
  } catch (error) {
    const message =
      error instanceof Error && error.name === "AbortError"
        ? "Generation stopped"
        : "Generation failed";
    if (!transient) updateMessage(
      assistant.id,
      fullText,
      message === "Generation stopped" ? "stopped" : "error",
      null,
      events,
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

export async function syncWebConversation(id: string, accountId: string): Promise<number> {
  const conversation = getConversation(id);
  if (conversation?.accountId !== accountId) {
    throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
  }
  if (!conversation.conversationId) {
    throw Object.assign(new Error("Send a message to bind the Thread to ChatGPT first"), { statusCode: 409 });
  }
  if (activeTurns.has(id) || synchronizing.has(id) || conversationLocks.has(id)) {
    throw Object.assign(new Error("This conversation already has an active operation"), { statusCode: 409 });
  }
  const revision = getSessionRevision();
  const signal = AbortSignal.timeout(20_000);
  synchronizing.add(id);
  try {
    let snapshot: Record<string, unknown>;
    try {
      const credentials = await abortable(getValidCredentials(), signal);
      assertSessionRevision(revision);
      const client = new ChatGptBackendClient(credentials);
      snapshot = await abortable(client.fetchConversation(conversation.conversationId, signal), signal);
    } catch (error) {
      assertSessionRevision(revision);
      const statusCode = signal.aborted ? 504 : (error as { statusCode?: number }).statusCode === 401 ? 401 : 502;
      throw Object.assign(new Error(statusCode === 401 ? "The ChatGPT session needs to be configured" :
        statusCode === 504 ? "ChatGPT synchronization timed out" : "Could not read the conversation from ChatGPT"),
      { statusCode });
    }
    assertSessionRevision(revision);
    return appendRemoteConversation(conversation, snapshot);
  } finally {
    synchronizing.delete(id);
  }
}
