import { useEffect, useState, type FormEvent } from "react";
import { embeddedWorkbenchPath, inEmbeddedWorkbench } from "./workbench-embedded.js";
import LocalAgentProfile from "./LocalAgentProfile.js";
import ProjectBoardActivity, { type ActivityChat } from "./ProjectBoardActivity.js";

type Period = "day" | "week" | "month" | "all";
type TaskState = "planned" | "in_progress" | "blocked" | "review" | "completed";
type RelationKind = "depends_on" | "affects" | "related";
type Task = {
  id: string; projectId: string; title: string; state: TaskState; progress: number;
  dueDate: string | null; threadId: string | null; updatedAt: string; followUpThreadIds?: string[];
};
type Thread = { id: string; title: string; upstreamConversationId: string | null; lastUserMessageAt?: string | null };
type Project = {
  id: string; name: string; upstreamProjectId: string | null; threads: Thread[];
  repository: string | null; branch: string; localCommit: string | null;
};
type Relation = { sourceId: string; targetId: string; kind: RelationKind; summary: string; updatedAt: string };
type NativeTaskQuery = { nodeId: string; taskId: string; resultId: string; recordedAt: string };
type Snapshot = { projects: Project[]; tasks: Task[]; relations: Relation[];
  coordination?: { threadId: string; title: string; nativePath: string; taskQueries?: NativeTaskQuery[] } };
type NativeConversation = { id: string; title: string; updatedAt: string; upstreamProjectId: string | null; nativePath: string };
type ConversationMatch = { id: string; title: string; projectId?: string; href: string; native: boolean };
type UnlinkedDiscussion = { id: string; title: string; updatedAt: string; href: string } &
  ({ native: false; projectId: string } | { native: true; projectId?: string; upstreamProjectId: string | null });
type RemoteStatus = { state: string; remoteCommit?: string; localCommit?: string; checkedAt: string };
type OfficialSummary = { taskId: string; title: string;
  status: "active" | "completed" | "blocked" | "cancelled" | "unknown"; phase?: string; stepTitle?: string;
  completedSteps: number; totalSteps: number;
  review: string; observedAt?: string; updatedAt?: string; requiresApproval?: boolean;
  watchdog?: { state: string; reason: string; observedAt: string } };
type OfficialTask = OfficialSummary & { projectId: string; nodeId?: string; threadId?: string | null;
  localTaskId?: string | null; dueDate?: string | null; stepId?: string | null; stepStatus?: string | null;
  connectionAuthorization?: "device_access" | "connection";
  available: boolean; enabled: boolean; officialProjectVerified: boolean; followBlockedBy?: TaskFollowHold | null; executorCheckAt?: string; };
type UnassignedTask = OfficialSummary & { nodeId: string; nodeName: string };
type InventorySource = { nodeId: string; name: string; state: "read" | "offline" | "unavailable"; observedAt: string; limitReached: boolean;
  authorization?: "device_access" | "connection" };
type NexusAuthorization = "account_unverified" | "not_configured" | "device_authorization_required" | "verifying_device_access" | "task_access_denied" |
  "pending" | "authorization_required" | "configured" | "ready";
type TaskFollowHold = "approval_required" | "evidence_unavailable" | "project_unverified" | "checkpoint_unavailable";
type ScheduleHold = "scheduler_unconfigured" | "coordination_unverified" | "receipt_review" | "core_selection_unverified";
type BoardRow = { id: string; projectId: string | null; title: string; state: TaskState | "unknown" | "cancelled";
  progress: number | null; threadId?: string | null; dueDate?: string | null; official?: OfficialTask; follow?: FollowTask;
  updatedAt?: string; discussionPending?: boolean; unassigned?: UnassignedTask; followUpThreadIds?: string[] };
type BoardFilter = "all" | "in_progress" | "attention" | "approval" | "discussion" | "ready" | "delegated" | "completed" | "unassigned";
type ScheduledReceipt = { resultId: string; callId: string; action?: string };
type FollowTask = {
  projectId: string; taskId: string; nodeId: string; stepId: string; batchId: string; state: string; reason: string | null;
  updatedAt: string; receipts: ScheduledReceipt[]; coordinationPath?: string | null; retryable?: boolean;
  source?: "nexus_core";
  reportedOutcome?: keyof typeof agentOutcomeLabels;
};
type FollowSnapshot = { configured: boolean; holdReason?: ScheduleHold; conversationId?: string; intervalSeconds?: number; tasks: FollowTask[] };
type CoreFollowStatus = Pick<FollowSnapshot, "configured" | "holdReason">;
type BriefItem = { id: string; projectId: string | null; title: string; status: string; dueDate?: string | null; threadId?: string | null;
  progress?: number | null; observedAt?: string; followReason?: "receipt_review" | "executor_unverified" | keyof typeof agentOutcomeLabels;
  coordinationPath?: string | null };
type BriefReport = { day: string; generatedAt: string; completed: BriefItem[]; inProgress?: BriefItem[];
  attention: BriefItem[]; weekDue: BriefItem[]; overdue: BriefItem[] };
type BriefSnapshot = { configured: boolean; timeZone?: string; time?: string; brief?: BriefReport | null };

const taskStates: Record<TaskState, string> = { planned: "待继续", in_progress: "进行中", blocked: "阻塞", review: "待验收", completed: "已完成" };
const agentOutcomeLabels = { running: "执行器仍在运行", waiting_approval: "等待授权", awaiting_review: "等待验收",
  blocked: "遇到阻塞", executor_unknown: "需要核实执行器", no_change: "已检查断点" };
const executorReviewLabel = "执行器待核实";
const relationNames: Record<RelationKind, string> = { depends_on: "依赖", affects: "影响", related: "相关" };
const periods: Record<Period, string> = { day: "今日", week: "本周", month: "本月", all: "全部" };
const evidenceStates: Record<string, string> = { synced: "已同步", ahead: "有提交待推送", behind: "本地版本落后", diverged: "提交已分叉", unverified: "状态未核实", remote_only: "已核实远端，缺本地提交", different: "远端与登记版本不同" };

async function boardRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch("/api/workbench/board" + path, options);
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(typeof payload?.error === "string" ? payload.error : `请求失败（${response.status}）`);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

function change(method: string, value: unknown): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

function dateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function isToday(timestamp: string, today: Date): boolean {
  const date = new Date(timestamp);
  return date <= today && dateKey(date) === dateKey(today);
}

function unlinkedDiscussions(snapshot: Snapshot, rows: BoardRow[], recent: NativeConversation[], today: Date): UnlinkedDiscussion[] {
  const linked = new Set(rows.flatMap(({ threadId, followUpThreadIds }) => [threadId, ...(followUpThreadIds ?? [])]));
  linked.add(snapshot.coordination?.threadId);
  const handled = new Set<string>();
  const projectIds = new Map(snapshot.projects.filter((project) => project.upstreamProjectId)
    .map((project) => [project.upstreamProjectId, project.id]));
  const local = snapshot.projects.flatMap((project) => project.threads.flatMap((thread) => {
    const tracked = linked.has(thread.id);
    const updatedAt = thread.lastUserMessageAt;
    const discussed = updatedAt && isToday(updatedAt, today);
    if ((tracked || discussed) && thread.upstreamConversationId) handled.add(thread.upstreamConversationId);
    if (tracked || !updatedAt || !discussed) return [];
    return [{ id: thread.id, title: thread.title, updatedAt, projectId: project.id,
      href: existingThreadUrl(thread.id), native: false as const }];
  }));
  const native = recent.filter((item) => !handled.has(item.id) && isToday(item.updatedAt, today))
    .map((item) => ({ id: item.id, title: item.title, updatedAt: item.updatedAt,
      projectId: projectIds.get(item.upstreamProjectId), upstreamProjectId: item.upstreamProjectId,
      href: item.nativePath, native: true as const }));
  return [...local, ...native].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

function activityChats(snapshot: Snapshot, rows: BoardRow[], recent: NativeConversation[]): ActivityChat[] {
  const stateOrder = ["blocked", "review", "in_progress", "planned", "unknown", "completed", "cancelled"] as const;
  const states = new Map<string, { rank: number; approval?: string }>();
  for (const row of rows) {
    const rank = stateOrder.indexOf(row.state);
    const approval = row.official?.requiresApproval ? "待授权" : approvalLabel(row.official?.connectionAuthorization);
    for (const id of [row.threadId, ...(row.followUpThreadIds ?? [])]) {
      if (!id) continue;
      const stored = states.get(id);
      if (!stored || rank < stored.rank) states.set(id, { rank, approval: approval ?? stored?.approval });
      else if (approval && !stored.approval) stored.approval = approval;
    }
  }
  const remaining = new Map(recent.map((item) => [item.id, item]));
  const projectNames = new Map(snapshot.projects.filter((p) => p.upstreamProjectId).map((p) => [p.upstreamProjectId, p.name]));
  const activity: ActivityChat[] = [];
  for (const project of snapshot.projects) {
    for (const thread of project.threads) {
      const native = thread.upstreamConversationId ? remaining.get(thread.upstreamConversationId) : undefined;
      if (thread.upstreamConversationId) remaining.delete(thread.upstreamConversationId);
      if (thread.id === snapshot.coordination?.threadId) continue;
      const updatedAt = Date.parse(native?.updatedAt ?? "") > (Date.parse(thread.lastUserMessageAt ?? "") || 0)
        ? native?.updatedAt : thread.lastUserMessageAt;
      if (!updatedAt) continue;
      const record = states.get(thread.id);
      const state = record ? stateOrder[record.rank] : undefined;
      activity.push({ key: thread.id, title: thread.title, href: existingThreadUrl(thread.id), updatedAt, project: project.name,
        closed: state === "completed" || state === "cancelled",
        status: record?.approval ?? (state === "cancelled" ? "已取消" : state === "unknown" ? "待核实" : state ? taskStates[state] : "待关联任务") });
    }
  }
  for (const item of remaining.values()) {
    activity.push({ key: item.id, title: item.title, href: item.nativePath, updatedAt: item.updatedAt,
      project: projectNames.get(item.upstreamProjectId), status: "待关联任务", native: true });
  }
  return activity;
}

function inPeriod(task: Pick<BoardRow, "dueDate">, period: Period, today: Date): boolean {
  if (period === "all") return true;
  if (!task.dueDate) return false;
  if (period === "day") return task.dueDate === dateKey(today);
  if (period === "month") return task.dueDate.slice(0, 7) === dateKey(today).slice(0, 7);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7));
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
  return task.dueDate >= dateKey(start) && task.dueDate <= dateKey(end);
}

