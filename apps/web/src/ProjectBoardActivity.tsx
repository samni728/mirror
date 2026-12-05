import { useState } from "react";

export type ActivityChat = {
  key: string;
  title: string;
  href: string;
  updatedAt: string;
  status: string;
  project?: string;
  native?: boolean;
  closed?: boolean;
};

const pageSize = 4;

function ChatActivityList({ title, id, chats, embedded, pending }: {
  title: string; id: string; chats: ActivityChat[]; embedded: boolean; pending: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  return <section className="pb-activity-card" aria-labelledby={id}>
    <div className="pb-row">
      <h3 id={id}>{title}</h3>
      <span className="pb-activity-count">{chats.length}</span>
    </div>
    {!chats.length && <p className="pb-meta">{pending ? "正在读取对话…" : id === "pb-today" ? "今天暂无近期对话" : "未发现昨天待续的对话"}</p>}
    <ul className="pb-activity-list">{chats.slice(0, expanded ? undefined : pageSize).map((chat) =>
      <li key={chat.key}>
        <div><a href={chat.href} target={chat.native && embedded ? "_top" : undefined}>{chat.title}</a>
          {chat.project && <small>{chat.project}</small>}</div>
        <span className="pb-state" data-closed={chat.closed || undefined}>{chat.status}</span>
      </li>)}</ul>
    {chats.length > pageSize && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "收起" : `查看全部 ${chats.length} 条`}
    </button>}
  </section>;
}

export default function ProjectBoardActivity({ chats, now, timeZone, recentStatus, embedded, onRefresh }: {
  chats: ActivityChat[]; now: Date; timeZone?: string; recentStatus: "loading" | "loaded" | "unavailable";
  embedded: boolean; onRefresh: () => void;
}) {
  const clock = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const localDay = (date: Date | number) => {
    const parts = Object.fromEntries(clock.formatToParts(date).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
  const today = localDay(now);
  const priorDay = new Date(today + "T12:00:00Z");
  priorDay.setUTCDate(priorDay.getUTCDate() - 1);
  const yesterday = priorDay.toISOString().slice(0, 10);
  const displayDate = new Intl.DateTimeFormat("zh-CN", { timeZone, month: "long", day: "numeric", weekday: "long" }).format(now);
  const todaysChats: ActivityChat[] = [];
  const carryover: ActivityChat[] = [];
  for (const chat of [...chats].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))) {
    const updatedAt = Date.parse(chat.updatedAt);
    if (!Number.isFinite(updatedAt) || updatedAt > now.getTime()) continue;
    const day = localDay(updatedAt);
    if (day === today) todaysChats.push(chat);
    if (day === yesterday && !chat.closed) carryover.push(chat);
  }

  return <section className="pb-activity" aria-labelledby="pb-activity-title">
    <div className="pb-row pb-activity-heading">
      <div><time dateTime={today}>{displayDate}</time><h2 id="pb-activity-title">对话动态</h2></div>
      <button type="button" disabled={recentStatus === "loading"} onClick={onRefresh}>更新对话</button>
    </div>
    {recentStatus === "unavailable" && <p className="pb-activity-note" role="status">原生对话暂时无法更新，已保留可用记录。</p>}
    <div className="pb-activity-grid">
      <ChatActivityList title="今天的对话" id="pb-today" chats={todaysChats} embedded={embedded} pending={recentStatus === "loading"} />
      <ChatActivityList title="昨天待续" id="pb-yesterday" chats={carryover} embedded={embedded} pending={recentStatus === "loading"} />
    </div>
  </section>;
}
