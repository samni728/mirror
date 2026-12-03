import { useEffect, useState, type FormEvent } from "react";
import { embeddedWorkbenchPath, inEmbeddedWorkbench } from "./workbench-embedded.js";
import LocalAgentProfile from "./LocalAgentProfile.js";

type Mode = "chat" | "work";
type Period = "day" | "week" | "month" | "all";
type TaskState = "planned" | "in_progress" | "blocked" | "review" | "completed";
type RelationKind = "depends_on" | "affects" | "related";
type Task = {
  id: string; projectId: string; title: string; state: TaskState; progress: number;
  dueDate: string | null; threadId: string | null; updatedAt: string;
};
type Thread = { id: string; title: string; mode: Mode; updatedAt: string; upstreamConversationId: string | null };
type Project = {
  id: string; name: string; upstreamProjectId: string | null; threads: Thread[];
  repository: string | null; branch: string; localCommit: string | null;
};
type Relation = { sourceId: string; targetId: string; kind: RelationKind; summary: string; updatedAt: string };
type Snapshot = { projects: Project[]; tasks: Task[]; relations: Relation[] };
type RemoteStatus = { state: string; remoteCommit?: string; localCommit?: string; checkedAt: string };
type OfficialTask = { id: string; title: string; status: "active" | "completed" | "blocked" | "cancelled" | "unknown"; completedSteps: number; totalSteps: number; review: string; observedAt: string };
type LiveOfficialTask = Omit<OfficialTask, "id"> & { taskId: string; nodeId: string; stepId?: string; available: boolean; enabled: boolean; officialProjectVerified: boolean; };
type LiveSnapshot = { configured: boolean; tasks: LiveOfficialTask[] };
type ScheduledReceipt = { resultId: string; callId: string; action?: string };
type FollowSnapshot = { configured: boolean; conversationId?: string; intervalSeconds?: number; tasks: Array<{
  projectId: string; taskId: string; nodeId: string; stepId: string; batchId: string; state: string; reason: string | null;
  updatedAt: string; receipts: ScheduledReceipt[];
}> };

const taskStates: Record<TaskState, string> = { planned: "待继续", in_progress: "进行中", blocked: "阻塞", review: "待验收", completed: "已完成" };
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

function inPeriod(task: Task, period: Period, today: Date): boolean {
  if (period === "all") return true;
  if (!task.dueDate) return false;
  if (period === "day") return task.dueDate === dateKey(today);
  if (period === "month") return task.dueDate.slice(0, 7) === dateKey(today).slice(0, 7);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7));
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
  return task.dueDate >= dateKey(start) && task.dueDate <= dateKey(end);
}

function threadUrl(projectId: string, mode: Mode, taskId?: string): string {
  const query = new URLSearchParams({ project: projectId, new: "1", mode });
  if (taskId) query.set("task", taskId);
  return embeddedWorkbenchPath(`/mirror/workbench?${query}`);
}

function existingThreadUrl(id: string): string {
  return embeddedWorkbenchPath(`/mirror/workbench?thread=${encodeURIComponent(id)}`);
}

function projectPath(id: string): string { return `/projects/${encodeURIComponent(id)}`; }
function taskPath(id: string): string { return `/tasks/${encodeURIComponent(id)}`; }

function repositoryUrl(value: string | null): string | undefined {
  if (!value) return;
  const slug = value.replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "");
  if (/^[\w.-]+\/[\w.-]+$/.test(slug)) return `https://github.com/${slug}`;
}