function threadUrl(projectId: string, taskId?: string): string {
  const query = new URLSearchParams({ project: projectId, new: "1" });
  if (taskId) query.set("task", taskId);
  return embeddedWorkbenchPath(`/mirror/workbench?${query}`);
}

function existingThreadUrl(id: string): string {
  return embeddedWorkbenchPath(`/mirror/workbench?thread=${encodeURIComponent(id)}`);
}

function originalConversationId(value: string): string | undefined {
  try {
    const url = new URL(value, window.location.origin);
    if (url.username || url.password ||
      (url.origin !== window.location.origin && url.origin !== "https://chatgpt.com")) return;
    return /^\/(?:g\/g-p-[a-f0-9]{32}(?:-[^/]+)?\/)?c\/([A-Za-z0-9_-]{1,128})\/?$/.exec(url.pathname)?.[1];
  } catch {
    return;
  }
}

function lookupTerms(query: string): string[] {
  const value = query.trim();
  if (!value) return [];
  let id = originalConversationId(value);
  if (!id && value.includes("/mirror/workbench?")) {
    try {
      const url = new URL(value, window.location.origin);
      if (url.origin === window.location.origin && url.pathname === "/mirror/workbench") {
        id = url.searchParams.get("thread") ?? undefined;
      }
    } catch {
      // Keep the original text when it is not a URL.
    }
  }
  return (id || value).normalize("NFKC").toLowerCase().split(/\s+/);
}

function textMatches(terms: string[], ...fields: (string | null | undefined)[]): boolean {
  if (!terms.length) return true;
  const searchable = fields.join("\n").normalize("NFKC").toLowerCase();
  return terms.every((term) => searchable.includes(term));
}

function matchingConversations(snapshot: Snapshot, recent: NativeConversation[], terms: string[]): ConversationMatch[] {
  const recentById = new Map(recent.map((item) => [item.id, item]));
  const localIds = new Set<string>();
  const nativeProjects = new Map(snapshot.projects.flatMap(({ id, upstreamProjectId, name }) =>
    upstreamProjectId ? [[upstreamProjectId, { id, name }] as const] : []));
  const local = snapshot.projects.flatMap((project) => project.threads.flatMap((thread) => {
    const upstream = thread.upstreamConversationId;
    if (upstream) localIds.add(upstream);
    const alternateTitle = upstream ? recentById.get(upstream)?.title : undefined;
    return textMatches(terms, thread.title, alternateTitle, thread.id, upstream, project.name, project.upstreamProjectId)
      ? [{ id: thread.id, title: thread.title, projectId: project.id, href: existingThreadUrl(thread.id), native: false }]
      : [];
  }));
  const native = recent.flatMap((item) => {
    const project = item.upstreamProjectId ? nativeProjects.get(item.upstreamProjectId) : undefined;
    return !localIds.has(item.id) && textMatches(terms, item.title, item.id, item.upstreamProjectId, project?.name)
      ? [{ id: item.id, title: item.title, projectId: project?.id, href: item.nativePath, native: true }]
      : [];
  });
  return [...local, ...native];
}

function projectPath(id: string): string { return `/projects/${encodeURIComponent(id)}`; }
function taskPath(id: string): string { return `/tasks/${encodeURIComponent(id)}`; }

function repositoryUrl(value: string | null): string | undefined {
  if (!value) return;
  const slug = value.replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "");
  if (/^[\w.-]+\/[\w.-]+$/.test(slug)) return `https://github.com/${slug}`;
}

const boardStates = { ...taskStates, unknown: "待核实", cancelled: "已取消" };

function State({ state }: { state: BoardRow["state"] }) {
  return <span className={`pb-state pb-${state}`}>{boardStates[state]}</span>;
}

function Progress({ value }: { value: number | null }) {
  return <span className="pb-progress">
    {value === null ? <span>未知</span> : <><progress aria-label="开发进度" value={value} max={100} /><strong>{value}%</strong></>}
  </span>;
}

function TaskEditor({ task, project, onSave, onCancel }: {
  task: Task | null; project: Project; onSave: () => void; onCancel: () => void;
}) {
  const [state, setState] = useState<TaskState>(task?.state ?? "planned");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true);
    setError("");
    try {
      await boardRequest(task ? taskPath(task.id) : projectPath(project.id) + "/tasks", change(task ? "PATCH" : "POST", {
        title: String(fields.get("title") ?? "").trim(), state,
        progress: state === "completed" ? 100 : Number(fields.get("progress") ?? 0),
        dueDate: fields.get("dueDate") || null, threadId: fields.get("threadId") || null,
      }));
      onSave();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "任务保存失败");
    } finally { setPending(false); }
  }
  return <form className="pb-form" onSubmit={(event) => void save(event)} aria-label={task ? "编辑任务" : "新建任务"}>
    <label>任务名称<input name="title" required maxLength={120} defaultValue={task?.title} /></label>
    <label>状态<select value={state} onChange={(event) => setState(event.target.value as TaskState)}>
      {Object.entries(taskStates).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    <label>完成度<input name="progress" type="number" min={0} max={100} step={1} defaultValue={task?.progress ?? 0} disabled={state === "completed"} /></label>
    <label>计划日期<input name="dueDate" type="date" defaultValue={task?.dueDate ?? ""} /></label>
    <label>关联 Thread<select name="threadId" defaultValue={task?.threadId ?? ""}>
      <option value="">暂未绑定</option>{project.threads.map((thread) => <option key={thread.id} value={thread.id}>{thread.title}</option>)}
    </select></label>
    {error && <p className="pb-error" role="alert">{error}</p>}
    <div className="pb-actions"><button type="submit" className="pb-primary" disabled={pending}>保存任务</button><button type="button" onClick={onCancel}>取消</button></div>
  </form>;
}

function ConversationTaskEditor({ discussion, projects, onSave, onCancel }: {
  discussion: UnlinkedDiscussion; projects: Project[]; onSave: (task: Task) => void; onCancel: () => void;
}) {
  const available = discussion.native ? projects.filter((project) => project.upstreamProjectId === discussion.upstreamProjectId) : [];
  const [projectId, setProjectId] = useState(discussion.projectId ?? available[0]?.id ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const selectedProject = projects.find((project) => project.id === projectId);
  const canCreateProject = discussion.native && (!discussion.upstreamProjectId || available.length === 0);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = new FormData(event.currentTarget);
    const fields = { title: String(form.get("title") ?? "").trim(), dueDate: form.get("dueDate") || null };
    const body = discussion.native
      ? { ...fields, source: { upstreamConversationId: discussion.id }, project: projectId ? { id: projectId } :
        { name: String(form.get("projectName") ?? "").trim(), upstreamProjectId: discussion.upstreamProjectId } }
      : { ...fields, source: { threadId: discussion.id } };
    setSaving(true);
    setError("");
    try {
      onSave(await boardRequest<Task>("/conversation-tasks", change("POST", body)));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "任务登记失败");
    } finally {
      setSaving(false);
    }
  }

  return <form className="pb-form" onSubmit={(event) => void save(event)} aria-label="从对话登记任务">
    <label>任务名称<input name="title" required maxLength={120} defaultValue={discussion.title.slice(0, 120)} /></label>
    {discussion.native && available.length > 0
      ? <label>归属项目<select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
        {available.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        {canCreateProject && <option value="">在看板里新增项目</option>}
      </select></label>
      : selectedProject && <p className="pb-meta">归属项目 · {selectedProject.name}</p>}
    {canCreateProject && !projectId && <label>看板项目名称<input name="projectName" required maxLength={120} /></label>}
    <label>计划日期<input name="dueDate" type="date" /></label>
    {error && <p className="pb-error" role="alert">{error}</p>}
    <div className="pb-actions"><button type="submit" className="pb-primary" disabled={saving}>保存任务</button>
      <button type="button" onClick={onCancel} disabled={saving}>取消</button></div>
  </form>;
}

