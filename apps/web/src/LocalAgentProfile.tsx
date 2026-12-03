import { useEffect, useId, useState, type CSSProperties, type FormEvent } from "react";

type AgentFields = { name: string; role: string; instructions: string };
type AgentProfile = AgentFields & { updatedAt: string };
type Note = { id: string; title: string; content: string; updatedAt: string };
type Snapshot = { profile: AgentProfile | null; notes: Note[] };
type Draft = { id?: string; title: string; content: string };

const emptyProfile: AgentFields = { name: "", role: "", instructions: "" };
const fullWidth = { gridColumn: "1 / -1" };
const textareaStyle: CSSProperties = {
  boxSizing: "border-box", width: "100%", minWidth: 0, padding: 6, color: "inherit",
  border: "1px solid #cbd5c8", borderRadius: 6, background: "#fff", font: "inherit", resize: "vertical",
};

async function localRequest<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.error === "string" ? body.error : `请求失败（${response.status}）`);
  }
  return response.json() as Promise<T>;
}

function write(method: "POST" | "PATCH", fields: unknown): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(fields) };
}

function AgentProfilePanel({ projectId }: { projectId: string }) {
  const sectionId = useId();
  const entry = `/api/workbench/board/projects/${encodeURIComponent(projectId)}/local-agent`;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [profile, setProfile] = useState<AgentFields>(emptyProfile);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pending, setPending] = useState<"profile" | "note" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void localRequest<Snapshot>(entry, { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      setSnapshot(data);
      const fields = data.profile;
      setProfile(fields ? { name: fields.name, role: fields.role, instructions: fields.instructions } : emptyProfile);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "无法读取本地 Agent 与文档");
    });
    return () => controller.abort();
  }, [entry, reload]);

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending("profile");
    setError("");
    setNotice("");
    try {
      const { name, role, instructions, updatedAt } = await localRequest<AgentProfile>(entry, write("PATCH", profile));
      setProfile({ name, role, instructions });
      setSnapshot((old) => old && { ...old, profile: { name, role, instructions, updatedAt } });
      setNotice("已保存 Agent 配置。");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Agent 配置保存失败");
    } finally { setPending(null); }
  }

  async function saveNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || pending) return;
    setPending("note");
    setError("");
    setNotice("");
    const { id, title, content } = draft;
    try {
      const saved = await localRequest<Note>(`${entry}/notes${id ? `/${encodeURIComponent(id)}` : ""}`,
        write(id ? "PATCH" : "POST", { title, content }));
      setSnapshot((old) => old && { ...old, notes: [saved, ...old.notes.filter((item) => item.id !== saved.id)] });
      setDraft(saved);
      setNotice("已保存本地文档。");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "本地文档保存失败");
    } finally { setPending(null); }
  }

  function editNote(note: Draft | null) {
    setError("");
    setNotice("");
    setDraft(note);
  }

  return <section className="pb-section" aria-labelledby={sectionId}>
    <h3 id={sectionId}>本地 Agent 与验收文档</h3>
    {error && <p className="pb-error" role="alert">{error}</p>}
    {notice && <p className="pb-meta" role="status">{notice}</p>}
    {!snapshot ? error
      ? <button type="button" onClick={() => { setError(""); setReload((version) => version + 1); }}>重新加载</button>
      : <p className="pb-meta" role="status">正在读取本地内容…</p>
      : <>
        <p className="pb-meta">Agent 配置和验收文档保存在 Mirror 本地。</p>
        <form className="pb-form" aria-label="本地 Agent 配置" onSubmit={(event) => void saveProfile(event)}>
          <label>Agent 名称<input maxLength={120} disabled={!!pending} value={profile.name}
            onChange={(event) => setProfile({ ...profile, name: event.target.value })} /></label>
          <label>Agent 职责<input maxLength={200} disabled={!!pending} value={profile.role}
            onChange={(event) => setProfile({ ...profile, role: event.target.value })} /></label>
          <label style={fullWidth}>Agent 工作说明<textarea style={textareaStyle} maxLength={16_000} rows={4}
            disabled={!!pending} value={profile.instructions} onChange={(event) => setProfile({ ...profile, instructions: event.target.value })} /></label>
          <div className="pb-actions"><button type="submit" className="pb-primary" disabled={!!pending}>
            {pending === "profile" ? "正在保存…" : "保存 Agent 配置"}
          </button></div>
        </form>
        <h4>验收文档</h4>
        <button type="button" disabled={!!pending || snapshot.notes.length >= 50}
          onClick={() => editNote({ title: "", content: "" })}>新建本地文档</button>
        {snapshot.notes.length ? <ul className="pb-task-list" aria-label="本地文档">
          {snapshot.notes.map((note) => <li key={note.id}>
            <div><strong>{note.title}</strong></div>
            <button type="button" disabled={!!pending} aria-pressed={draft?.id === note.id}
              aria-label={`打开 ${note.title}`} onClick={() => editNote(note)}>打开</button>
          </li>)}
        </ul> : !draft && <p className="pb-meta">还没有验收文档。</p>}
        {draft && <form className="pb-form" aria-label="本地文档编辑" onSubmit={(event) => void saveNote(event)}>
          <label style={fullWidth}>文档标题<input maxLength={120} disabled={!!pending} required value={draft.title}
            onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></label>
          <label style={fullWidth}>正文<textarea style={textareaStyle} maxLength={24_000} rows={8}
            disabled={!!pending} value={draft.content} onChange={(event) => setDraft({ ...draft, content: event.target.value })} /></label>
          <div className="pb-actions">
            <button type="submit" className="pb-primary" disabled={!!pending}>{pending === "note" ? "正在保存…" : "保存文档"}</button>
            <button type="button" disabled={!!pending} onClick={() => editNote(null)}>关闭文档</button>
          </div>
        </form>}
      </>}
  </section>;
}

export default function LocalAgentProfile({ projectId }: { projectId: string }) {
  return <AgentProfilePanel key={projectId} projectId={projectId} />;
}
