import {
  CalendarBlank, CaretDown, CaretLeft, CaretRight, Circle, Folder, Gear, MagnifyingGlass, PencilSimple, Plus,
  Sidebar, Sparkle, NotePencil, Stack, Tray,
} from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import type { Task, Workspace } from "./types";
import { dayOffset } from "./daily-planning";
import { localIsoDate } from "./date-utils";
import { taskAuditTimes } from "./task-activity";
import type { TaskListView } from "./task-filtering";

export type DailyView = { kind: "plan" } | { kind: "inbox" } | { kind: "updates" };
export type View = TaskListView | DailyView | { kind: "integration" } | { kind: "settings" };

export function isDailyView(view: View): view is DailyView {
  return view.kind === "plan" || view.kind === "inbox" || view.kind === "updates";
}

const links = [
  { kind: "inbox", label: "收集箱", icon: Tray },
  { kind: "plan", label: "今日计划", icon: CalendarBlank },
  { kind: "updates", label: "AI 更新", icon: Sparkle },
  { kind: "all", label: "全部任务", icon: Stack },
] as const;

function recentLabel(timestamp: string | null, today: string) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  const day = localIsoDate(date);
  if (day === today) return timestampLabel(date);
  if (day === dayOffset(today, -1)) return "昨天";
  if (day > dayOffset(today, -7) && day < today) return "周" + "日一二三四五六"[date.getDay()];
  return (date.getMonth() + 1) + "/" + date.getDate();
}

function timestampLabel(date: Date) {
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

function recentByProject(tasks: Task[]) {
  const grouped = new Map<string, { task: Task; updated: string | null }[]>();
  for (const task of tasks) {
    if (task.archived || task.status === "done") continue;
    const list = grouped.get(task.projectId) ?? [];
    const { updatedAt, createdAt } = taskAuditTimes(task);
    list.push({ task, updated: updatedAt ?? createdAt });
    grouped.set(task.projectId, list);
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => (b.updated ? Date.parse(b.updated) : 0) - (a.updated ? Date.parse(a.updated) : 0));
  }
  return grouped;
}

export function DailySidebar({
  workspace, view, today, selectedId, inboxCount, unread, hasUpdate,
  onView, onSelect, onCreateProject, onEditProject, onSearch, onCapture, onCollapse, onBack, onForward,
}: {
  workspace: Workspace; view: View; today: string; selectedId: string | null;
  inboxCount: number; unread: number; hasUpdate: boolean;
  onView: (view: View) => void; onSelect: (id: string, opener: HTMLElement) => void;
  onCreateProject: () => void; onEditProject: (id: string) => void; onSearch: () => void; onCapture: () => void;
  onCollapse: () => void; onBack?: () => void; onForward?: () => void;
}) {
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const recent = useMemo(() => recentByProject(workspace.tasks), [workspace.tasks]);
  function toggle(id: string) {
    setClosed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  return <aside className="day-sidebar" aria-label="任务侧栏">
    <div className="rail-tools">
      <button type="button" title="收起侧栏" aria-label="收起侧栏" onClick={onCollapse}><Sidebar /></button>
      <button type="button" title="后退" aria-label="后退" onClick={onBack} disabled={!onBack}><CaretLeft /></button>
      <button type="button" title="前进" aria-label="前进" onClick={onForward} disabled={!onForward}><CaretRight /></button>
    </div>
    <div className="rail-shortcuts">
      <button type="button" onClick={onCapture} title="随手记 (Ctrl+K)"><NotePencil />随手记</button>
      <button type="button" onClick={onSearch} title="搜索全部任务 (Ctrl+F)"><MagnifyingGlass />搜索</button>
    </div>
    <nav className="rail-links" aria-label="主要导航">
      {links.map(({ kind, label, icon: Icon }) => {
        const count = kind === "inbox" ? inboxCount : kind === "updates" ? unread : 0;
        return <button key={kind} type="button" aria-current={view.kind === kind ? "page" : undefined} onClick={() => onView({ kind })}>
          <Icon /><span>{label}</span>
          {kind === "updates" && unread > 0 && <Circle weight="fill" className="rail-dot" aria-label="有未读更新" />}
          {count > 0 && <span className="rail-count">{count}</span>}
        </button>;
      })}
    </nav>
    <div className="rail-heading">
      <span>项目</span><button type="button" onClick={onCreateProject} title="新建项目" aria-label="新建项目"><Plus /></button>
    </div>
    <nav className="rail-projects" aria-label="本地项目">
      {workspace.projects.map((project) => {
        const expanded = !closed.has(project.id);
        const tasks = recent.get(project.id)?.slice(0, 2) ?? [];
        const selected = view.kind === "project" && view.projectId === project.id;
        return <div key={project.id} className="rail-project">
          <div className={"rail-folder" + (selected ? " is-current" : "")}>
            <button type="button" aria-expanded={expanded} aria-label={(expanded ? "收起" : "展开") + project.name}
              onClick={() => toggle(project.id)}>{expanded ? <CaretDown /> : <CaretRight />}</button>
            <button type="button" className="rail-name" title={project.name} aria-current={selected ? "page" : undefined}
              onClick={() => onView({ kind: "project", projectId: project.id })}>
              <Folder style={{ color: project.color }} /><span>{project.name}</span>
            </button>
            <button type="button" className="rail-edit" title="编辑项目" aria-label={"编辑项目 " + project.name}
              onClick={() => onEditProject(project.id)}><PencilSimple /></button>
          </div>
          {expanded && tasks.map(({ task, updated }) => <button key={task.id} type="button" className="rail-task"
            aria-expanded={selectedId === task.id} title={task.title} onClick={(event) => onSelect(task.id, event.currentTarget)}>
            <Circle /><span>{task.title}</span><small>{recentLabel(updated, today)}</small>
          </button>)}
        </div>;
      })}
      {!workspace.projects.length && <button className="rail-empty" onClick={onCreateProject}><Plus />创建第一个项目</button>}
    </nav>
    <div className="rail-bottom">
      <button type="button" aria-current={view.kind === "settings" ? "page" : undefined} onClick={() => onView({ kind: "settings" })}>
        <Gear />设置{hasUpdate && <span className="rail-count">可更新</span>}
      </button>
    </div>
  </aside>;
}
