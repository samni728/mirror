import { useEffect, useRef, useState, type FormEvent } from "react";
import { readWorkbenchStream } from "./workbench-stream.js";
import { embeddedWorkbenchPath, inEmbeddedWorkbench } from "./workbench-embedded.js";

interface ThreadSummary {
  id: string;
  title: string;
  mode?: "chat" | "work";
}

interface RestoredThread extends ThreadSummary {
  upstreamConversationId: string;
  needsSync: boolean;
}

interface ProjectSettings {
  name: string;
  folder: string;
  model: string;
  defaultThreadMode?: "chat" | "work";
  instructions: string;
  memory: string;
  upstreamProjectId?: string | null;
  requireProjectOnlyMemory?: boolean;
}

type UpstreamMemoryMode = "default" | "project_only" | "unknown";

interface Project extends ProjectSettings {
  id: string;
  threads: ThreadSummary[];
  upstreamMemoryMode?: UpstreamMemoryMode;
}

interface ThreadMessage {
  id: string;
  role: string;
  content: string;
  status?: string;
  nativeReceipts?: Array<{ tool: string; callId: string; resultId: string }>;
}

interface ThreadDetail {
  thread: ThreadSummary & { projectId: string };
  messages: ThreadMessage[];
  model: string;
  upstreamConversationId?: string | null;
  nativeChatUrl?: string;
  nativeProjectUrl?: string;
  upstreamProjectId?: string | null;
  upstreamProjectMembership?: "unbound" | "unverified" | "verified";
}

interface NexusStatus {
  checkedAt: string;
  nodes: Array<{ name: string; online: boolean }>;
}

type EditorState =
  | { kind: "project"; project?: Project }
  | { kind: "thread"; project: Project; mode?: "chat" | "work"; taskId?: string };

const API = "/api/workbench";
const nativeProjectId = /^g-p-[a-f0-9]{32}$/;
const nativeConversationId = /^[A-Za-z0-9_-]{1,128}$/;
const emptySettings: ProjectSettings = {
  name: "",
  folder: "",
  model: "auto",
  instructions: "",
  memory: "",
};

async function responseError(response: Response): Promise<Error> {
  const payload = await response.json().catch(() => null);
  const message = typeof payload?.error === "string" ? payload.error
    : payload?.error?.message ?? payload?.message;
  return new Error(typeof message === "string" ? message : `请求失败（HTTP ${response.status}）`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "请求失败。";
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(API + path, options);
  if (!response.ok) throw await responseError(response);
  return response.json() as Promise<T>;
}

function jsonRequest(method: "POST" | "PATCH", body: unknown, signal?: AbortSignal): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal };
}

function threadPath(id: string): string {
  return `/threads/${encodeURIComponent(id)}`;
}

function projectPath(id: string): string {
  return `/projects/${encodeURIComponent(id)}`;
}

function replaceThreadInUrl(id: string | null, projectId: string) {
  const url = new URL(window.location.href);
  if (id) {
    url.searchParams.set("thread", id);
    url.searchParams.delete("project");
  } else {
    url.searchParams.delete("thread");
    url.searchParams.set("project", projectId);
  }
  for (const key of ["new", "task", "mode"]) url.searchParams.delete(key);
  window.history.replaceState(window.history.state, "", url);
}

function nativeChatLink(detail: ThreadDetail | null): string | undefined {
  const id = detail?.upstreamConversationId;
  if (!id || !nativeConversationId.test(id)) return;
  const projectId = detail.upstreamProjectId;
  const inProject = detail.upstreamProjectMembership === "verified" && projectId && nativeProjectId.test(projectId);
  const path = `${inProject ? `/g/${projectId}` : ""}/c/${id}`;
  const url = detail.nativeChatUrl;
  if (url === path || url === `https://chatgpt.com${path}`) return url;
}

function nativeProjectLink(detail: ThreadDetail | null): string | undefined {
  const id = detail?.upstreamProjectId;
  if (!id || !nativeProjectId.test(id)) return;
  const path = `/g/${id}/project`;
  const url = detail.nativeProjectUrl;
  if (url === path || url === `https://chatgpt.com${path}`) return url;
}

function NexusStatusDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<NexusStatus | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setStatus(null);
    // Let an immediate unmount cancel before issuing the explicit query.
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      void request<NexusStatus>("/nexus/status", { method: "POST", signal: controller.signal })
        .then((response) => {
          if (!controller.signal.aborted) setStatus(response);
        }).catch((failure) => {
          if (!controller.signal.aborted) setError(errorMessage(failure));
        });
    });
    return () => controller.abort();
  }, [attempt]);

  return (
    <dialog ref={dialog} className="wb-dialog wb-status-dialog" aria-labelledby="wb-nexus-title" onCancel={(event) => {
      event.preventDefault();
      onClose();
    }}>
      <div className="wb-dialog-head">
        <h2 id="wb-nexus-title">NexusDock 设备状态</h2>
        <button type="button" className="wb-icon-button" aria-label="关闭" onClick={onClose}>×</button>
      </div>
      {error && <p className="wb-error" role="alert">{error}</p>}
      {!status && !error && <p role="status">正在连接 NexusDock…</p>}
      {status && <>
        <p className="wb-status-time">NexusDock 查询时间 <time dateTime={status.checkedAt}>{new Date(status.checkedAt).toLocaleString()}</time></p>
        {status.nodes.length ? (
          <ul className="wb-node-list">
            {status.nodes.map((node, index) => (
              <li key={`${node.name}:${index}`}><span>{node.name}</span><span className={node.online ? "wb-node-online" : ""}>{node.online ? "在线" : "离线"}</span></li>
            ))}
          </ul>
        ) : <p>当前授权范围内暂无设备。</p>}
      </>}
      <div className="wb-dialog-actions">
        <button type="button" className="wb-button" onClick={() => setAttempt((value) => value + 1)} disabled={!status && !error}>重新查询</button>
        <button type="button" className="wb-button wb-primary" onClick={onClose}>完成</button>
      </div>
    </dialog>
  );
}

