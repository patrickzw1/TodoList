import {
  ArrowRight, CalendarBlank, CalendarMinus, CaretDown, CaretRight, Check, CheckCircle, Circle, Folder, Tray,
} from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { isOverdue, localIsoDate, normalizeOptionalDueDate, taskDueLabel, todayHeading, UNSCHEDULED_DUE_DATE } from "./date-utils";
import { dayOffset, markUpdatesRead, movePlannedTask, planForToday, type UpdateRow } from "./daily-planning";
import { calendarDateLabel, searchTasks } from "./task-filtering";
import { formatActivityTime } from "./task-activity";
import { TaskDragPreview, TaskReorderHandle, usePointerTaskReorder } from "./task-reorder";
import type { Task, Workspace } from "./types";
import type { DailyView } from "./DailySidebar";

type Props = {
  view: DailyView;
  workspace: Workspace;
  date: Date;
  inbox: Task[];
  updates: UpdateRow[];
  query: string;
  projectId: string;
  selectedId: string | null;
  commit: (apply: (current: Workspace) => Workspace) => boolean;
  onSelect: (id: string, opener: HTMLElement) => void;
  onToggle: (id: string) => void;
  onSchedule: (id: string, day: string | null) => void;
  onInbox: () => void;
  onCapture: () => void;
  onCreateProject: () => void;
  onIntegration: () => void;
};

type Group = keyof ReturnType<typeof planForToday> | "inbox";

function dueText(task: Task, date: Date) {
  if (normalizeOptionalDueDate(task.dueDate) === UNSCHEDULED_DUE_DATE || task.status === "done") return "";
  const label = taskDueLabel(task.dueDate, task.dueLabel, date);
  return isOverdue(task.dueDate, date) ? label : label + "到期";
}

function TaskLine({ task, group, date, project, selectedId, onToggle, onSelect, onSchedule, planned, order, drag, move }: {
  task: Task; group: Group; project: string; planned?: string; order: string[];
  drag: ReturnType<typeof usePointerTaskReorder>;
  move: (targetId: string, position: "before" | "after") => void;
} & Pick<Props, "date" | "selectedId" | "onToggle" | "onSelect" | "onSchedule">) {
  const done = task.status === "done";
  const due = dueText(task, date);
  const today = localIsoDate(date);
  const previous = group === "previous";
  const waiting = group === "waiting";
  const showProject = !previous && !waiting;
  const reason = task.dependencies[0] || "已阻塞";
  const progress = task.subtasks.length
    ? task.subtasks.filter((item) => item.completed).length + "/" + task.subtasks.length : "";
  const secondary = [
    progress,
    previous && planned && planned !== dayOffset(today, -1) ? calendarDateLabel(planned, date) + "计划" : "",
    group !== "focus" && due,
    group === "due" && planned && planned > today && "计划于" + calendarDateLabel(planned, date),
    group === "inbox" && task.status === "blocked" && reason,
  ].filter(Boolean).join(" · ");
  const drop = drag.dropIndicator?.taskId === task.id ? " drop-" + drag.dropIndicator.position : "";
  return <div data-task-id={task.id}
    className={["day-row", "row-" + group, secondary && "has-subline", selectedId === task.id && "is-selected",
      drag.dragPreview?.taskId === task.id && "is-reordering", drop].filter(Boolean).join(" ")}>
    {group === "focus" && order.length > 1 && <TaskReorderHandle task={task} order={order} drag={drag} moveTask={move} />}
    <button type="button" className="day-check" aria-label={(done ? "重新打开任务 " : "标记完成 ") + task.title}
      onClick={() => onToggle(task.id)}>{done ? <CheckCircle weight="fill" /> : <Circle />}</button>
    <button type="button" className="day-open" title={task.title} aria-expanded={selectedId === task.id}
      onClick={(event) => onSelect(task.id, event.currentTarget)}>
      <span className="day-task-text">
        <strong>{task.title}</strong>
        {secondary && <small className={due && group !== "focus" ? "day-urgent" : ""}>{secondary}</small>}
      </span>
      {showProject && <span className="day-project" title={project}><Folder /><span>{project}</span></span>}
      {waiting && <span className="day-wait" title={reason}>{reason}</span>}
      {group === "focus" && <span className={"day-deadline" + (task.dueDate <= today ? " day-urgent" : "")}>{due}</span>}
    </button>
    {previous && <div className="day-actions">
      <button type="button" onClick={() => onSchedule(task.id, today)}>继续</button>
      <button type="button" title="推迟到明天，保留截止日" onClick={() => onSchedule(task.id, dayOffset(today, 1))}>推迟</button>
    </div>}
    {(group === "inbox" || group === "due") && <button className="day-add" type="button" onClick={() => onSchedule(task.id, today)}>
      <CalendarBlank />加入今天
    </button>}
    {group === "focus" && <button type="button" className="day-remove" title="移出计划，保留截止日"
      aria-label={"移出计划 " + task.title} onClick={() => onSchedule(task.id, null)}><CalendarMinus /></button>}
  </div>;
}

