import {
  CalendarBlank, CaretDown, CaretLeft, CaretRight, CheckCircle, Circle, DotsThree, Folder, Gear, MagnifyingGlass, PencilSimple, Plus,
  Sidebar, Sparkle, NotePencil, Stack, Trash, Tray,
} from "@phosphor-icons/react";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Workspace } from "./types";
import type { SoftwareUpdateSnapshot } from "./software-update-manager";
import { dayOffset, recentByProject, type SidebarTask } from "./daily-planning";
import { localIsoDate } from "./date-utils";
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

const previewSize = 5;
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function recentLabel(timestamp: string | null, today: string) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  const day = localIsoDate(date);
  if (day === today) return timeFormat.format(date);
  if (day === dayOffset(today, -1)) return "昨天";
  if (day > dayOffset(today, -7) && day < today) return "周" + "日一二三四五六"[date.getDay()];
  return (date.getMonth() + 1) + "/" + date.getDate();
}

function ProjectTasks({ name, tasks, today, selectedId, expanded, onSelect }: {
  name: string; tasks: SidebarTask[]; today: string; selectedId: string | null; expanded: boolean;
  onSelect: (id: string, opener: HTMLElement) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const listId = useId();
  const firstExtra = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    const target = showAll ? firstExtra.current : more.current;
    if (!target) return;
    target.focus({ preventScroll: true });
    const project = target.closest<HTMLElement>(".rail-project");
    const rail = project?.parentElement;
    // Keep the folder name in view when the whole group fits. For longer
    // lists, anchor on the first newly available task or the restored toggle.
    const anchor = project && rail && project.offsetHeight <= rail.clientHeight ? project : target;
    anchor.scrollIntoView({ block: "nearest" });
  }, [showAll]);
  if (!expanded || tasks.length === 0) return null;
  const visible = showAll ? tasks : tasks.slice(0, previewSize);
  const action = showAll ? "收起" : "展开全部";
  return <>
    <div id={listId}>
      {visible.map(({ task, updated }, index) => {
        const done = task.status === "done";
        return <button key={task.id} type="button" className={"rail-task" + (done ? " is-done" : "")}
          ref={index === previewSize ? firstExtra : undefined}
          aria-label={done ? task.title + "，已完成" : task.title} aria-expanded={selectedId === task.id}
          title={task.title} onClick={(event) => onSelect(task.id, event.currentTarget)}>
          {done ? <CheckCircle /> : <Circle />}<span>{task.title}</span><small>{recentLabel(updated, today)}</small>
        </button>;
      })}
    </div>
    {tasks.length > previewSize && <button ref={more} className="rail-task-toggle" type="button"
      aria-label={action + "“" + name + "”的任务，共 " + tasks.length + " 条"}
      aria-expanded={showAll} aria-controls={listId}
      onClick={() => { moveFocus.current = true; setShowAll(!showAll); }}>
      <CaretDown />{action}{!showAll && <small>（共 {tasks.length} 条）</small>}
    </button>}
  </>;
}

type MenuAnchor = { id: string; trigger: HTMLButtonElement; last: boolean };

function ProjectMenu({ id, anchor, dismiss, edit, remove }: {
  id: string; anchor: MenuAnchor; dismiss: () => void; edit: () => void; remove: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = panel.current!;
    const rect = anchor.trigger.getBoundingClientRect();
    const below = rect.bottom + 4;
    const bottom = anchor.trigger.closest("nav")!.getBoundingClientRect().bottom;
    const top = below + menu.offsetHeight <= bottom ? below : rect.top - menu.offsetHeight - 4;
    menu.style.top = Math.max(8, top) + "px";
    menu.style.left = Math.max(8, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + "px";
    menu.querySelector<HTMLElement>(anchor.last ? "button:last-child" : "button")?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.contains(target) && !anchor.trigger.contains(target)) dismiss();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", dismiss);
    };
  }, [anchor, dismiss]);

  const close = () => {
    dismiss();
    anchor.trigger.focus({ preventScroll: true });
  };
  return <div id={id} className="rail-menu" role="menu" aria-label="项目操作" ref={panel}
    onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== anchor.trigger) dismiss();
    }}
    onKeyDown={(event) => {
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const items = Array.from(event.currentTarget.querySelectorAll("button"));
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
        (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus({ preventScroll: true });
    }}>
    <button type="button" role="menuitem" tabIndex={-1} onClick={() => { close(); edit(); }}>
      <PencilSimple />编辑项目
    </button>
    <button type="button" role="menuitem" tabIndex={-1} onClick={() => { close(); remove(); }}>
      <Trash />删除项目…
    </button>
  </div>;
}