function RestoreThreadsDialog({ project, onClose, onRestored, onOpen }: {
  project: Project;
  onClose: () => void;
  onRestored: (threads: RestoredThread[]) => void;
  onOpen: (threadId: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [restored, setRestored] = useState<RestoredThread[]>([]);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function restore(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || restored.length) return;
    const conversationIds = input.trim().split(/\s+/);
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    if (conversationIds.length > 8 || new Set(conversationIds).size !== conversationIds.length || conversationIds.some((id) => !uuid.test(id))) {
      setError("请填写 1 至 8 个不同的 ChatGPT Conversation ID，每行一个。");
      return;
    }
    setPending(true);
    setError("");
    try {
      const { threads } = await request<{ threads: RestoredThread[] }>(
        projectPath(project.id) + "/restore-threads", jsonRequest("POST", { conversationIds }),
      );
      setRestored(threads);
      onRestored(threads);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPending(false);
    }
  }

  return <dialog ref={dialog} className="wb-dialog" aria-labelledby="wb-restore-title" onCancel={(event) => {
    event.preventDefault();
    if (!pending) onClose();
  }}>
    <form onSubmit={(event) => void restore(event)}>
      <div className="wb-dialog-head">
        <h2 id="wb-restore-title">恢复原有 Thread</h2>
        <button type="button" className="wb-icon-button" aria-label="关闭" onClick={onClose} disabled={pending}>×</button>
      </div>
      {restored.length ? <div role="status">
        <p>已恢复 {restored.length} 条 Thread。</p>
        <ul>{restored.map((thread) => <li key={thread.id}>
          <button type="button" className="wb-button" onClick={() => onOpen(thread.id)}>{thread.title}</button>
          {thread.needsSync && <small> 打开后可同步 ChatGPT 的新消息。</small>}
        </li>)}</ul>
      </div> : <label className="wb-field">
        ChatGPT Conversation ID
        <textarea autoFocus required rows={5} value={input} maxLength={400} disabled={pending} onChange={(event) => setInput(event.target.value)} />
        <small>先在 ChatGPT 中将对话移到「{project.name}」绑定的 Project。每行填写一个原对话 ID，保留原 Thread 和消息。</small>
      </label>}
      {error && <p className="wb-error" role="alert">{error}</p>}
      <div className="wb-dialog-actions">
        <button type="button" className="wb-button" onClick={onClose} disabled={pending}>{restored.length ? "完成" : "取消"}</button>
        {!restored.length && <button type="submit" className="wb-button wb-primary" disabled={pending || !input.trim()}>
          {pending ? "正在核实…" : "核实并恢复"}
        </button>}
      </div>
    </form>
  </dialog>;
}

function ProjectEditor({
  editor, folderEnabled, onClose, onProject, onThread,
}: {
  editor: EditorState;
  folderEnabled: boolean;
  onClose: () => void;
  onProject: (project: Project, creating: boolean) => void;
  onThread: (projectId: string, thread: ThreadSummary) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const project = editor.kind === "project" ? editor.project : undefined;
  const [settings, setSettings] = useState<ProjectSettings>(() => ({
    name: project?.name ?? emptySettings.name,
    folder: project?.folder ?? emptySettings.folder,
    model: project?.model ?? emptySettings.model,
    defaultThreadMode: project?.defaultThreadMode ?? "chat",
    instructions: project?.instructions ?? emptySettings.instructions,
    memory: project?.memory ?? emptySettings.memory,
    ...(project?.upstreamProjectId ? { upstreamProjectId: project.upstreamProjectId } : {}),
    ...(project?.requireProjectOnlyMemory ? { requireProjectOnlyMemory: true } : {}),
  }));
  const [memoryMode, setMemoryMode] = useState(project?.upstreamMemoryMode);
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState(editor.kind === "thread" ? editor.mode ?? editor.project.defaultThreadMode ?? "chat" : "chat");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (!project?.upstreamProjectId) return;
    const controller = new AbortController();
    void request<{ upstreamMemoryMode: UpstreamMemoryMode }>(projectPath(project.id) + "/native", { signal: controller.signal })
      .then(({ upstreamMemoryMode }) => setMemoryMode(upstreamMemoryMode))
      .catch(() => { if (!controller.signal.aborted) setMemoryMode("unknown"); });
    return () => controller.abort();
  }, [project?.id, project?.upstreamProjectId]);

  function field(name: keyof ProjectSettings, value: string | boolean) {
    setSettings((current) => ({ ...current, [name]: value }));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    try {
      if (editor.kind === "thread") {
        const created = await request<ThreadSummary>(
          projectPath(editor.project.id) + "/threads",
          jsonRequest("POST", { title: title.trim(), mode, ...(editor.taskId ? { taskId: editor.taskId } : {}) }),
        );
        onThread(editor.project.id, created);
      } else {
        const values: Partial<ProjectSettings> = {
          ...settings,
          name: settings.name.trim(),
          model: settings.model.trim() || "auto",
        };
        if (!folderEnabled) delete values.folder;
        if (!values.upstreamProjectId?.trim()) {
          delete values.upstreamProjectId;
          delete values.requireProjectOnlyMemory;
        } else {
          values.upstreamProjectId = values.upstreamProjectId.trim();
        }
        const saved = await request<Project>(
          project ? projectPath(project.id) : "/projects",
          jsonRequest(project ? "PATCH" : "POST", values),
        );
        onProject(saved, !project);
      }
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPending(false);
    }
  }

  const heading = editor.kind === "thread" ? "新建 Thread" : project ? "项目设置" : "新建项目";

  return (
    <dialog ref={dialog} className="wb-dialog" aria-labelledby="wb-dialog-title" onCancel={(event) => {
      event.preventDefault();
      if (!pending) onClose();
    }}>
      <form onSubmit={(event) => void save(event)}>
        <div className="wb-dialog-head">
          <h2 id="wb-dialog-title">{heading}</h2>
          <button type="button" className="wb-icon-button" aria-label="关闭" onClick={onClose} disabled={pending}>×</button>
        </div>
        {editor.kind === "thread" ? (<>
          <label className="wb-field">
            Thread 标题
            <input autoFocus required maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className="wb-field">
            模式
            <select value={mode} onChange={(event) => setMode(event.target.value === "work" ? "work" : "chat")}>
              <option value="chat">Chat</option>
              <option value="work">Work · Mirror 任务</option>
            </select>
            {mode === "work" && <small>使用 Mirror 的任务工作区，消息通过现有 ChatGPT Web 会话发送。</small>}
          </label>
        </>) : (
          <div className="wb-project-fields">
            <div className="wb-fields-row">
              <label className="wb-field">
                项目名称
                <input autoFocus required maxLength={120} value={settings.name} onChange={(event) => field("name", event.target.value)} />
              </label>
              <label className="wb-field">
                <span id="wb-model-label">默认模型</span>
                <input aria-labelledby="wb-model-label" aria-describedby="wb-model-help" maxLength={128} placeholder="auto" value={settings.model} onChange={(event) => field("model", event.target.value)} />
                <small id="wb-model-help">应用于新建的 Thread。</small>
              </label>
            </div>
            <label className="wb-field">
              默认对话模式
              <select value={settings.defaultThreadMode} onChange={(event) => field("defaultThreadMode", event.target.value)}>
                <option value="chat">Chat</option>
                <option value="work">Work · Mirror 任务</option>
              </select>
            </label>
            <label className="wb-field">
              ChatGPT Project ID
              <input maxLength={36} pattern="g-p-[a-f0-9]{32}" placeholder="g-p-…" disabled={Boolean(project?.upstreamProjectId)} value={settings.upstreamProjectId ?? ""} onChange={(event) => field("upstreamProjectId", event.target.value)} />
              <small>填写现有 ChatGPT Project 的 ID。保存后，Thread 需先验证所属项目才能发送或同步。</small>
            </label>
            {settings.upstreamProjectId && <>
              <label className="wb-context">
                <input type="checkbox" checked={Boolean(settings.requireProjectOnlyMemory)} onChange={(event) => field("requireProjectOnlyMemory", event.target.checked)} />
                仅在 ChatGPT 确认项目专属记忆时使用
              </label>
              <small>{memoryMode === "project_only" ? "ChatGPT 已确认项目专属记忆。" : memoryMode === "default" ? "ChatGPT 使用默认记忆。" : "Mirror 尚未确认记忆范围。请在 ChatGPT 的项目设置中查看。"}</small>
            </>}
            {folderEnabled && (
              <label className="wb-field">
                <span id="wb-folder-label">项目文件夹</span>
                <input aria-labelledby="wb-folder-label" aria-describedby="wb-folder-help" maxLength={512} placeholder="例如 team/demo" value={settings.folder ?? ""} onChange={(event) => field("folder", event.target.value)} />
                <small id="wb-folder-help">填写相对于服务端项目根目录的路径。发送上下文时会读取文件夹中的 AGENTS.md 和 MEMORY.md。</small>
              </label>
            )}
            <label className="wb-field">
              项目提示词
              <textarea rows={3} maxLength={16_384} placeholder="记录角色、工作规则和交付标准" value={settings.instructions} onChange={(event) => field("instructions", event.target.value)} />
            </label>
            <label className="wb-field">
              项目记忆
              <textarea rows={3} maxLength={16_384} placeholder="记录需要跨 Thread 复用的决定和事实" value={settings.memory} onChange={(event) => field("memory", event.target.value)} />
            </label>
          </div>
        )}
        {error && <p className="wb-error" role="alert">{error}</p>}
        <div className="wb-dialog-actions">
          <button type="button" className="wb-button" onClick={onClose} disabled={pending}>取消</button>
          <button type="submit" className="wb-button wb-primary" disabled={pending || !(editor.kind === "thread" ? title.trim() : settings.name.trim())}>
            {pending ? "保存中…" : editor.kind === "thread" ? "创建 Thread" : project ? "保存设置" : "创建项目"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function ThreadPanel({
  summary, project, nativeNexusDockEnabled, onBusyChange,
}: {
  summary: ThreadSummary;
  project: Project;
  nativeNexusDockEnabled: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [loadError, setLoadError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [prompt, setPrompt] = useState("");
  const [includeContext, setIncludeContext] = useState(false);
  const [useNexusDock, setUseNexusDock] = useState(false);
  const [sendError, setSendError] = useState("");
  const [syncNotice, setSyncNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [pendingTurn, setPendingTurn] = useState<{ prompt: string; response: string } | null>(null);
  const [nativeId, setNativeId] = useState("");
  const activeOperation = useRef<{ kind: "send" | "sync"; controller: AbortController } | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const outputEnd = useRef<HTMLDivElement>(null);
  const doScroll = useRef(true);
  const sending = activeOperation.current?.kind === "send";
  const syncing = activeOperation.current?.kind === "sync";
  const nativeUrl = nativeChatLink(detail);
  const projectUrl = nativeProjectLink(detail);
  const path = threadPath(summary.id);
  const work = (detail?.thread.mode ?? summary.mode) === "work";

  useEffect(() => () => activeOperation.current?.controller.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    void request<ThreadDetail>(path, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) {
        setDetail(value);
        setPendingTurn(null);
      }
    }).catch((error) => {
      if (!controller.signal.aborted) setLoadError(errorMessage(error));
    });
    return () => controller.abort();
  }, [path, refresh, project.upstreamProjectId]);

  useEffect(() => {
    if (doScroll.current && history.current && outputEnd.current) {
      history.current.scrollTop = outputEnd.current.offsetTop;
    }
  }, [detail, pendingTurn]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = prompt.trim();
    if (!input || activeOperation.current || !detail || pendingTurn) return;
    const controller = new AbortController();
    activeOperation.current = { kind: "send", controller };
    onBusyChange(true);
    setPrompt("");
    setSendError("");
    doScroll.current = true;
    setPendingTurn({ prompt: input, response: "" });
    setIncludeContext(false);
    setUseNexusDock(false);
    try {
      const response = await fetch(API + path + "/chat", jsonRequest("POST", { prompt: input, includeContext, ...(useNexusDock ? { useNexusDock: true } : {}) }, controller.signal));
      if (!response.ok) {
        setPrompt((current) => current || input);
        throw await responseError(response);
      }
      if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
        throw new Error("服务未返回消息流，请核对会话记录。");
      }
      const completed = await readWorkbenchStream(response.body, (text) => setPendingTurn({ prompt: input, response: text }));
      setPendingTurn({ prompt: input, response: completed });
    } catch (error) {
      if (project.upstreamProjectId && !controller.signal.aborted) setPrompt((current) => current || input);
      setSendError(controller.signal.aborted ? "已停止生成。" : errorMessage(error));
    } finally {
      activeOperation.current = null;
      onBusyChange(false);
      setRefresh((current) => current + 1);
    }
  }

  async function syncChatGpt(attachId?: string) {
    if ((!attachId && !detail?.upstreamConversationId) || activeOperation.current || pendingTurn) return;
    const controller = new AbortController();
    activeOperation.current = { kind: "sync", controller };
    onBusyChange(true);
    setSyncNotice(null);
    try {
      const options = attachId ? jsonRequest("POST", { upstreamConversationId: attachId }, controller.signal)
        : { method: "POST", signal: controller.signal };
      const synced = await request<ThreadDetail & { imported: number }>(path + (attachId ? "/bind" : "/sync"), options);
      if (synced.imported) doScroll.current = true;
      setDetail(synced);
      setNativeId("");
      setLoadError("");
      setSyncNotice({
        error: false,
        text: attachId ? "已关联 ChatGPT 会话。" : synced.imported ? `已同步 ${synced.imported} 条消息。` : "没有新消息。",
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        setSyncNotice({ error: true, text: errorMessage(error) });
      }
    } finally {
      activeOperation.current = null;
      onBusyChange(false);
    }
  }

  return (
    <>
      <div className="wb-history" aria-label="消息记录" ref={history} onScroll={(event) => {
        const container = event.currentTarget;
        doScroll.current = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
      }}>
        {loadError && <div className="wb-history-state" role="alert">
          <p>{loadError}</p>
          <button className="wb-button" onClick={() => setRefresh((value) => value + 1)}>重新加载</button>
        </div>}
        {!detail && !loadError && <p className="wb-history-state" role="status">正在加载 Thread…</p>}
        {detail && detail.messages.length === 0 && !pendingTurn && !loadError && (
          <div className="wb-history-state">
            <div className="wb-thread-illustration" aria-hidden="true"><i /><i /><i /></div>
            <h2>{work ? "开始这项工作" : "开始这个 Thread"}</h2>
            <p>{work ? "从项目总览打开任务进程，再用这个 Thread 跟进。" : "发送一条消息，或随这条消息一并发送项目上下文。"}</p>
          </div>
        )}
        <div className="wb-messages">
          {detail?.messages.map((message) => <Message key={message.id} {...message} />)}
          {pendingTurn && <>
            <Message role="user" content={pendingTurn.prompt} />
            <Message role="assistant" content={pendingTurn.response} status={sending ? "streaming" : undefined} />
          </>}
          <div ref={outputEnd} />
        </div>
      </div>
      <div className="wb-compose-area">
        {sendError && <p className="wb-error" role="alert">{sendError}</p>}
        <form className="wb-compose" ref={form} onSubmit={(event) => void send(event)}>
          <label className="wb-sr-only" htmlFor="wb-prompt">输入消息</label>
          <textarea
            id="wb-prompt"
            placeholder="输入消息…"
            value={prompt}
            rows={3}
            maxLength={32_000}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                event.preventDefault();
                form.current?.requestSubmit();
              }
            }}
          />
          <div className="wb-compose-actions">
            <label className="wb-context">
              <input type="checkbox" checked={includeContext} onChange={(event) => setIncludeContext(event.target.checked)} aria-describedby={includeContext ? "wb-context-note" : undefined} />
              发送项目上下文
            </label>
            {nativeNexusDockEnabled && <label className="wb-context">
              <input type="checkbox" checked={useNexusDock} onChange={(event) => setUseNexusDock(event.target.checked)} />
              本轮使用 NexusDock App
            </label>}
            {sending ? (
              <button type="button" className="wb-button" onClick={() => activeOperation.current?.controller.abort()}>停止</button>
            ) : (
              <button type="submit" className="wb-button wb-primary" disabled={!detail || syncing || Boolean(pendingTurn) || !prompt.trim()} title="Ctrl 或 ⌘ + Enter">发送 <span aria-hidden="true">↑</span></button>
            )}
          </div>
        </form>
        <div className="wb-compose-meta">
          {work && <a href={embeddedWorkbenchPath(`/mirror/project-board?project=${encodeURIComponent(project.id)}`)}>Work · 查看任务进程</a>}
          <span>模型 {detail?.model ?? project.model ?? "auto"}</span>
          {includeContext && <span id="wb-context-note">项目提示词、记忆和已绑定的上下文文件会随本次消息发送给 ChatGPT，并可能留在会话记录里。</span>}
          {sending && <span role="status">正在接收回复…</span>}
        </div>
        {detail && (
          <div className="wb-native">
            {projectUrl && <a href={projectUrl} target={inEmbeddedWorkbench() ? "_top" : "_blank"} rel="noopener noreferrer">打开 ChatGPT Project <span aria-hidden="true">↗</span></a>}
            {detail.upstreamConversationId ? <>
              {nativeUrl && <a href={nativeUrl} target={inEmbeddedWorkbench() ? "_top" : "_blank"} rel="noopener noreferrer">在 ChatGPT 使用 NexusDock App <span aria-hidden="true">↗</span></a>}
              <button type="button" className="wb-button" disabled={sending || syncing || Boolean(pendingTurn)} onClick={() => void syncChatGpt()}>同步 ChatGPT 消息</button>
              {nativeUrl && <span>在 ChatGPT 选择 @NexusDock，等回复结束后同步。工具执行情况请查看 NexusDock 回执。</span>}
              {syncing && <span role="status">正在同步 ChatGPT 消息…</span>}
              {detail.upstreamProjectMembership === "unverified" && <span>Mirror 尚未验证此会话的项目归属。可在 ChatGPT 移动现有会话后再同步。</span>}
            </> : projectUrl ? <form onSubmit={(event) => {
              event.preventDefault();
              void syncChatGpt(nativeId.trim());
            }}>
              <label>ChatGPT 会话 ID <input value={nativeId} onChange={(event) => setNativeId(event.target.value)} maxLength={128} /></label>
              <button type="submit" className="wb-button" disabled={sending || syncing || !nativeConversationId.test(nativeId.trim())}>验证并关联</button>
            </form> : <span>先发送一条消息，关联此 Thread 与 ChatGPT 会话。</span>}
            {syncNotice && <span role={syncNotice.error ? "alert" : "status"} className={syncNotice.error ? "wb-error" : undefined}>{syncNotice.text}</span>}
          </div>
        )}
      </div>
    </>
  );
}