function TaskConversationEditor({ taskId, threads, followUp, onSave, onCancel }: {
  taskId: string; threads: Thread[]; followUp?: boolean; onSave: () => void; onCancel: () => void;
}) {
  const [threadId, setThreadId] = useState("");
  const label = followUp ? "跟进对话" : "原对话";
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const fields = new FormData(event.currentTarget);
    const upstreamConversationId = threadId ? undefined : originalConversationId(String(fields.get("conversation") ?? "").trim());
    if (!threadId && !upstreamConversationId) {
      setError(`请粘贴 Mirror 或 ChatGPT 的${label}链接。`);
      return;
    }
    setSaving(true);
    setError("");
    try {
      await boardRequest(taskPath(taskId) + (followUp ? "/follow-up-conversations" : "/original-conversation"),
        change("PUT", threadId ? { threadId } : { upstreamConversationId }));
      onSave();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : `${label}关联失败`);
    } finally {
      setSaving(false);
    }
  }

  return <form className="pb-form pb-original-conversation" onSubmit={(event) => void save(event)} aria-label={`关联任务的${label}`}>
    {threads.length > 0 && <label>项目对话<select value={threadId} onChange={(event) => setThreadId(event.target.value)}>
      <option value="">粘贴{label}链接</option>
      {threads.map((thread) => <option key={thread.id} value={thread.id}>{thread.title}</option>)}
    </select></label>}
    {!threadId && <label>{label}链接<input name="conversation" required maxLength={2048} autoComplete="off" spellCheck={false} /></label>}
    {error && <p className="pb-error" role="alert">{error}</p>}
    <div className="pb-actions"><button type="submit" className="pb-primary" disabled={saving}>保存关联</button>
      <button type="button" onClick={onCancel} disabled={saving}>取消</button></div>
  </form>;
}

function AssignOfficialTask({ task, projects, localPlans, preparationThread, onSave, onCancel }: {
  task: UnassignedTask; projects: Project[]; localPlans: Task[]; preparationThread?: string;
  onSave: (task: Task) => void; onCancel: () => void;
}) {
  const [projectId, setProjectId] = useState("");
  const [threadId, setThreadId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const plans = localPlans.filter((plan) => plan.projectId === projectId);
  const origins = projects.flatMap((project) => project.threads.filter(({ id }) => id !== preparationThread)
    .map((thread) => ({ id: thread.id, title: `${project.name} · ${thread.title}` })));

  async function assign(destination: { threadId: string } | { upstreamConversationId: string } | { projectId: string; localTaskId?: FormDataEntryValue }) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      onSave(await boardRequest<Task>("/official/assign", change("POST", { taskId: task.taskId, nodeId: task.nodeId, ...destination })));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "任务关联失败");
    } finally { setSaving(false); }
  }

  function linkOrigin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (threadId) { void assign({ threadId }); return; }
    const value = String(new FormData(event.currentTarget).get("conversation") ?? "").trim();
    const upstreamConversationId = originalConversationId(value);
    if (!upstreamConversationId) { setError("请粘贴 Mirror 或 ChatGPT 的原对话链接。"); return; }
    void assign({ upstreamConversationId });
  }

  return <section className="pb-task-evidence pb-official-intake" aria-label="任务入口">
    <form className="pb-form pb-original-conversation" onSubmit={linkOrigin} aria-label="关联正式任务的原对话">
      <p className="pb-meta">关联原对话时，Mirror 会识别它所属的项目。</p>
      {origins.length > 0 && <label>已有对话<select value={threadId} onChange={(event) => setThreadId(event.target.value)}>
        <option value="">粘贴原对话链接</option>
        {origins.map((origin) => <option key={origin.id} value={origin.id}>{origin.title}</option>)}
      </select></label>}
      {!threadId && <label>原对话链接<input name="conversation" required maxLength={2048} autoComplete="off" spellCheck={false} /></label>}
      <div className="pb-actions">
        <button type="submit" className="pb-primary" disabled={saving}>关联原对话</button>
        <button type="button" onClick={onCancel} disabled={saving}>收起</button>
      </div>
    </form>
    {error && <p className="pb-error" role="alert">{error}</p>}
    {projects.length > 0 && <details><summary>手动分组</summary>
      <form className="pb-form" onSubmit={(event) => {
        event.preventDefault();
        if (projectId) void assign({ projectId, localTaskId: new FormData(event.currentTarget).get("localTaskId") || undefined });
      }} aria-label="手动分组">
        <label>项目<select required value={projectId} onChange={(event) => setProjectId(event.target.value)}>
          <option value="">选择项目</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        {plans.length > 0 && <label>关联已有计划<select key={projectId} name="localTaskId">
          <option value="">保存为独立任务</option>
          {plans.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>}
        <button type="submit" disabled={saving || !projectId}>保存分组</button>
      </form>
    </details>}
  </section>;
}

function Repository({ project, reload, compact = false }: { project: Project; reload: () => void; compact?: boolean }) {
  const [evidence, setEvidence] = useState<RemoteStatus | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const link = repositoryUrl(project.repository);

  async function inspect() {
    setPending(true);
    setError("");
    try { setEvidence(await boardRequest<RemoteStatus>(projectPath(project.id) + "/github")); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "GitHub 状态未核实"); }
    finally { setPending(false); }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true);
    setError("");
    try {
      await boardRequest(projectPath(project.id), change("PATCH", {
        repository: String(fields.get("repository") ?? "").trim() || null,
        branch: String(fields.get("branch") ?? "").trim() || "main",
        localCommit: String(fields.get("localCommit") ?? "").trim() || null,
      }));
      setEvidence(null);
      reload();
    } catch (failure) { setError(failure instanceof Error ? failure.message : "仓库设置保存失败"); }
    finally { setPending(false); }
  }

  return <div className="pb-repository">
    <div className="pb-actions">
      {link ? <a href={link} target="_blank" rel="noopener noreferrer">{project.repository} · {project.branch} ↗</a>
        : <span>{project.repository ?? "未登记 GitHub 仓库"}</span>}
      {link && <button type="button" onClick={() => void inspect()} disabled={pending}>{pending ? "正在核对…" : "核对 GitHub"}</button>}
    </div>
    {link && <p className="pb-meta">{evidence ? evidenceStates[evidence.state] ?? "状态未核实" : "待核对"}
      {project.localCommit && <> · 登记提交 <code>{project.localCommit.slice(0, 9)}</code></>}
      {evidence?.remoteCommit && <> · 远端提交 <code>{evidence.remoteCommit.slice(0, 9)}</code></>}
      {evidence?.checkedAt && <> · {new Date(evidence.checkedAt).toLocaleString()}</>}
    </p>}
    {!compact && <details><summary>仓库设置</summary><form className="pb-form" onSubmit={(event) => void save(event)}>
      <label>GitHub 仓库<input name="repository" placeholder="owner/repository" defaultValue={project.repository ?? ""} /></label>
      <label>分支<input name="branch" defaultValue={project.branch} required /></label>
      <label>本地提交 SHA<input name="localCommit" defaultValue={project.localCommit ?? ""} /></label>
      <div className="pb-actions"><button type="submit" disabled={pending}>保存仓库设置</button></div>
    </form></details>}
    {error && <p className="pb-error" role="alert">{error}</p>}
  </div>;
}