export function DailyPanel(props: Props) {
  const { view, workspace, date, inbox, updates, query, projectId, selectedId, commit, onSelect,
    onSchedule, onToggle, onCapture, onInbox, onCreateProject, onIntegration } = props;
  const today = localIsoDate(date);
  const [showDone, setShowDone] = useState(false);
  const drag = usePointerTaskReorder(".row-focus", ".day-scroll");
  const groups = useMemo(() => view.kind === "plan" ? planForToday(workspace, today) : null, [view.kind, workspace, today]);
  const projects = useMemo(() => new Map(workspace.projects.map((project) => [project.id, project.name])), [workspace.projects]);
  const plans = useMemo(() => new Map(workspace.dailyPlan?.map((entry) => [entry.taskId, entry.date])), [workspace.dailyPlan]);

  if (view.kind === "updates") return <UpdateFeed updates={updates} workspace={workspace} query={query} projectId={projectId}
    onSelect={onSelect} selectedId={selectedId} commit={commit} onIntegration={onIntegration} />;

  const filter = (tasks: Task[]) => searchTasks(projectId ? tasks.filter((task) => task.projectId === projectId) : tasks,
    workspace.projects, query);
  const filtered = Boolean(query.trim() || projectId);
  const isInbox = view.kind === "inbox";
  const primary = filter(groups ? groups.focus : inbox);
  const previous = groups ? filter(groups.previous) : [], due = groups ? filter(groups.due) : [];
  const waiting = groups ? filter(groups.waiting) : [], done = groups ? filter(groups.done) : [];
  const order = groups ? primary.map((task) => task.id) : [];
  const yesterday = dayOffset(today, -1);
  const onlyYesterday = previous.every((task) => plans.get(task.id) === yesterday);
  const noResults = !primary.length && (isInbox || !(previous.length || due.length || waiting.length || done.length));
  function rows(list: Task[], group: Group) {
    return list.map((task) => <TaskLine key={task.id} task={task} group={group} date={date} project={projects.get(task.projectId) ?? ""}
      selectedId={selectedId} onSelect={onSelect} onToggle={onToggle} onSchedule={onSchedule} planned={plans.get(task.id)}
      order={order} drag={drag} move={(target, pos) => commit((current) =>
        movePlannedTask(current, today, order, task.id, target, pos, { projectId, query }))} />);
  }
  return <div className="day-column">
    <div className="day-kicker">{isInbox ? "未设置截止日，也未加入计划" : <time dateTime={today}>{todayHeading(date)}</time>}</div>
    <h1>{isInbox ? "收集箱" : "今天先做"}<span>{primary.length}</span></h1>
    {primary.length > 0 ? rows(primary, isInbox ? "inbox" : "focus") :
      <div className="day-empty">
        {filtered ? (noResults ? "没有匹配的任务" : "当前筛选下没有安排") :
          !workspace.projects.length ? <><span>创建项目，开始记录第一件事。</span><button onClick={onCreateProject}>新建项目</button></> :
          isInbox ? <><span>收集箱已清空</span><button onClick={onCapture}>随手记</button></> :
          <><span>今天还没有安排</span>
            {inbox.length ? <button onClick={onInbox}><Tray />从收集箱挑选</button> : <button onClick={onCapture}>随手记</button>}</>}
      </div>}
    {!isInbox && <>
      {previous.length > 0 && <section><h2>{onlyYesterday ? "昨日未完成" : "往日未完成"}</h2>{rows(previous, "previous")}</section>}
      {due.length > 0 && <section><h2>今天到期与逾期</h2>{rows(due, "due")}</section>}
      {waiting.length > 0 && <section><h2>等待处理</h2>{rows(waiting, "waiting")}</section>}
      {done.length > 0 && <section className="day-completed">
        <button type="button" className="day-fold" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
          {showDone ? <CaretDown /> : <CaretRight />}已完成 <span>{done.length}</span>
        </button>
        {showDone && rows(done, "done")}
      </section>}
    </>}
    <TaskDragPreview preview={drag.dragPreview} />
  </div>;
}