function Message({ role, content, status, nativeReceipts }: Omit<ThreadMessage, "id">) {
  const assistant = role === "assistant";
  const label = assistant ? "ChatGPT" : role === "user" ? "你" : role;
  return (
    <article className={`wb-message ${assistant ? "wb-assistant" : "wb-user"}`}>
      <div className="wb-message-label">{label}</div>
      {content && <div className="wb-message-text">{content}</div>}
      {Boolean(nativeReceipts?.length) && <ul aria-label="NexusDock 工具回执">
        {nativeReceipts?.map(({ tool, resultId }) =>
          <li key={resultId}>NexusDock 已返回工具回执 · <code>{tool}</code></li>
        )}
      </ul>}
      {status === "streaming" && !content && <div className="wb-message-state">等待回复…</div>}
      {status === "stopped" && <div className="wb-message-state">已停止</div>}
      {status === "interrupted" && <div className="wb-message-state">回复中断</div>}
      {status === "error" && <div className="wb-message-state">生成失败</div>}
    </article>
  );
}

export default function Workbench() {
  const embedded = inEmbeddedWorkbench();
  const [intent] = useState(() => new URLSearchParams(window.location.search));
  const [projects, setProjects] = useState<Project[]>([]);
  const [folderEnabled, setFolderEnabled] = useState(false);
  const [nexusEnabled, setNexusEnabled] = useState(false);
  const [nativeNexusDockEnabled, setNativeNexusDockEnabled] = useState(false);
  const [legacyThreadRestoreEnabled, setLegacyThreadRestoreEnabled] = useState(false);
  const [showNexusStatus, setShowNexusStatus] = useState(false);
  const [selectedThread, setSelectedThread] = useState(() => new URLSearchParams(window.location.search).get("thread"));
  const [selectedProject, setSelectedProject] = useState<string | null>(() => intent.get("project"));
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [restoreProject, setRestoreProject] = useState<Project | null>(null);
  const [mobileNav, setMobileNav] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const appliedIntent = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError("");
    void request<{ projects: Project[]; folderEnabled: boolean; nexusEnabled?: boolean; nativeNexusDockEnabled?: boolean; legacyThreadRestoreEnabled?: boolean }>("/projects", { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) {
        setProjects(data.projects);
        setFolderEnabled(data.folderEnabled);
        setNexusEnabled(Boolean(data.nexusEnabled));
        setNativeNexusDockEnabled(Boolean(data.nativeNexusDockEnabled));
        setLegacyThreadRestoreEnabled(Boolean(data.legacyThreadRestoreEnabled));
        setLoading(false);
      }
    }).catch((error) => {
      if (!controller.signal.aborted) {
        setLoadError(errorMessage(error));
        setLoading(false);
      }
    });
    document.title = "Mirror · 项目工作台";
    return () => controller.abort();
  }, [loadAttempt]);

  const threadProject = projects.find((project) => project.threads.some((thread) => thread.id === selectedThread));
  const project = threadProject ?? projects.find((item) => item.id === selectedProject) ?? projects[0];
  const summary = threadProject?.threads.find((thread) => thread.id === selectedThread);
  const missingThread = Boolean(selectedThread && !summary && !loading && !loadError);

  useEffect(() => {
    if (loading || loadError || appliedIntent.current) return;
    appliedIntent.current = true;
    const requested = projects.find((item) => item.id === intent.get("project"));
    const next = intent.get("new");
    if (next === "project") setEditor({ kind: "project" });
    if (next === "1" && requested) {
      const mode = intent.get("mode");
      setEditor({ kind: "thread", project: requested, mode: mode === "chat" || mode === "work" ? mode : undefined,
        taskId: intent.get("task") ?? undefined });
    }
  }, [loading, loadError, projects, intent]);

  function choose(projectId: string, threadId: string | null) {
    setSelectedProject(projectId);
    setSelectedThread(threadId);
    replaceThreadInUrl(threadId, projectId);
    setMobileNav(false);
  }

  return (
    <div className={`wb-app${embedded ? " wb-embedded" : ""}`} lang="zh-CN">
      {!embedded && <header className="wb-topbar">
        <div className="wb-brand">
          <div className="wb-mark" aria-hidden="true"><i /><i /></div>
          <span>Mirror</span>
          <span className="wb-brand-divider" aria-hidden="true" />
          <span className="wb-app-name">项目工作台</span>
        </div>
        <nav className="wb-top-links" aria-label="Mirror">
          <a href="/mirror/project-board">项目总览</a>
          {nexusEnabled && <button type="button" className="wb-button" onClick={() => setShowNexusStatus(true)}>查询 NexusDock</button>}
          <a href="/mirror/playground">Playground</a>
          <a href="https://chatgpt.com/" target="_blank" rel="noopener noreferrer">ChatGPT <span aria-hidden="true">↗</span></a>
        </nav>
      </header>}
      <aside className={`wb-sidebar ${mobileNav ? "wb-sidebar-open" : ""}`} id="wb-sidebar" aria-label="项目与 Thread">
        <div className="wb-sidebar-head">
          <h2>项目</h2>
          <button type="button" className="wb-button wb-new-project" disabled={Boolean(loadError) || loading || busy} onClick={() => setEditor({ kind: "project" })}>
            <span aria-hidden="true">＋</span> 新建项目
          </button>
        </div>
        <nav className="wb-project-nav" aria-label="项目列表">
          {loading && <p className="wb-sidebar-empty" role="status">正在加载项目…</p>}
          {!loading && !loadError && !projects.length && <p className="wb-sidebar-empty">暂无项目</p>}
          {projects.map((item) => {
            const selected = project?.id === item.id;
            return (
              <section key={item.id} className={`wb-project-group ${selected ? "wb-project-selected" : ""}`}>
                <button type="button" className="wb-project-choice" disabled={busy} onClick={() => choose(item.id, null)}>
                  <span className="wb-folder-icon" aria-hidden="true" />
                  <span className="wb-nav-title">{item.name}</span>
                </button>
                {item.threads.map((thread) => (
                  <button
                    type="button"
                    key={thread.id}
                    className="wb-thread-choice"
                    aria-current={selectedThread === thread.id ? "page" : undefined}
                    disabled={busy}
                    onClick={() => choose(item.id, thread.id)}
                  >
                    <span className="wb-thread-dot" aria-hidden="true" />
                    <span className="wb-nav-title">{thread.title}</span>
                    {thread.mode === "work" && <small>Work</small>}
                  </button>
                ))}
              </section>
            );
          })}
        </nav>
      </aside>
      <main className="wb-main">
        <div className="wb-toolbar">
          {embedded && <a className="wb-button" href={embeddedWorkbenchPath(`/mirror/project-board${project ? `?project=${encodeURIComponent(project.id)}` : ""}`)}>返回项目进度</a>}
          <button type="button" className="wb-button wb-mobile-toggle" aria-expanded={mobileNav} aria-controls="wb-sidebar" onClick={() => setMobileNav(!mobileNav)}>项目列表</button>
          <div className="wb-heading">
            {summary && <p className="wb-project-name">{project?.name}</p>}
            <h1>{summary?.title ?? project?.name ?? "项目工作台"}</h1>
          </div>
          {project && <div className="wb-toolbar-actions">
            <button type="button" className="wb-button" disabled={busy} onClick={() => setEditor({ kind: "project", project })}>项目设置</button>
            <button type="button" className="wb-button wb-new-thread" disabled={busy} onClick={() => setEditor({ kind: "thread", project })}>
              <span aria-hidden="true">＋</span> 新建 Thread
            </button>
          </div>}
        </div>
        {loadError ? (
          <div className="wb-overview" role="alert">
            <h2>无法加载项目</h2>
            <p>{loadError}</p>
            <button type="button" className="wb-button" onClick={() => setLoadAttempt((value) => value + 1)}>重新加载</button>
          </div>
        ) : summary && project ? (
          <ThreadPanel key={summary.id} summary={summary} project={project} nativeNexusDockEnabled={nativeNexusDockEnabled} onBusyChange={setBusy} />
        ) : !loading && (
          <div className="wb-overview">
            <div className="wb-thread-illustration" aria-hidden="true"><i /><i /><i /></div>
            <h2>{missingThread ? "找不到此 Thread" : project ? "选择或新建 Thread" : "创建第一个项目"}</h2>
            <p>{project ? "在项目里保存会话，随时回到同一个 Thread 继续。" : "用项目文件夹、提示词和记忆组织你的 ChatGPT 会话。"}</p>
            {!project && <button type="button" className="wb-button wb-primary" onClick={() => setEditor({ kind: "project" })}>创建项目</button>}
            {project?.upstreamProjectId && legacyThreadRestoreEnabled && (
              <button type="button" className="wb-button" onClick={() => setRestoreProject(project)}>恢复原有 Thread</button>
            )}
          </div>
        )}
      </main>
      {editor && <ProjectEditor
        editor={editor}
        folderEnabled={folderEnabled}
        onClose={() => setEditor(null)}
        onProject={(saved, creating) => {
          setProjects((existing) => creating
            ? [...existing, { ...saved, threads: saved.threads ?? [] }]
            : existing.map((item) => item.id === saved.id ? { ...item, ...saved, threads: saved.threads ?? item.threads } : item));
          if (creating) choose(saved.id, null);
        }}
        onThread={(projectId, thread) => {
          setProjects((existing) => existing.map((item) => item.id === projectId ? { ...item, threads: [thread, ...item.threads] } : item));
          choose(projectId, thread.id);
        }}
      />}
      {restoreProject && <RestoreThreadsDialog project={restoreProject} onClose={() => setRestoreProject(null)}
        onRestored={(threads) => setProjects((existing) => existing.map((item) => {
          if (item.id !== restoreProject.id) return item;
          const ids = new Set(threads.map(({ id }) => id));
          return { ...item, threads: [...threads, ...item.threads.filter(({ id }) => !ids.has(id))] };
        }))}
        onOpen={(id) => {
          choose(restoreProject.id, id);
          setRestoreProject(null);
        }}
      />}
      {showNexusStatus && <NexusStatusDialog onClose={() => setShowNexusStatus(false)} />}
    </div>
  );
}