function ProjectDetail({ project, snapshot, reload, select }: {
  project: Project; snapshot: Snapshot; reload: () => void; select: (id: string) => void;
}) {
  const [editing, setEditing] = useState<Task | null | undefined>();
  const [relationError, setRelationError] = useState("");
  const [savingRelation, setSavingRelation] = useState(false);
  const tasks = snapshot.tasks.filter((task) => task.projectId === project.id);
  const relations = snapshot.relations.filter(({ sourceId, targetId }) => sourceId === project.id || targetId === project.id);
  const others = snapshot.projects.filter((item) => item.id !== project.id);

  async function saveRelation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setSavingRelation(true);
    setRelationError("");
    try {
      await boardRequest(projectPath(project.id) + `/relations/${encodeURIComponent(String(data.get("targetId")))}`,
        change("PUT", { kind: data.get("kind"), summary: String(data.get("summary") ?? "").trim() }));
      reload();
    } catch (failure) { setRelationError(failure instanceof Error ? failure.message : "项目关联保存失败"); }
    finally { setSavingRelation(false); }
  }

  return <article className="pb-panel pb-detail" aria-label={`${project.name}项目详情`}>
    <header className="pb-row"><div><h2>{project.name}</h2>
      <p className="pb-meta">{project.upstreamProjectId ? `ChatGPT Project · ${project.upstreamProjectId}` : "未绑定 ChatGPT Project"}</p></div>
    </header>
    <section className="pb-section" aria-label="项目对话">
      <div className="pb-row"><h3>对话</h3>
        <a className="pb-button" href={threadUrl(project.id)}>新建对话</a>
      </div>
      {project.threads.length ? <ul className="pb-threads">{project.threads.map((thread) => <li key={thread.id}>
        <a href={existingThreadUrl(thread.id)}>{thread.title}<span aria-hidden="true">›</span></a>
      </li>)}</ul> : <p className="pb-meta">暂无对话。</p>}
    </section>
    <section className="pb-section"><div className="pb-row"><h3>任务进程</h3><button type="button" onClick={() => setEditing(null)}>新建任务</button></div>
      {editing !== undefined && <TaskEditor key={editing?.id ?? "new"} task={editing} project={project} onCancel={() => setEditing(undefined)} onSave={() => { setEditing(undefined); reload(); }} />}
      {!tasks.length && <p className="pb-meta">这个项目还没有任务。</p>}
      <ul className="pb-task-list">{tasks.map((task) => <li key={task.id}>
        <div><strong>{task.title}</strong><small>{task.dueDate ?? "未安排日期"}</small></div>
        <State state={task.state} /><Progress value={task.progress} />
        <div className="pb-actions">
          {task.threadId ? <a href={existingThreadUrl(task.threadId)}>查看对话</a> : task.state !== "completed" &&
            <a href={threadUrl(project.id, task.id)}>新建关联对话</a>}
          <button type="button" onClick={() => setEditing(task)}>编辑</button>
        </div>
      </li>)}</ul>
    </section>
    <details className="pb-project-settings"><summary>项目资料与设置</summary>
    <section className="pb-section"><h3>项目关联</h3>
      {!relations.length && <p className="pb-meta">尚未添加跨项目关联。</p>}
      <div className="pb-relation-tree">{relations.map((relation) => {
        const outgoing = relation.sourceId === project.id;
        const connected = snapshot.projects.find((item) => item.id === (outgoing ? relation.targetId : relation.sourceId));
        if (!connected) return null;
        return <details key={`${relation.sourceId}/${relation.targetId}/${relation.kind}`}><summary>
          <span className="pb-relation-arrow">{outgoing ? "→" : "←"} {relationNames[relation.kind]}</span><strong>{connected.name}</strong>
        </summary><p>{relation.summary || "暂无关联摘要"}</p><small className="pb-meta">{new Date(relation.updatedAt).toLocaleString()}</small>
          <Repository project={connected} compact reload={reload} />
          <button type="button" onClick={() => select(connected.id)}>查看关联项目</button>
        </details>;
      })}</div>
      {others.length > 0 && <details><summary>添加项目关联</summary><form className="pb-form" onSubmit={(event) => void saveRelation(event)}>
        <label>关联项目<select name="targetId" required>{others.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label>关系<select name="kind">{Object.entries(relationNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label>摘要<input name="summary" maxLength={650} /></label>
        <div className="pb-actions"><button type="submit" disabled={savingRelation}>保存关联</button></div>
      </form></details>}
      {relationError && <p className="pb-error" role="alert">{relationError}</p>}
    </section>
    <section className="pb-section"><h3>GitHub 同步</h3><Repository key={project.id} project={project} reload={reload} /></section>
    <LocalAgentProfile projectId={project.id} />
    </details>
  </article>;
}

function officialState(task: OfficialSummary): BoardRow["state"] {
  if (task.status === "completed") return task.review === "pass" && task.totalSteps > 0 && task.completedSteps === task.totalSteps ? "completed" : "review";
  if (task.status === "cancelled" || task.status === "blocked") return task.status;
  if (task.phase === "review" || task.phase === "final_review" || task.phase === "closeout") return "review";
  return task.status === "active" ? "in_progress" : "unknown";
}

const receiptStates: Record<string, string> = {
  queued: "已排队", in_progress: "回合进行中",
  uncertain: "回执待核实", not_dispatched: "本轮未调度", preflight_resumable: "发送前暂停",
};

function receiptLabel(receipt: FollowTask, scheduled = false): string {
  if (receipt.state === "not_dispatched" && receipt.retryable && scheduled) return "本轮未发送 · 待下次巡检";
  if (receipt.state !== "completed") return receiptStates[receipt.state] ?? "回执待核实";
  if (receipt.reason === "verified_read_only" && scheduled) return "已核实只读查询 · 待下次巡检";
  if (!receipt.receipts.length) return "回合结束 · 任务回执待核对";
  return receipt.receipts.every((item) => item.action === "get") ? "已收到任务查询回执" : "已收到 NexusDock 工具回执";
}

const boardFilters: Record<BoardFilter, string> = {
  all: "全部", attention: "待我处理", discussion: "今天聊过待跟进", approval: "待授权",
  ready: "可交给 Agent", delegated: "已交给 Agent", in_progress: "进行中", completed: "已完成",
  unassigned: "待归属项目",
};
const authorizationLabels: Partial<Record<NexusAuthorization, string>> = {
  account_unverified: "实时连接待授权 · 当前工作区尚未绑定",
  not_configured: "实时连接待授权 · NexusDock 连接尚未设置",
  device_authorization_required: "实时连接待授权 · 等待指定设备的任务读取权限",
  verifying_device_access: "设备授权已提交 · 正在核实指定设备的正式任务",
  task_access_denied: "部分任务的 NexusDock 读取权限待核对",
  authorization_required: "自动跟进已暂停 · NexusDock 需要重新授权",
  pending: "自动跟进等待 NexusDock 凭据更新",
};
const taskFollowReasons: Record<TaskFollowHold, string> = {
  approval_required: "等待任务审批",
  evidence_unavailable: "等待核实 NexusDock 实时状态",
  project_unverified: "NexusDock 项目关联待核实",
  checkpoint_unavailable: "可继续的执行步骤待核实",
};
const scheduleReasons: Record<ScheduleHold, string> = {
  scheduler_unconfigured: "自动巡检待配置",
  coordination_unverified: "共享 Task Thread 待核实",
  receipt_review: "等待核对上一次调度回执",
  core_selection_unverified: "NexusDock 的自动跟进授权或勾选状态暂未核实",
};

function taskFollowHold(task: OfficialTask): TaskFollowHold | null {
  if (task.requiresApproval) return "approval_required";
  if (!task.available) return "evidence_unavailable";
  if (task.followBlockedBy !== undefined) return task.followBlockedBy;
  if (!task.officialProjectVerified) return "project_unverified";
  return task.status === "active" && task.phase === "execute" && task.stepStatus === "in_progress" && task.stepId
    ? null : "checkpoint_unavailable";
}

function canDelegate(task: OfficialTask, schedule?: FollowSnapshot): boolean {
  return Boolean(schedule?.configured && !schedule.holdReason && !taskFollowHold(task));
}

function followExplanation(task: OfficialTask, schedule?: FollowSnapshot, authorization?: NexusAuthorization): string | undefined {
  const hold = taskFollowHold(task);
  if (hold === "evidence_unavailable" && authorization) {
    if (authorization !== "task_access_denied") {
      if (authorizationLabels[authorization]) return authorizationLabels[authorization];
    } else {
      if (task.connectionAuthorization === "device_access") return "NexusDock 已拒绝读取此设备 · 请核对授权设备";
      if (task.connectionAuthorization === "connection") return "NexusDock 已拒绝当前连接 · 请核对连接授权";
    }
  }
  if (hold) return taskFollowReasons[hold];
  if (schedule?.holdReason) return scheduleReasons[schedule.holdReason];
  if (schedule && !schedule.configured) return scheduleReasons.scheduler_unconfigured;
}

function needsReceiptReview(row: BoardRow): boolean {
  const follow = row.follow;
  return Boolean(follow && (follow.state === "uncertain" || (follow.state === "completed" && !follow.receipts.length)) &&
    row.state !== "completed" && row.state !== "cancelled");
}

function needsReportedHandoff(row: BoardRow): boolean {
  const outcome = row.follow?.reportedOutcome;
  return Boolean(outcome && outcome !== "running" && outcome !== "no_change" &&
    row.state !== "completed" && row.state !== "cancelled");
}

function needsExecutorVerification(row: BoardRow): boolean {
  return row.state === "in_progress" && Boolean(row.official?.executorCheckAt);
}

function approvalLabel(reason?: string): string | undefined {
  if (reason === "device_access") return "设备待授权";
  if (reason === "connection") return "连接待授权";
  if (reason === "approval") return "待授权";
}

function matchesFilter(row: BoardRow, filter: BoardFilter, schedule?: FollowSnapshot): boolean {
  if (filter === "all") return true;
  if (filter === "unassigned") return Boolean(row.unassigned && row.state !== "completed" && row.state !== "cancelled");
  const waitingApproval = row.official?.requiresApproval || row.unassigned?.requiresApproval || row.official?.connectionAuthorization;
  if (filter === "approval") return Boolean(waitingApproval && row.state !== "completed" && row.state !== "cancelled");
  if (filter === "attention") return !waitingApproval && (row.state === "review" || row.state === "blocked" ||
    needsReceiptReview(row) || needsReportedHandoff(row) || needsExecutorVerification(row));
  if (filter === "discussion") return Boolean(row.discussionPending);
  if (filter === "ready") return Boolean(row.official && !row.official.enabled && canDelegate(row.official, schedule));
  if (filter === "delegated") return Boolean(row.official?.enabled && row.state !== "completed" && row.state !== "cancelled");
  return row.state === filter;
}

function DailyBrief({ snapshot, select, openQueue, embedded, onSave }: {
  snapshot: BriefSnapshot; onSave: (snapshot: BriefSnapshot) => void; select: (id: string) => void; openQueue: (status: string, projectId: string | null) => void; embedded: boolean;
}) {
  const brief = snapshot.brief;
  const time = snapshot.time ?? "10:00";
  const timeZone = snapshot.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setSaving(true);
    setError("");
    try {
      onSave(await boardRequest<BriefSnapshot>("/daily-brief", change("PUT", {
        time: data.get("time"), timeZone: String(data.get("timeZone")).trim(),
      })));
      setEditing(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法保存简报时间。");
    } finally {
      setSaving(false);
    }
  }

  const groups = brief ? [
    ["今日已完成", brief.completed], ["需要处理", brief.attention], ["进行中", brief.inProgress ?? []],
    ["本周计划", brief.weekDue], ["已到期", brief.overdue],
  ] as const : [];
  return <details className="pb-panel pb-brief">
    <summary><strong>{snapshot.configured ? `${time} 工作简报` : "工作简报"}</strong>
      {brief && <small>{brief.day} · 已完成 {brief.completed.length} · 待处理 {brief.attention.length} · 本周 {brief.weekDue.length}</small>}
    </summary>
    <div className="pb-row pb-brief-controls">
      <span className="pb-meta">{snapshot.configured ? `每天 ${time} · ${timeZone}` : "设定每日简报的时间。"}</span>
      <button type="button" onClick={() => setEditing(!editing)} aria-expanded={editing}>{editing ? "关闭设置" : "设置简报时间"}</button>
    </div>
    {editing && <form className="pb-brief-form" onSubmit={save}>
      <label>生成时间<input name="time" type="time" defaultValue={time} required /></label>
      <label>时区<input name="timeZone" defaultValue={timeZone} maxLength={128} required /></label>
      <button type="submit" className="pb-primary" disabled={saving}>{saving ? "保存中…" : "保存"}</button>
      {error && <p role="alert">{error}</p>}
    </form>}
    {!brief && snapshot.configured && <p className="pb-meta">到达设定时间后生成当天简报。</p>}
    {brief && <div className="pb-brief-groups">{groups.map(([title, items]) => <section key={title}>
      <h3>{title}</h3>
      {!items.length && <p className="pb-meta">暂无</p>}
      <ul className="pb-task-list">{items.map((item) => {
        const approval = approvalLabel(item.status);
        const followLabel = item.followReason === "receipt_review" ? "需要核对调度回执" :
          item.followReason === "executor_unverified" ? executorReviewLabel :
          item.followReason ? `Agent 回报 · ${agentOutcomeLabels[item.followReason]}` : undefined;
        return <li key={item.id}>
          {item.threadId ? <a href={existingThreadUrl(item.threadId)}>{item.title}</a> :
            <button type="button" className="pb-brief-link"
              onClick={() => item.followReason ? openQueue("follow", item.projectId) :
                item.projectId && !approval ? select(item.projectId) : openQueue(item.status, item.projectId)}>{item.title}</button>}
          {item.dueDate && <time dateTime={item.dueDate}>{item.dueDate}</time>}
          {approval && <span className="pb-state pb-review">{approval}</span>}
          {followLabel && <span className="pb-state pb-review">{followLabel}</span>}
          {item.coordinationPath && <a href={item.coordinationPath} target={embedded ? "_top" : undefined}>查看调度对话</a>}
          {(title === "进行中" || (title === "需要处理" && (approval || followLabel))) && <>
            {item.progress != null && <small className="pb-meta">{item.progress}%</small>}
            {item.observedAt && <small className="pb-meta">上次核实 · {new Date(item.observedAt).toLocaleString()}</small>}
          </>}
        </li>;
      })}</ul>
    </section>)}</div>}
  </details>;
}

function InventoryCoverage({ sources }: { sources: InventorySource[] }) {
  const reads = sources.filter((source) => source.state === "read");
  const limited = reads.filter((source) => source.limitReached);
  return <details className="pb-inventory-coverage">
    <summary>正式任务快照 · 已读取 {reads.length}/{sources.length} 台设备{limited.length > 0 && ` · ${limited.length} 台有读取上限`}</summary>
    <ul className="pb-threads">{sources.map((source) => <li key={source.nodeId}>
      {source.name} · {source.state === "read" ?
        `${new Date(source.observedAt).toLocaleString()}${source.limitReached ? " · 任务列表有返回上限" : ""}` :
        (approvalLabel(source.authorization) ?? (source.state === "offline" ? "离线" : "本轮未读到 · 保留已有记录"))}
    </li>)}</ul>
  </details>;
}

function taskFreshness(evidence: OfficialSummary): string | undefined {
  if (evidence.status !== "active" && evidence.status !== "blocked") return;
  const fourHours = 4 * 60 * 60 * 1000;
  if (evidence.observedAt && Date.now() - Date.parse(evidence.observedAt) > fourHours) return "超过 4 小时未核实状态";
  if (evidence.updatedAt && Date.now() - Date.parse(evidence.updatedAt) > fourHours) return "超过 4 小时无正式进展记录";
}

export default function ProjectBoard() {
  const embedded = inEmbeddedWorkbench();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [period, setPeriod] = useState<Period>("week");
  const [selected, setSelected] = useState(() => new URLSearchParams(window.location.search).get("project"));
  const [official, setOfficial] = useState<OfficialTask[]>([]);
  const [unassigned, setUnassigned] = useState<UnassignedTask[]>([]);
  const [inventorySources, setInventorySources] = useState<InventorySource[]>([]);
  const [authorization, setAuthorization] = useState<NexusAuthorization>();
  const [followReceipts, setFollow] = useState<FollowSnapshot>();
  const [coreFollow, setCoreFollow] = useState<CoreFollowStatus>();
  const follow = coreFollow ? { tasks: [], ...followReceipts, ...coreFollow } : followReceipts;
  const [brief, setBrief] = useState<BriefSnapshot>();
  const [recent, setRecent] = useState<NativeConversation[]>([]);
  const [recentRevision, setRecentRevision] = useState(0);
  const [recentStatus, setRecentStatus] = useState<"loading" | "loaded" | "unavailable">("loading");
  const [taskDiscussion, setTaskDiscussion] = useState<UnlinkedDiscussion>();
  const [linkingTask, setLinkingTask] = useState<string>();
  const [assigningTask, setAssigningTask] = useState<string>();
  const [filter, setFilter] = useState<BoardFilter>("all");
  const [rowLimit, setRowLimit] = useState(24);
  const [lookup, setLookup] = useState("");
  const [savingFollow, setSavingFollow] = useState(false);
  const [followError, setFollowError] = useState("");
  const [checkingReceipt, setCheckingReceipt] = useState<string>();
  const [receiptNotice, setReceiptNotice] = useState<{ batchId: string; message: string }>();
  const project = snapshot?.projects.find((item) => item.id === selected);
  const today = new Date();
  const tasks = snapshot?.tasks ?? [];
  const linkedPlans = new Set(official.map(({ localTaskId }) => localTaskId));
  const plansById = new Map(tasks.map((task) => [task.id, task]));
  const projects = new Map(snapshot?.projects.map((item) => [item.id, item]));
  const inventoryByNode = new Map(inventorySources.map((source) => [source.nodeId, source]));
  const nativeTaskQueries = new Map(snapshot?.coordination?.taskQueries?.map((item) => [`${item.nodeId}/${item.taskId}`, item]));
  const lastFollow = new Map(follow?.tasks.map((task) => [`${task.projectId}/${task.nodeId}/${task.taskId}`, task]));
  const rows: BoardRow[] = ([
    ...official.map((task) => ({ id: task.nodeId ? `${task.nodeId}/${task.taskId}` : task.taskId, projectId: task.projectId, title: task.title, state: officialState(task), threadId: task.threadId,
      dueDate: task.dueDate, progress: task.totalSteps ? Math.floor(task.completedSteps * 100 / task.totalSteps) : null,
      official: task, updatedAt: task.updatedAt,
      followUpThreadIds: task.localTaskId ? plansById.get(task.localTaskId)?.followUpThreadIds : undefined,
      follow: lastFollow.get(`${task.projectId}/${task.nodeId}/${task.taskId}`) })),
    ...tasks.filter((task) => !linkedPlans.has(task.id)),
    ...[...unassigned].sort((a, b) => Number(a.status === "completed" || a.status === "cancelled") -
      Number(b.status === "completed" || b.status === "cancelled") ||
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).map((task) => ({ id: `${task.nodeId}/${task.taskId}`, projectId: null, title: task.title,
      state: officialState(task), progress: task.totalSteps ? Math.floor(task.completedSteps * 100 / task.totalSteps) : null,
      unassigned: task })),
  ] satisfies BoardRow[]).map((row) => {
    if (!row.projectId || !row.updatedAt || row.state === "completed" || row.state === "cancelled") return row;
    const threadIds = new Set([row.threadId, ...(row.followUpThreadIds ?? [])]);
    threadIds.delete(snapshot?.coordination?.threadId);
    const checkpointAt = Date.parse(row.updatedAt);
    const discussionPending = projects.get(row.projectId)?.threads.some(({ id, lastUserMessageAt }) =>
      threadIds.has(id) && lastUserMessageAt && isToday(lastUserMessageAt, today) && Date.parse(lastUserMessageAt) > checkpointAt);
    return { ...row, discussionPending };
  });
  const scheduled = rows.filter((item) => item.projectId && inPeriod(item, period, today)).sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"));
  const undated = rows.filter((item) => item.projectId && !item.dueDate);
  const terms = lookupTerms(lookup);
  const hits = terms.length && snapshot ? matchingConversations(snapshot, recent, terms) : [];
  const matchingRows = terms.length ? rows.filter((row) => {
    const project = row.projectId ? projects.get(row.projectId) : undefined;
    const threadIds = new Set([row.threadId, ...(row.followUpThreadIds ?? [])]);
    const conversations = project?.threads.filter(({ id }) => threadIds.has(id)).flatMap(({ id, title, upstreamConversationId }) =>
      [id, title, upstreamConversationId]) ?? [];
    return textMatches(terms, row.title, row.id, row.official?.taskId, row.official?.stepTitle, row.official?.localTaskId,
      row.unassigned?.stepTitle, row.unassigned?.nodeName, project?.name, project?.upstreamProjectId, ...conversations);
  }) : rows;
  const matchingProjectIds = new Set([...matchingRows.map(({ projectId }) => projectId), ...hits.map(({ projectId }) => projectId)]);
  const projectChoices = snapshot?.projects.filter((item) => {
    const coordinationOnly = item.threads.length === 1 && item.threads[0].id === snapshot.coordination?.threadId &&
      !rows.some((row) => row.projectId === item.id);
    return !coordinationOnly || selected === item.id;
  }) ?? [];
  const projectOptions = projectChoices.filter((item) =>
    matchingProjectIds.has(item.id) || textMatches(terms, item.name, item.id, item.upstreamProjectId));
  const scopedHits = hits.filter((item) => !selected || item.projectId === selected);
  const selection = matchingRows.filter((row) => !selected || selected === row.projectId);
  const visible = selection.filter((row) => matchesFilter(row, filter, follow));
  const discussions = snapshot ? unlinkedDiscussions(snapshot, rows, recent, today)
    .filter((discussion) => (!selected || discussion.projectId === selected) &&
      textMatches(terms, discussion.title, discussion.id, discussion.projectId ? projects.get(discussion.projectId)?.name : undefined)) : [];
  const canChange = (task: OfficialTask) => task.enabled || canDelegate(task, follow);
  const available = visible.flatMap(({ official }) => official && canChange(official) ? [official] : []);
  const showFollowControls = visible.some(({ official }) => official?.status === "active" || official?.enabled);
  const followAll = available.some((task) => !task.enabled);
  function select(id: string | null) {
    setSelected(id);
    setRowLimit(24);
    if (id && filter === "unassigned") setFilter("all");
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("project", id);
    else url.searchParams.delete("project");
    window.history.replaceState(window.history.state, "", url);
  }
  const reload = () => setRevision((value) => value + 1);

  async function saveFollow(tasks: OfficialTask[], enabled: boolean) {
    setSavingFollow(true);
    setFollowError("");
    try {
      await boardRequest("/official/follow", change("PATCH", { enabled, tasks: tasks.map(({ projectId, taskId }) => ({ projectId, taskId })) }));
      const changed = new Set(tasks.map(({ projectId, taskId }) => `${projectId}/${taskId}`));
      setOfficial((current) => current.map((task) => changed.has(`${task.projectId}/${task.taskId}`) ? { ...task, enabled } : task));
      reload();
    } catch (failure) {
      setFollowError(failure instanceof Error ? failure.message : "设置没有保存");
    } finally {
      setSavingFollow(false);
    }
  }

  async function recheckReceipt(batchId: string) {
    if (checkingReceipt) return;
    setCheckingReceipt(batchId);
    setReceiptNotice(undefined);
    try {
      const current = await boardRequest<{ state: string; verified: boolean }>("/follow-status/recheck", change("POST", { batchId }));
      const message = current.verified ? "已核实同一回合的任务回执" :
        current.state === "not_dispatched" ? "已核实本轮未调度" : "仍待核对，可打开原调度对话查看";
      setReceiptNotice({ batchId, message });
      reload();
    } catch (failure) {
      setReceiptNotice({ batchId, message: failure instanceof Error ? failure.message : "暂时无法核对回执" });
    } finally {
      setCheckingReceipt(undefined);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    document.title = "Mirror · 项目总览";
    setError("");
    void boardRequest<Snapshot>("", { signal: controller.signal }).then(setSnapshot).catch((failure: Error) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    const controller = new AbortController();
    setRecentStatus("loading");
    void boardRequest<{ items: NativeConversation[] }>("/recent-conversations", { signal: controller.signal }).then(({ items }) => {
      if (controller.signal.aborted) return;
      setRecent(Array.isArray(items) ? items : []);
      setRecentStatus("loaded");
    }, () => {
      if (!controller.signal.aborted) setRecentStatus("unavailable");
    });
    return () => controller.abort();
  }, [recentRevision]);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let running = false;
    async function load() {
      if (running) return;
      running = true;
      const [taskResult, followResult, briefResult] = await Promise.allSettled([
        boardRequest<{ tasks: OfficialTask[]; unassigned?: UnassignedTask[]; inventorySources?: InventorySource[];
          authorization?: NexusAuthorization; coreFollow?: CoreFollowStatus }>("/official", options),
        boardRequest<FollowSnapshot>("/follow-status", options),
        boardRequest<BriefSnapshot>("/daily-brief", options),
      ]);
      if (!controller.signal.aborted) {
        if (taskResult.status === "fulfilled") {
          setOfficial(taskResult.value.tasks);
          setUnassigned(taskResult.value.unassigned ?? []);
          setInventorySources(taskResult.value.inventorySources ?? []);
          setAuthorization(taskResult.value.authorization);
          setCoreFollow(taskResult.value.coreFollow);
        }
        if (followResult.status === "fulfilled") setFollow(followResult.value);
        if (briefResult.status === "fulfilled") setBrief(briefResult.value);
      }
      running = false;
    }
    void load();
    const timer = setInterval(() => void load(), 20_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [revision]);

  return <div className={`pb-app${embedded ? " pb-embedded" : ""}`} lang="zh-CN">
    {!embedded && <header className="pb-top"><a href="/mirror/project-board" className="pb-brand"><span aria-hidden="true">◈</span> Mirror</a>
      <nav aria-label="Mirror"><a href="/mirror/project-board" aria-current="page">项目总览</a><a href="/mirror/workbench">项目工作台</a><a href="/?view=chat">ChatGPT</a><a href="/mirror/security">登录安全</a><a href="/mirror/api-docs">API</a></nav>
    </header>}
    <main className="pb-main">
      <div className="pb-row pb-masthead"><h1>项目总览</h1><div className="pb-actions">
        {snapshot?.coordination && <a className="pb-button" href={existingThreadUrl(snapshot.coordination.threadId)}>打开调度对话</a>}
        <a className="pb-button pb-primary" href={embeddedWorkbenchPath("/mirror/workbench?new=project")}>新建项目</a>
      </div></div>
      {error && <p className="pb-error" role="alert">{error} <button type="button" onClick={reload}>重新加载</button></p>}
      {!snapshot && !error && <p role="status">正在加载看板…</p>}
      {snapshot && <>
        {brief && <DailyBrief snapshot={brief} onSave={setBrief} select={select} embedded={embedded} openQueue={(status, projectId) => {
          select(projectId);
          setFilter(status === "completed" ? "completed" : status === "blocked" || status === "review" || status === "follow" ? "attention" :
            approvalLabel(status) ? "approval" : "unassigned");
        }} />}
        {!terms.length && !selected && <ProjectBoardActivity chats={activityChats(snapshot, rows, recent)} now={today}
          timeZone={brief?.timeZone} embedded={embedded} recentStatus={recentStatus}
          onRefresh={() => setRecentRevision((value) => value + 1)} />}
        <div className="pb-lookup" role="search" aria-label="项目看板查找">
          <input type="search" aria-label="查找任务或对话" placeholder="查找项目、Task ID 或对话" maxLength={2048}
            value={lookup} onChange={(event) => { setLookup(event.target.value); setRowLimit(24); }} />
          {lookup && <button type="button" onClick={() => { setLookup(""); setRowLimit(24); }}>清除查找</button>}
        </div>
        <div className="pb-counts pb-board-filters" data-has-inventory={inventorySources.length > 0} aria-label="任务汇总">
          {(Object.entries(boardFilters) as [BoardFilter, string][]).filter(([key]) => key !== "unassigned" || inventorySources.length > 0).map(([key, label]) => {
          const count = selection.filter((row) => matchesFilter(row, key, follow)).length +
            (key === "discussion" ? discussions.length : 0);
          return <button key={key} type="button" aria-pressed={filter === key} aria-label={`${label} ${count}`} onClick={() => {
            if (key === "unassigned") select(null);
            setRowLimit(24);
            setFilter(key);
          }}>
            <span>{label}</span><strong>{count}</strong>
          </button>;
        })}</div>
        <div className="pb-columns"><div className="pb-overviews">
          <section className="pb-panel" aria-label="项目列表"><div className="pb-row"><h2>项目</h2><span className="pb-meta">{projectOptions.length} 个</span></div>
            {!snapshot.projects.length && <p className="pb-meta">创建项目后，可以在这里管理任务和 Thread。</p>}
            {snapshot.projects.length > 0 && projectOptions.length === 0 && <p className="pb-meta">没有匹配的项目。</p>}
            <div className="pb-projects">{projectOptions.map((item) => {
              const projectTasks = rows.filter((task) => task.projectId === item.id);
              const complete = projectTasks.filter((task) => task.state === "completed").length;
              const measured = projectTasks.flatMap(({ progress }) => progress === null ? [] : [progress]);
              const progress = measured.length ? Math.round(measured.reduce((sum, value) => sum + value, 0) / measured.length) : null;
              return <button key={item.id} type="button" className="pb-project" aria-label={`查看 ${item.name}`} aria-pressed={selected === item.id} onClick={() => select(item.id)}>
                <span><strong>{item.name}</strong><small>{projectTasks.length} 项任务 · {item.threads.length} 条对话</small></span>
                {projectTasks.length > 0 && complete === projectTasks.length ? <State state="completed" /> : <Progress value={progress} />}
              </button>;
            })}</div>{selected && <button type="button" onClick={() => select(null)}>所有项目</button>}
          </section>
          <details className="pb-panel" aria-label="任务日程"><summary>任务日程</summary><div className="pb-period" aria-label="日期范围">{(Object.entries(periods) as [Period, string][]).map(([value, label]) => <button key={value} type="button" aria-pressed={period === value} onClick={() => setPeriod(value)}>{label}</button>)}</div>
            {!scheduled.length && <p className="pb-meta">这个时段没有安排任务。</p>}
            <ul className="pb-agenda">{scheduled.map((task) => <li key={task.id}><time dateTime={task.dueDate ?? undefined}>{task.dueDate ?? "未安排"}</time><button type="button" onClick={() => select(task.projectId)}>{task.title}</button><State state={task.state} /></li>)}</ul>
            {period !== "all" && undated.length > 0 && <button type="button" onClick={() => setPeriod("all")}>查看全部和 {undated.length} 项未安排任务</button>}
          </details>
        </div><div className="pb-overviews">
          {terms.length > 0 && <section className="pb-panel" aria-label="匹配的对话">
            <div className="pb-row"><h2>匹配的对话</h2><span className="pb-meta">{scopedHits.length} 条</span></div>
            <p className="pb-meta">在已保存的 Thread 和最近 50 条原对话中查找。</p>
            {recentStatus === "unavailable" && <p className="pb-meta" role="status">近期原对话暂时无法读取。</p>}
            {recentStatus === "loading" && <p className="pb-meta" role="status">正在读取近期原对话…</p>}
            {scopedHits.length === 0 && recentStatus !== "loading" && <p className="pb-meta">没有匹配的对话。</p>}
            <ul className="pb-task-list">{scopedHits.slice(0, rowLimit).map((item) => <li key={`${item.native}/${item.id}`}>
              <div><a href={item.href} target={item.native && embedded ? "_top" : undefined}>{item.title}</a>
                <small>{(item.projectId && projects.get(item.projectId)?.name) || "原对话"}</small></div>
            </li>)}</ul>
            {scopedHits.length > rowLimit && <button type="button" onClick={() => setRowLimit((limit) => limit + 24)}>显示更多对话</button>}
          </section>}
          <section className="pb-panel pb-overview-tasks" aria-label="任务列表">
            <div className="pb-row"><h2>{project ? `${project.name}的任务` : "任务"}</h2>
              {showFollowControls && <button type="button" disabled={savingFollow || available.length === 0}
                onClick={() => void saveFollow(available.filter((task) => task.enabled !== followAll), followAll)}>
                {followAll || !available.length ? "全部跟进" : "全部取消跟进"}
              </button>}
            </div>
            {!project && inventorySources.length > 0 && <InventoryCoverage sources={inventorySources} />}
            {follow && <p className="pb-meta">{(authorization && authorizationLabels[authorization]) ??
              (follow.holdReason ? scheduleReasons[follow.holdReason] : follow.configured ?
                (coreFollow ? "NexusDock 负责自动跟进" : `每 ${Math.round((follow.intervalSeconds ?? 3_600) / 60)} 分钟巡检`) :
                "自动跟进 · 实时连接待授权")}</p>}
            {followError && <p className="pb-error" role="alert">{followError}</p>}
            {visible.length === 0 && (filter !== "discussion" || discussions.length === 0) &&
              <p className="pb-meta">当前没有符合条件的任务。</p>}
            <ul className="pb-task-list">{visible.slice(0, rowLimit).map((row) => {
              const task = row.official;
              const incoming = row.unassigned;
              const evidence = task ?? incoming;
              const freshness = evidence && taskFreshness(evidence);
              const sourceNode = task?.nodeId ?? incoming?.nodeId;
              const source = sourceNode ? inventoryByNode.get(sourceNode) : undefined;
              const localTaskId = task?.localTaskId ?? (!evidence ? row.id : undefined);
              const rowProject = row.projectId ? projects.get(row.projectId) : undefined;
              const followUpThreads = rowProject?.threads.filter(({ id }) => row.followUpThreadIds?.includes(id)) ?? [];
              const receipt = row.follow;
              const nativeQuery = evidence ? nativeTaskQueries.get(`${task?.nodeId ?? incoming?.nodeId}/${evidence.taskId}`) : undefined;
              const receiptPath = receipt?.coordinationPath === undefined ? snapshot.coordination?.nativePath : receipt.coordinationPath;
              const showFollow = task && (task.status === "active" || task.enabled);
              const explanation = showFollow ? followExplanation(task, follow, authorization) : undefined;
              const explanationId = explanation ? `follow-reason-${row.projectId}-${row.id}` : undefined;
              return <li className="pb-overview-task" key={`${row.projectId}/${row.id}`}>
                <div><strong>{row.title}</strong><small>{rowProject?.name ?? incoming?.nodeName}
                  {evidence && ` · ${evidence.completedSteps}/${evidence.totalSteps} 步`}</small></div>
                <State state={row.state} /><Progress value={row.progress} />
                {row.discussionPending && <span className="pb-state">聊过待跟进</span>}
                {matchesFilter(row, "approval", follow) &&
                  <span className="pb-state pb-review">{approvalLabel(task?.connectionAuthorization) ?? "待授权"}</span>}
                {needsReceiptReview(row) && <span className="pb-state pb-review">需要核对调度回执</span>}
                {needsExecutorVerification(row) && <span className="pb-state pb-review">{executorReviewLabel}</span>}
                {receipt?.reportedOutcome && <span className="pb-state">Agent 回报 · {agentOutcomeLabels[receipt.reportedOutcome]}</span>}
                <div className="pb-actions">
                  {incoming ? (row.state !== "cancelled" && <button type="button" aria-expanded={assigningTask === row.id}
                    onClick={() => setAssigningTask(assigningTask === row.id ? undefined : row.id)}>打开任务</button>) :
                    row.threadId ? <a href={existingThreadUrl(row.threadId)}>继续对话</a> :
                    localTaskId && rowProject
                      ? <button type="button" aria-expanded={linkingTask === localTaskId}
                          onClick={() => setLinkingTask(linkingTask === localTaskId ? undefined : localTaskId)}>关联原对话</button>
                      : <button type="button" onClick={() => select(row.projectId)}>查看项目</button>}
                  {(needsReceiptReview(row) || needsReportedHandoff(row)) && receiptPath && <a href={receiptPath}
                    target={embedded ? "_top" : undefined}>查看调度对话</a>}
                  {receipt && receipt.source !== "nexus_core" && needsReceiptReview(row) && <button type="button" aria-label={`核对回执 ${row.title}`}
                    disabled={Boolean(checkingReceipt)} onClick={() => void recheckReceipt(receipt.batchId)}>
                    {checkingReceipt === receipt.batchId ? "正在核对…" : "核对回执"}
                  </button>}
                  {showFollow && <label>
                    <input type="checkbox" aria-label={`自动跟进 ${task.title}`} checked={task.enabled} disabled={savingFollow || !canChange(task)}
                      aria-describedby={explanationId}
                      onChange={(event) => void saveFollow([task], event.target.checked)} /> {task.enabled ? "Agent 跟进中" : "交给 Agent"}
                  </label>}
                </div>
                {incoming && assigningTask === row.id && <AssignOfficialTask key={row.id} task={incoming}
                  projects={projectChoices} localPlans={tasks.filter(({ id }) => !linkedPlans.has(id))} preparationThread={snapshot.coordination?.threadId}
                  onCancel={() => setAssigningTask(undefined)} onSave={(saved) => {
                    setAssigningTask(undefined);
                    select(saved.projectId);
                    setFilter("all");
                    reload();
                  }} />}
                {!row.threadId && localTaskId && rowProject && linkingTask === localTaskId &&
                  <TaskConversationEditor key={localTaskId} taskId={localTaskId} threads={rowProject.threads}
                    onCancel={() => setLinkingTask(undefined)} onSave={() => { setLinkingTask(undefined); reload(); }} />}
                {row.threadId && localTaskId && rowProject && <details className="pb-task-evidence">
                  <summary>任务对话{followUpThreads.length > 0 && <small>{followUpThreads.length + 1} 条</small>}</summary>
                  <ul className="pb-follow-up-conversations">
                    {followUpThreads.map((thread) => <li key={thread.id}>
                      <a href={existingThreadUrl(thread.id)}>{thread.title}</a>
                    </li>)}
                  </ul>
                  {linkingTask === localTaskId
                    ? <TaskConversationEditor key={localTaskId} taskId={localTaskId} followUp
                        threads={rowProject.threads.filter(({ id }) => id !== row.threadId && !row.followUpThreadIds?.includes(id))}
                        onCancel={() => setLinkingTask(undefined)} onSave={() => { setLinkingTask(undefined); reload(); }} />
                    : <button type="button" onClick={() => setLinkingTask(localTaskId)}>关联跟进对话</button>}
                </details>}
                {explanation && <small id={explanationId} className="pb-task-evidence">{explanation}</small>}
                {evidence?.stepTitle && <small className="pb-task-evidence">{evidence.stepTitle}</small>}
                {source?.state === "offline" && <small className="pb-task-evidence">NexusDock 监控 · 设备离线</small>}
                {evidence?.status === "active" && evidence.watchdog?.state === "stalled" && source?.state === "read" &&
                  <details className="pb-task-evidence">
                    <summary>NexusDock 监控 · 疑似停滞</summary>
                    <small>{evidence.watchdog.reason}</small>
                    <small>监控时间 · {new Date(evidence.watchdog.observedAt).toLocaleString()}</small>
                  </details>}
                {freshness && <small className="pb-task-evidence">{freshness}</small>}
                {evidence?.observedAt && !task?.available && <small className="pb-task-evidence">上次核实 · {new Date(evidence.observedAt).toLocaleString()}</small>}
                {receipt && receiptNotice?.batchId === receipt.batchId &&
                  <small className="pb-task-evidence" role="status">{receiptNotice.message}</small>}
                {nativeQuery && snapshot.coordination && !receipt?.receipts.some((result) => result.resultId === nativeQuery.resultId) &&
                  <details className="pb-task-evidence"><summary>原生查询回执</summary>
                    <small>工具响应 <code>{nativeQuery.resultId}</code> · 记录于 {new Date(nativeQuery.recordedAt).toLocaleString()}</small>
                    <a href={snapshot.coordination.nativePath} target={embedded ? "_top" : undefined}>查看原查询对话</a>
                  </details>}
                {evidence && <details className="pb-task-evidence"><summary>{receipt ?
                  receiptLabel(receipt, task?.enabled && canDelegate(task, follow)) : incoming ? "正式任务记录" : "调度记录"}</summary>
                  <small>Task ID <code>{evidence.taskId}</code>{task?.stepId && <> · 步骤 <code>{task.stepId}</code></>}</small>
                  {receipt && <small>{receipt.stepId} · {new Date(receipt.updatedAt).toLocaleString()}</small>}
                  {receipt?.receipts.map((result) => <small key={result.resultId}>{result.action === "get" ? "官方任务查询回执" : "NexusDock 工具回执"} · {result.resultId}</small>)}
                  {receipt?.source === "nexus_core" && receipt.coordinationPath &&
                    <a href={receipt.coordinationPath} target={embedded ? "_top" : undefined}>查看本次调度对话</a>}
                </details>}
              </li>;
            })}</ul>
            {visible.length > rowLimit && <button type="button" onClick={() => setRowLimit((limit) => limit + 24)}>
              显示更多 · 剩余 {visible.length - rowLimit}
            </button>}
            {filter === "discussion" && !terms.length && <section className="pb-section" aria-label="待关联任务的对话">
              <div className="pb-row"><h3>待关联任务的对话</h3>
                <button type="button" disabled={recentStatus === "loading"} onClick={() => setRecentRevision((value) => value + 1)}>刷新会话</button>
              </div>
              {recentStatus === "loading" && <p className="pb-meta" role="status">正在读取近期会话…</p>}
              {recentStatus === "unavailable" && <p className="pb-meta">近期原生会话读取失败，请刷新重试。</p>}
              {discussions.length === 0 && recentStatus === "loaded" && <p className="pb-meta">今天暂无待关联的对话。</p>}
              <ul className="pb-task-list">{discussions.map((discussion) => <li key={`${discussion.native}/${discussion.id}`}>
                <div><a href={discussion.href} target={discussion.native && embedded ? "_top" : undefined}>{discussion.title}</a>
                  <small>{discussion.projectId ? projects.get(discussion.projectId)?.name : "未关联项目"}</small></div>
                <span className="pb-state">{discussion.native ? "原对话今日更新" : "今天有用户发言"}</span>
                <div className="pb-actions"><button type="button" aria-label={`登记任务 ${discussion.title}`}
                  onClick={() => setTaskDiscussion(discussion)}>登记任务</button></div>
              </li>)}</ul>
              {taskDiscussion && discussions.some((item) => item.id === taskDiscussion.id && item.native === taskDiscussion.native) &&
                <ConversationTaskEditor key={`${taskDiscussion.native}/${taskDiscussion.id}`} discussion={taskDiscussion}
                  projects={snapshot.projects} onCancel={() => setTaskDiscussion(undefined)} onSave={(task) => {
                    setTaskDiscussion(undefined);
                    select(task.projectId);
                    setFilter("all");
                    reload();
                  }} />}
            </section>}
          </section>
          {project && <ProjectDetail key={project.id} project={project} snapshot={snapshot} reload={reload} select={select} />}
        </div></div>
      </>}
    </main>
  </div>;
}