export function DailySidebar({
  workspace, view, today, selectedId, inboxCount, unread, softwareUpdate,
  onView, onSelect, onCreateProject, onEditProject, onDeleteProject, onProjectCapture, onSearch, onCapture, onCollapse, onBack, onForward,
}: {
  workspace: Workspace; view: View; today: string; selectedId: string | null;
  inboxCount: number; unread: number;
  softwareUpdate: Pick<SoftwareUpdateSnapshot, "phase" | "availableVersion" | "currentVersion">;
  onView: (view: View) => void; onSelect: (id: string, opener: HTMLElement) => void;
  onCreateProject: () => void; onEditProject: (id: string) => void; onSearch: () => void; onCapture: () => void;
  onDeleteProject: (id: string) => void; onProjectCapture: (id: string) => void;
  onCollapse: () => void; onBack?: () => void; onForward?: () => void;
}) {
  const { phase, availableVersion, currentVersion } = softwareUpdate;
  const hasUpdate = phase === "available" && availableVersion && availableVersion !== currentVersion;
  const menuId = useId();
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const dismiss = useCallback(() => setMenu(null), []);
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
    <nav className="rail-projects" aria-label="本地项目" onScroll={menu ? dismiss : undefined}>
      {workspace.projects.map((project) => {
        const expanded = !closed.has(project.id);
        const opened = menu?.id === project.id;
        const tasks = recent.get(project.id) ?? [];
        const selected = view.kind === "project" && view.projectId === project.id;
        return <div key={project.id} className="rail-project">
          <div className={"rail-folder" + (selected ? " is-current" : "")}>
            <button type="button" aria-expanded={expanded} aria-label={(expanded ? "收起" : "展开") + project.name}
              onClick={() => toggle(project.id)}>{expanded ? <CaretDown /> : <CaretRight />}</button>
            <button type="button" className="rail-name" title={project.name} aria-current={selected ? "page" : undefined}
              onClick={() => onView({ kind: "project", projectId: project.id })}>
              <Folder style={{ color: project.color }} /><span>{project.name}</span>
            </button>
            <button type="button" className="rail-action rail-more" aria-label={project.name + "的更多操作"}
              aria-haspopup="menu" aria-expanded={opened} aria-controls={opened ? menuId : undefined} title="更多操作"
              onClick={(event) => setMenu(opened ? null : { id: project.id, trigger: event.currentTarget, last: false })}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                setMenu({ id: project.id, trigger: event.currentTarget, last: event.key === "ArrowUp" });
              }}><DotsThree weight="bold" /></button>
            <button type="button" className="rail-action rail-compose" title={"在“" + project.name + "”中新建任务"}
              aria-label={"在“" + project.name + "”中新建任务"} onClick={() => onProjectCapture(project.id)}><NotePencil /></button>
            {opened && <ProjectMenu id={menuId} anchor={menu} dismiss={dismiss}
              edit={() => onEditProject(project.id)} remove={() => onDeleteProject(project.id)} />}
          </div>
          <ProjectTasks name={project.name} tasks={tasks} today={today} selectedId={selectedId}
            expanded={expanded} onSelect={onSelect} />
        </div>;
      })}
      {!workspace.projects.length && <button className="rail-empty" onClick={onCreateProject}><Plus />创建第一个项目</button>}
    </nav>
    <div className="rail-bottom">
      <button type="button" aria-current={view.kind === "settings" ? "page" : undefined} onClick={() => onView({ kind: "settings" })}>
        <Gear />设置{hasUpdate && <span className="rail-count" title={"可更新至 " + availableVersion}>可更新</span>}
      </button>
    </div>
  </aside>;
}