function State({ state }: { state: TaskState }) {
  return <span className={`pb-state pb-${state}`}>{taskStates[state]}</span>;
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

function OfficialEvidence({ projectId, threads }: { projectId: string; threads: Thread[] }) {
  const [tasks, setTasks] = useState<OfficialTask[]>([]);
  const [live, setLive] = useState<LiveSnapshot>();
  const [follow, setFollow] = useState<FollowSnapshot>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState("");
  const base = projectPath(projectId);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    void boardRequest<{ tasks: OfficialTask[] }>(base + "/official", options)
      .then((value) => { if (!controller.signal.aborted) setTasks(value.tasks); }).catch(() => undefined);
    let inFlight = false;
    async function update() {
      if (inFlight) return;
      inFlight = true;
      const [next, receipts] = await Promise.allSettled([
        boardRequest<LiveSnapshot>(base + "/live", options),
        boardRequest<FollowSnapshot>("/follow-status", options),
      ]);
      if (!controller.signal.aborted) {
        if (next.status === "fulfilled") setLive(next.value);
        if (receipts.status === "fulfilled") setFollow(receipts.value);
      }
      inFlight = false;
    }
    void update();
    const interval = setInterval(() => void update(), 15_000);
    return () => { clearInterval(interval); controller.abort(); };
  }, [base]);

  async function refresh() {
    setPending("refresh"); setError("");
    try { setLive(await boardRequest<LiveSnapshot>(base + "/live/refresh", { method: "POST" })); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "同步失败"); }
    finally { setPending(""); }
  }

  async function toggle(task: LiveOfficialTask, enabled: boolean) {
    setPending(task.taskId); setError("");
    try {
      const saved = await boardRequest<LiveOfficialTask>(base + `/live/${encodeURIComponent(task.taskId)}`, change("PATCH", { enabled }));
      setLive((previous) => previous ? { ...previous, tasks: previous.tasks.map((row) => row.taskId === saved.taskId && row.nodeId === saved.nodeId ? saved : row) } : previous);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "设置没有保存"); }
    finally { setPending(""); }
  }

  const status = { active: "进行中", completed: "已关闭", blocked: "阻塞", cancelled: "已取消", unknown: "未知" };
  const receiptStates: Record<string, string> = { queued: "已排队", in_progress: "回合进行中", completed: "回合已返回", uncertain: "提交结果待核对", not_dispatched: "未发出请求", preflight_resumable: "发送前中止" };
  if (live?.configured && live.tasks.length) {
    const shared = threads.find((thread) => thread.upstreamConversationId === follow?.conversationId);
    return <section className="pb-section"><div className="pb-row"><h3>NexusDock 官方任务</h3>
      <button type="button" onClick={() => void refresh()} disabled={Boolean(pending)}>立即同步</button></div>
      {follow?.configured && <p className="pb-meta">每 {Math.round((follow.intervalSeconds ?? 1_800) / 60)} 分钟最多发送一批。{shared && <a href={existingThreadUrl(shared.id)}>打开共享 Thread</a>}</p>}
      <ul className="pb-task-list">{live.tasks.map((task) => {
        const receipt = follow?.tasks.find((row) => row.projectId === projectId && row.taskId === task.taskId && row.nodeId === task.nodeId);
        const canEnable = Boolean(follow?.configured && task.available && task.officialProjectVerified && task.status === "active");
        return <li className="pb-live-task" key={`${task.nodeId}/${task.taskId}`}>
          <div><strong>{task.title}</strong><small>{task.taskId}{task.stepId ? ` · ${task.stepId}` : ""}</small>
            <small>{status[task.status] ?? "未知"} · {task.completedSteps}/{task.totalSteps} 步{task.review === "pass" && " · 已通过最终验收"}</small>
            {task.observedAt && <small>{new Date(task.observedAt).toLocaleString()} 回读{!task.available && " · 当前同步不可用"}</small>}</div>
          <label><input type="checkbox" checked={task.enabled} disabled={Boolean(pending) || (!task.enabled && !canEnable)} onChange={(event) => void toggle(task, event.target.checked)} />自动跟进</label>
          {receipt && <details><summary>{receiptStates[receipt.state] ?? "待核对"} · 批次 {receipt.batchId.slice(0, 10)}</summary>
            <p className="pb-meta">{new Date(receipt.updatedAt).toLocaleString()} · {receipt.stepId}</p>
            {receipt.receipts.length ? <ul>{receipt.receipts.map((result) => <li key={result.resultId}>{result.action === "get" ? "官方任务查询回执" : "NexusDock 工具回执"} · <code>{result.resultId}</code></li>)}</ul>
              : <p className="pb-meta">本任务尚无可核实的独立工具回执。</p>}
          </details>}
        </li>;
      })}</ul>
      {error && <p className="pb-error" role="alert">{error}</p>}
    </section>;
  }
  if (!tasks.length) return null;
  return <section className="pb-section"><h3>NexusDock 官方任务</h3>
    {live && !live.configured && <p className="pb-meta">实时连接待授权。以下是上次核实的任务记录。</p>}
    <ul className="pb-threads">{tasks.map((task) => <li key={task.id}>
      <strong>{task.title}</strong><span>{status[task.status]} · {task.completedSteps}/{task.totalSteps} 步{task.review === "pass" && " · 已通过最终验收"}</span>
      <small className="pb-meta">{new Date(task.observedAt).toLocaleString()} 回读</small>
    </li>)}</ul>
  </section>;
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
      <div className="pb-actions">
        <a className="pb-button" href={threadUrl(project.id, "chat")}>新建 Chat Thread</a>
        <a className="pb-button pb-primary" href={threadUrl(project.id, "work")}>新建 Work Thread</a>
      </div>
    </header>
    <section className="pb-section"><div className="pb-row"><h3>任务进程</h3><button type="button" onClick={() => setEditing(null)}>新建任务</button></div>
      {editing !== undefined && <TaskEditor key={editing?.id ?? "new"} task={editing} project={project} onCancel={() => setEditing(undefined)} onSave={() => { setEditing(undefined); reload(); }} />}
      {!tasks.length && <p className="pb-meta">这个项目还没有任务。</p>}
      <ul className="pb-task-list">{tasks.map((task) => <li key={task.id}>
        <div><strong>{task.title}</strong><small>{task.dueDate ?? "未安排日期"}</small></div>
        <State state={task.state} /><Progress value={task.progress} />
        <div className="pb-actions">
          <a href={task.threadId ? existingThreadUrl(task.threadId) : threadUrl(project.id, "work", task.id)}>{task.threadId ? "继续原 Thread" : "开始 Work"}</a>
          <button type="button" onClick={() => setEditing(task)}>编辑</button>
        </div>
      </li>)}</ul>
    </section>
    <section className="pb-section"><h3>Thread</h3>
      {project.threads.length ? <ul className="pb-threads">{project.threads.map((thread) => <li key={thread.id}>
        <span className="pb-mode">{thread.mode === "work" ? "Work" : "Chat"}</span><a href={existingThreadUrl(thread.id)}>{thread.title}</a>
      </li>)}</ul> : <p className="pb-meta">暂无 Thread。</p>}
    </section>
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
    <OfficialEvidence projectId={project.id} threads={snapshot.projects.flatMap((item) => item.threads)} />
    <LocalAgentProfile projectId={project.id} />
  </article>;
}