function UpdateFeed({ updates, workspace, query, projectId, selectedId, onSelect, commit, onIntegration }: Pick<Props,
  "updates" | "workspace" | "query" | "projectId" | "selectedId" | "onSelect" | "commit" | "onIntegration">) {
  const [unreadOnly, setUnreadOnly] = useState(false);
  const projects = new Map(workspace.projects.map((project) => [project.id, project.name]));
  const needle = query.trim().toLocaleLowerCase();
  const rows = updates.filter(({ activity, task, actor, changes, unread }) =>
    (!projectId || task.projectId === projectId) && (!unreadOnly || unread) &&
    (!needle || [actor, task.title, projects.get(task.projectId), activity.action, ...changes.flatMap((c) => [c.field, c.before, c.after])]
      .join(" ").toLocaleLowerCase().includes(needle)));
  const unread = rows.filter((item) => item.unread);
  const read = (items: UpdateRow[]) => commit((current) => markUpdatesRead(current, items));
  return <div className="day-column feed">
    <div className="day-kicker">{projectId ? projects.get(projectId) : "全部项目"}</div>
    <h1>AI 更新<span>{unread.length} 条未读</span></h1>
    <div className="feed-tools">
      <button type="button" aria-pressed={!unreadOnly} onClick={() => setUnreadOnly(false)}>全部</button>
      <button type="button" aria-pressed={unreadOnly} onClick={() => setUnreadOnly(true)}>未读</button>
      {unread.length > 0 && <button type="button" onClick={() => read(unread)}><Check />{needle || projectId ? "当前结果标为已读" : "全部标为已读"}</button>}
    </div>
    {!rows.length && <div className="day-empty">
      {!updates.length ? <><span>还没有 AI 更新。AI 记录或修改任务后，变动会显示在这里。</span>
        <button onClick={onIntegration}>连接与权限</button></> : unreadOnly ? "没有未读更新" : "没有匹配的更新"}
    </div>}
    {rows.map(({ key, task, actor, activity, changes, unread }, index) => {
      const action = activity.action.startsWith(actor + " ") ? activity.action.slice(actor.length + 1) : activity.action;
      return <article key={key} className={"feed-row" + (unread ? " unread" : "") + (selectedId === task.id ? " is-selected" : "")}>
        <button type="button" className="feed-open" onClick={(event) => {
          if (unread) read([rows[index]]);
          onSelect(task.id, event.currentTarget);
        }}>
          <span className="feed-byline">
            {unread && <Circle weight="fill" aria-label="未读" />}
            <b>{actor}</b><span>{action}</span><time>{formatActivityTime(activity.at)}</time>
          </span>
          <strong>{task.title}</strong>
          {changes.length > 0 && <span className="feed-changes">
            {changes.map((change, i) => <span key={i}>{change.field}
              {change.before !== undefined && change.after !== undefined
                ? <><span>{change.before}</span><ArrowRight aria-label="变更为" /><b>{change.after}</b></>
                : "已更新"}</span>)}
          </span>}
          <span className="feed-context"><Folder />{projects.get(task.projectId)}
            {task.archived ? " · 已归档" : task.status === "blocked" ? " · " + (task.dependencies[0] ?? "等待处理") :
              task.status !== "done" && task.acceptanceCriteria.some((item) => !item.completed) ? " · 待确认验收" : ""}
          </span>
        </button>
        {unread && <button type="button" className="feed-read" title="标为已读" aria-label={"标为已读 " + task.title}
          onClick={() => read([rows[index]])}><Check /></button>}
      </article>;
    })}
  </div>;
}