export default function ProjectBoard() {
  const embedded = inEmbeddedWorkbench();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [period, setPeriod] = useState<Period>("week");
  const [selected, setSelected] = useState(() => new URLSearchParams(window.location.search).get("project"));
  const project = snapshot?.projects.find((item) => item.id === selected);
  const today = new Date();
  const tasks = snapshot?.tasks ?? [];
  const scheduled = tasks.filter((item) => inPeriod(item, period, today)).sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"));
  const undated = tasks.filter((item) => !item.dueDate);
  function select(id: string) {
    setSelected(id);
    const url = new URL(window.location.href);
    url.searchParams.set("project", id);
    window.history.replaceState(window.history.state, "", url);
  }
  const reload = () => setRevision((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    document.title = "Mirror · 项目总览";
    setError("");
    void boardRequest<Snapshot>("", { signal: controller.signal }).then(setSnapshot).catch((failure: Error) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [revision]);

  return <div className={`pb-app${embedded ? " pb-embedded" : ""}`} lang="zh-CN">
    {!embedded && <header className="pb-top"><a href="/mirror/project-board" className="pb-brand"><span aria-hidden="true">◈</span> Mirror</a>
      <nav aria-label="Mirror"><a href="/mirror/project-board" aria-current="page">项目总览</a><a href="/mirror/workbench">项目工作台</a><a href="/">ChatGPT</a><a href="/mirror/api-docs">API</a></nav>
    </header>}
    <main className="pb-main">
      <div className="pb-row pb-masthead"><h1>项目总览</h1><a className="pb-button pb-primary" href={embeddedWorkbenchPath("/mirror/workbench?new=project")}>新建项目</a></div>
      {error && <p className="pb-error" role="alert">{error} <button type="button" onClick={reload}>重新加载</button></p>}
      {!snapshot && !error && <p role="status">正在加载看板…</p>}
      {snapshot && <>
        <div className="pb-counts" aria-label="任务汇总">{(["in_progress", "blocked", "review", "completed"] as const).map((key) => <div key={key}><State state={key} /><strong>{tasks.filter((item) => item.state === key).length}</strong></div>)}</div>
        <div className="pb-columns"><div className="pb-overviews">
          <section className="pb-panel" aria-label="项目列表"><div className="pb-row"><h2>项目</h2><span className="pb-meta">{snapshot.projects.length} 个</span></div>
            {!snapshot.projects.length && <p className="pb-meta">创建项目后，可以在这里管理任务和 Thread。</p>}
            <div className="pb-projects">{snapshot.projects.map((item) => {
              const projectTasks = tasks.filter((task) => task.projectId === item.id);
              const complete = projectTasks.filter((task) => task.state === "completed").length;
              const progress = projectTasks.length ? Math.round(projectTasks.reduce((sum, task) => sum + task.progress, 0) / projectTasks.length) : null;
              return <button key={item.id} type="button" className="pb-project" aria-label={`查看 ${item.name}`} aria-pressed={selected === item.id} onClick={() => select(item.id)}>
                <span><strong>{item.name}</strong><small>{projectTasks.length} 项任务 · {item.threads.length} 条 Thread</small></span>
                {projectTasks.length > 0 && complete === projectTasks.length ? <State state="completed" /> : <Progress value={progress} />}
              </button>;
            })}</div>
          </section>
          <section className="pb-panel" aria-label="任务日程"><h2>任务日程</h2><div className="pb-period" aria-label="日期范围">{(Object.entries(periods) as [Period, string][]).map(([value, label]) => <button key={value} type="button" aria-pressed={period === value} onClick={() => setPeriod(value)}>{label}</button>)}</div>
            {!scheduled.length && <p className="pb-meta">这个时段没有安排任务。</p>}
            <ul className="pb-agenda">{scheduled.map((task) => <li key={task.id}><time dateTime={task.dueDate ?? undefined}>{task.dueDate ?? "未安排"}</time><button type="button" onClick={() => select(task.projectId)}>{task.title}</button><State state={task.state} /></li>)}</ul>
            {period !== "all" && undated.length > 0 && <button type="button" onClick={() => setPeriod("all")}>查看全部和 {undated.length} 项未安排任务</button>}
          </section>
        </div>{project ? <ProjectDetail key={project.id} project={project} snapshot={snapshot} reload={reload} select={select} /> : <section className="pb-panel pb-placeholder"><h2>选择项目</h2><p>查看它的任务、Thread、项目关联和仓库同步。</p></section>}</div>
      </>}
    </main>
  </div>;
}
