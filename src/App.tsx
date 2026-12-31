import {
  Archive, ArrowCounterClockwise, ArrowUp, CaretDown, CheckCircle, Circle, Columns, CornersIn, CornersOut, DotsThree, Flag, Folder, Gear, LinkSimple,
  List, LockKey, MagnifyingGlass, Minus, Note, Sidebar, PencilSimple, Plus, PushPin, PushPinSlash, SlidersHorizontal, Trash, X,
} from "@phosphor-icons/react";
import { isTauri, invoke } from "@tauri-apps/api/core";
import { FormEvent, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Project, Task, TaskStatus, Workspace } from "./types";
import { AIIntegrationCard, readAIIntegrationStatuses } from "./AIIntegrationCard";
import { hasAIIntegrationUpdate, sidebarAIIntegrationPresentation, type AIIntegrationStatus } from "./ai-integration-presentation";
import { DataBackupCard } from "./DataBackupCard";
import { TaskFileSections } from "./TaskFiles";
import { SoftwareUpdateCard, SoftwareUpdateProvider, useSoftwareUpdate } from "./SoftwareUpdateCard";
import { isOverdue, localIsoDate, UNSCHEDULED_DUE_DATE } from "./date-utils";
import { activityItemsForDetail, completionDateTime, completionTime, taskAuditTimes, formatActivityTime, taskDateLabel, taskWithUserActivity } from "./task-activity";
import { resolveDefaultProjectId } from "./task-creation";
import { calendarDateLabel, visibleTasksForList, sortTasks, taskListDate, taskScopeLabels, taskSortLabels, parseTaskSort, type TaskScope, type TaskSort, type TaskSortKey } from "./task-filtering";
import { ConfirmDialog, ModalFrame, NoticeDialog, ProjectDeletionDialog, ProjectEditorDialog, TaskEditorDialog } from "./dialogs";
import { closeCurrentWindow, openMainWindow, openStickyWindow, registerPreviewNote } from "./window-actions";
import { TaskDragPreview, TaskReorderHandle, usePointerTaskReorder } from "./task-reorder";
import { TaskColorMarkControl } from "./TaskColorMarkControl";
import type { TaskColorMark } from "./task-color-marks";
import { useWorkspace, type WorkspaceReadTrace } from "./workspace-store";
import { importedWorkspaceForSave, remapManagedFileStorageKeys, type WorkspaceBackup } from "./workspace-backup";
import { useAutoHideScrollbar } from "./use-auto-hide-scrollbar";
import { aiUpdates, captureIdea, dayOffset, inboxTasks, scheduleTask } from "./daily-planning";
import { DailyPanel } from "./DailyPanel";
import { DailySidebar, isDailyView, type View } from "./DailySidebar";
import { QuickCapture, type CaptureHandle } from "./QuickCapture";
import { WorkbenchPopover } from "./WorkbenchPopover";
import { validateTaskCompletion } from "./task-validation";
import { checklistEditsOnLatest, type TaskEditorPatch } from "./task-checklists";
import {
  addManagedFile, applyTaskBatch, deleteArchivedTasksById, deleteProjectWithTasks, editTask, moveProjectTasks,
  getStickyTaskOrder, moveProjectTasksToNewProject, moveStickyTask, moveTaskRelative, reconcileSelectedTaskIds, removeManagedFile, reorderTaskSubset, setTaskColorMark, setTaskPinned,
} from "./workspace-actions";

type PendingDeletion =
  | { kind: "task"; taskId: string }
  | { kind: "project"; projectId: string }
  | { kind: "batch"; taskIds: string[] }
  | null;

const statusLabel: Record<TaskStatus, string> = {
  todo: "待开始",
  in_progress: "进行中",
  blocked: "已阻塞",
  done: "已完成",
};
const statusOrder: TaskStatus[] = ["todo", "in_progress", "blocked", "done"];
const priorityLabel: Record<Task["priority"], string> = { high: "高优先级", medium: "中优先级", low: "低优先级" };
const BOARD_DRAG_THRESHOLD = 6;
const DETAIL_CLICK_THRESHOLD = 5;

function isOutsideDetail(shell: HTMLElement, target: EventTarget) {
  // Portalled viewers and date pickers still bubble through the React tree.
  return target instanceof Element && shell.contains(target) && !target.closest(".detail-panel, .modal-backdrop");
}

function nextWorkspace(workspace: Workspace, tasks: Task[]): Workspace {
  return { ...workspace, version: workspace.version + 1, tasks };
}

function useCurrentDate() {
  const [current, setCurrent] = useState(() => new Date());
  useEffect(() => {
    const refreshDate = () => {
      const next = new Date();
      setCurrent((previous) => localIsoDate(previous) === localIsoDate(next)
        && previous.getTimezoneOffset() === next.getTimezoneOffset() ? previous : next);
    };
    const timer = window.setInterval(refreshDate, 60_000);
    window.addEventListener("focus", refreshDate);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refreshDate); };
  }, []);
  return current;
}

function StatusMark({ task }: { task: Task }) {
  if (task.status === "done") return <CheckCircle className="status-done" weight="fill" aria-hidden="true" />;
  const total = task.subtasks.length;
  const complete = task.subtasks.filter((item) => item.completed).length;
  return <span
    className="task-progress"
    aria-hidden="true"
    style={{ "--task-progress": total ? (100 * complete / total) + "%" : "0%" } as CSSProperties}
  >{task.status === "blocked" && <Minus weight="bold" />}</span>;
}

function StatusButton({ task, onToggle }: { task: Task; onToggle: () => void }) {
  const completed = task.status === "done";
  const progress = task.subtasks.length ? " · 子任务 " + task.subtasks.filter((item) => item.completed).length + "/" + task.subtasks.length : "";
  const action = completed ? "重新打开任务" : "标记完成";
  return (
    <button
      className="status-button"
      onClick={(event) => { event.stopPropagation(); onToggle(); }}
      aria-label={statusLabel[task.status] + progress + " · " + action}
      title={statusLabel[task.status] + progress + " · " + action}
    >
      <StatusMark task={task} />
    </button>
  );
}

function plannedDate(task: Task, label: string | undefined) {
  if (!label || task.status === "done") return taskDateLabel(task);
  return task.dueDate === UNSCHEDULED_DUE_DATE ? label : label + " · 截止 " + taskDateLabel(task);
}

function TaskRow({ task, project, planLabel, showProject, selected, multiSelected, dragging, dropPosition, onSelect, onToggle, onTogglePin, onMultiSelect, onColorMark, reorderHandle, sort }: {
  sort: TaskSort; task: Task; project: Project; planLabel?: string; showProject: boolean; selected: boolean; multiSelected: boolean; dragging: boolean; dropPosition: "before" | "after" | null; onSelect: (opener: HTMLElement) => void; onToggle: () => void; onTogglePin: () => void; onMultiSelect: () => void;
  onColorMark: (color: TaskColorMark | null) => void; reorderHandle: ReactNode;
}) {
  const date = taskListDate(task, sort.key);
  const planned = task.status !== "done" ? planLabel : undefined;
  const showJustPlan = planned && task.dueDate === UNSCHEDULED_DUE_DATE && (sort.key === "manual" || sort.key === "project");
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <div className={`task-row task-grid ${selected ? "selected" : ""} ${multiSelected ? "multi-selected" : ""} ${task.status === "done" ? "completed" : ""} ${dragging ? "is-reordering" : ""} ${dropPosition ? `drop-${dropPosition}` : ""}`} data-task-id={task.id} data-project-id={task.projectId} data-archived={String(task.archived)}
      onClick={() => { if (opener.current) onSelect(opener.current); }}>
      {reorderHandle}
      <input className="task-multi-checkbox" type="checkbox" checked={multiSelected} onClick={(event) => event.stopPropagation()} onChange={onMultiSelect} aria-label={`选择任务 ${task.title}`} />
      <StatusButton task={task} onToggle={onToggle} />
      <div className="task-title-cell">
        <TaskColorMarkControl title={task.title} value={task.colorMark} onChange={onColorMark} />
        <button type="button" className="task-title" ref={opener} aria-expanded={selected} title={task.title}>{task.title}</button>
      </div>
      {showProject && <span className="project-chip" title={project.name}><i className="project-color-dot" style={{ backgroundColor: project.color }} />{project.name}</span>}
      {!task.archived && <button
        className={`row-pin-button ${task.pinned ? "is-pinned" : ""}`}
        onClick={(event) => { event.stopPropagation(); onTogglePin(); }}
        aria-label={task.pinned ? "取消桌面置顶" : "置顶到桌面"}
        aria-pressed={task.pinned}
        title={task.pinned ? "取消桌面置顶" : "置顶到桌面"}
      >
        <PushPin weight={task.pinned ? "fill" : "regular"} />
      </button>}
      <span className={`due-label ${(sort.key === "dueDate" || sort.key === "manual" || sort.key === "project") && isOverdue(task.dueDate) && task.status !== "done" ? "overdue" : ""}`}><span>{showJustPlan ? planned : date.primary}</span>
        {planned && !showJustPlan && <small>{planned}</small>}
        {date.completed && <small>{date.completed}</small>}</span>
    </div>
  );
}

function ListView({ projects, tasks, planLabels, projectView, selectedTaskId, selectedTaskIds, onSelect, onToggle, onTogglePin, onMultiSelect, onSelectAll, onReorder, onColorMark, sort }: {
  sort: TaskSort; projects: Project[]; tasks: Task[]; planLabels: Map<string, string>; projectView: boolean; selectedTaskId: string | null; selectedTaskIds: Set<string>; onSelect: (id: string, opener: HTMLElement) => void; onToggle: (id: string) => void; onTogglePin: (id: string) => void; onMultiSelect: (id: string) => void; onSelectAll: (selected: boolean) => void;
  onReorder: (projectId: string, archived: boolean, visibleTaskIds: string[], orderedTaskIds: string[]) => void;
  onColorMark: (taskId: string, color: TaskColorMark | null) => void;
}) {
  const selectAll = useRef<HTMLInputElement>(null);
  const drag = usePointerTaskReorder(".task-row", ".workspace-content");
  const { dragPreview, dropIndicator } = drag;
  const selectedVisible = tasks.filter((task) => selectedTaskIds.has(task.id)).length;
  const allSelected = tasks.length > 0 && selectedVisible === tasks.length;
  const showProject = !projectView && sort.key !== "project";
  useEffect(() => { if (selectAll.current) selectAll.current.indeterminate = selectedVisible > 0 && !allSelected; }, [allSelected, selectedVisible]);

  const projectById = useMemo(() => new Map(projects.map((item) => [item.id, item])), [projects]);
  const groupedTasks = useMemo(() => {
    const groups = new Map<string, Task[]>();
    if (sort.key === "project") for (const task of tasks) {
      const group = groups.get(task.projectId);
      if (group) group.push(task);
      else groups.set(task.projectId, [task]);
    }
    return groups;
  }, [sort.key, tasks]);
  const projectOrder = useMemo(() => {
    const order = new Map<string, string[]>();
    if (sort.key === "manual") {
      for (const task of tasks) {
        const projectTasks = order.get(task.projectId);
        if (projectTasks) projectTasks.push(task.id);
        else order.set(task.projectId, [task.id]);
      }
    }
    return order;
  }, [sort.key, tasks]);
  const reorderHandle = (task: Task) => {
    const order = projectOrder.get(task.projectId)!;
    return <TaskReorderHandle task={task} order={order} drag={drag} moveTask={(targetId, position) => {
      const next = moveTaskRelative(order, task.id, targetId, position);
      if (next !== order) onReorder(task.projectId, task.archived, order, next);
    }} />;
  };

  return (
    <div className={`task-groups ${sort.key !== "manual" ? "no-reorder" : ""} ${showProject ? "with-project" : ""} ${dragPreview ? "is-reordering" : ""}`}>
      <div className="task-table-heading task-grid">
        <input className="list-select-all" ref={selectAll} aria-label="选择当前视图" title="选择当前视图" type="checkbox" checked={allSelected} onChange={(event) => onSelectAll(event.target.checked)} />
        <span className="task-column-label">任务</span>
        {showProject && <span className="project-column-label">项目</span>}
        <span className="date-column-label">{sort.key === "manual" || sort.key === "project" ? "日期" : taskSortLabels[sort.key]}</span>
      </div>
      {(sort.key === "project" ? projects : [null]).map((project) => {
        const projectTasks = project ? groupedTasks.get(project.id) ?? [] : tasks;
        if (!projectTasks.length) return null;
        return (
          <section className="task-group" key={project?.id ?? "all"}>
            {project && <h2><i className="project-color-dot" style={{ backgroundColor: project.color }} />{project.name}<span>{projectTasks.length}</span></h2>}
            <div className="task-table">
              {projectTasks.map((task) => (
                <TaskRow key={task.id} planLabel={planLabels.get(task.id)} sort={sort} task={task} project={project ?? projectById.get(task.projectId)!} showProject={showProject} selected={selectedTaskId === task.id} multiSelected={selectedTaskIds.has(task.id)} dragging={dragPreview?.taskId === task.id} dropPosition={dropIndicator?.taskId === task.id ? dropIndicator.position : null} onSelect={(opener) => onSelect(task.id, opener)} onToggle={() => onToggle(task.id)} onTogglePin={() => onTogglePin(task.id)} onMultiSelect={() => onMultiSelect(task.id)} onColorMark={(color) => onColorMark(task.id, color)} reorderHandle={sort.key === "manual" ? reorderHandle(task) : null} />
              ))}
            </div>
          </section>
        );
      })}
      <TaskDragPreview preview={dragPreview} />
    </div>
  );
}

function BoardColumn({ status, projects, planLabels, tasks, selectedTaskId, isDropTarget, draggingTaskId, onSelect, onToggle, onStatusChange, onPointerDown, onPointerMove, onPointerEnd }: {
  status: TaskStatus;
  planLabels: Map<string, string>;
  projects: Project[];
  tasks: Task[];
  selectedTaskId: string | null;
  isDropTarget: boolean;
  draggingTaskId: string | null;
  onSelect: (id: string, opener: HTMLElement) => void;
  onToggle: (id: string) => void;
  onStatusChange: (id: string, status: TaskStatus) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, task: Task, project: Project) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerEnd: (event: ReactPointerEvent<HTMLDivElement>, cancelled?: boolean) => void;
}) {
  const scrollbar = useAutoHideScrollbar<HTMLDivElement>();
  const projectById = useMemo(() => new Map(projects.map((item) => [item.id, item])), [projects]);
  const statusTasks = tasks.filter((task) => task.status === status);

  return (
    <section className={`board-column ${isDropTarget ? "drop-target" : ""}`} data-board-status={status}>
      <h3><i className="board-status-dot" aria-hidden="true" />{statusLabel[status]}<span>{statusTasks.length}</span></h3>
      <div className="board-column-scroll auto-hide-scrollbar" role="region" aria-label={`${statusLabel[status]}任务`} tabIndex={0} {...scrollbar}>
        {!statusTasks.length && <p className="board-empty">暂无任务</p>}
        {statusTasks.map((task) => {
          const project = projectById.get(task.projectId)!;
          return (
            <div className={`board-card ${selectedTaskId === task.id ? "selected" : ""} ${draggingTaskId === task.id ? "is-dragging" : ""}`} role="button" aria-expanded={selectedTaskId === task.id} tabIndex={0} key={task.id} onPointerDown={(event) => onPointerDown(event, task, project)} onPointerMove={onPointerMove} onPointerUp={(event) => onPointerEnd(event)} onPointerCancel={(event) => onPointerEnd(event, true)} onClick={(event) => onSelect(task.id, event.currentTarget)} onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onSelect(task.id, event.currentTarget); } }}>
              <span className="board-card-title"><StatusButton task={task} onToggle={() => onToggle(task.id)} /><span className="board-card-text" title={task.title}>{task.title}</span></span>
              <span className="board-card-meta"><i className="project-color-dot" style={{ backgroundColor: project.color }} />{project.name} · {plannedDate(task, planLabels.get(task.id))}</span>
              <select className="board-status-select" value={task.status} onClick={(event) => event.stopPropagation()} onChange={(event) => onStatusChange(task.id, event.target.value as TaskStatus)} aria-label={`修改 ${task.title} 的状态`}><option value="todo">待开始</option><option value="in_progress">进行中</option><option value="blocked">已阻塞</option><option value="done">已完成</option></select>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function BoardView({ projects, planLabels, tasks, selectedTaskId, onSelect, onToggle, onStatusChange }: {
  projects: Project[]; planLabels: Map<string, string>; tasks: Task[]; selectedTaskId: string | null; onSelect: (id: string, opener: HTMLElement) => void; onToggle: (id: string) => void; onStatusChange: (id: string, status: TaskStatus) => void;
}) {
  const [dropTarget, setDropTarget] = useState<TaskStatus | null>(null);
  const [dragPreview, setDragPreview] = useState<{ taskId: string; title: string; meta: string; x: number; y: number; width: number } | null>(null);
  const dragSession = useRef<{ taskId: string; pointerId: number; startX: number; startY: number; width: number; title: string; meta: string; active: boolean } | null>(null);
  const suppressClickTaskId = useRef<string | null>(null);

  const statusAtPoint = (x: number, y: number) => {
    const value = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-board-status]")?.dataset.boardStatus;
    return statusOrder.includes(value as TaskStatus) ? value as TaskStatus : null;
  };
  const startDrag = (event: ReactPointerEvent<HTMLDivElement>, task: Task, project: Project) => {
    if (event.button !== 0 || (event.target as Element).closest("button, select")) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragSession.current = { taskId: task.id, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, width: bounds.width, title: task.title, meta: `${project.name} · ${plannedDate(task, planLabels.get(task.id))}`, active: false };
  };
  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragSession.current;
    if (!session || session.pointerId !== event.pointerId) return;
    if (!session.active && Math.hypot(event.clientX - session.startX, event.clientY - session.startY) < BOARD_DRAG_THRESHOLD) return;
    session.active = true;
    event.preventDefault();
    setDropTarget(statusAtPoint(event.clientX, event.clientY));
    setDragPreview({ taskId: session.taskId, title: session.title, meta: session.meta, x: event.clientX, y: event.clientY, width: session.width });
  };
  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const session = dragSession.current;
    if (!session || session.pointerId !== event.pointerId) return;
    if (session.active) {
      event.preventDefault();
      const taskId = session.taskId;
      suppressClickTaskId.current = taskId;
      window.setTimeout(() => { if (suppressClickTaskId.current === taskId) suppressClickTaskId.current = null; }, 0);
      const status = cancelled ? null : statusAtPoint(event.clientX, event.clientY);
      if (status) onStatusChange(taskId, status);
    }
    dragSession.current = null;
    setDropTarget(null);
    setDragPreview(null);
  };
  return (
    <div className={`board ${dragPreview ? "is-dragging" : ""}`}>
      {statusOrder.map((status) => (
        <BoardColumn
          key={status}
          status={status}
          planLabels={planLabels}
          projects={projects}
          tasks={tasks}
          selectedTaskId={selectedTaskId}
          isDropTarget={dropTarget === status}
          draggingTaskId={dragPreview?.taskId ?? null}
          onSelect={(taskId, opener) => {
            if (suppressClickTaskId.current === taskId) {
              suppressClickTaskId.current = null;
              return;
            }
            onSelect(taskId, opener);
          }}
          onToggle={onToggle}
          onStatusChange={onStatusChange}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerEnd={finishDrag}
        />
      ))}
      {dragPreview && <div className="board-drag-preview" style={{ left: dragPreview.x + 14, top: dragPreview.y + 14, width: dragPreview.width }}><strong>{dragPreview.title}</strong><span>{dragPreview.meta}</span></div>}
    </div>
  );
}

function TaskDescription({ text }: { text: string }) {
  const content = useRef<HTMLParagraphElement>(null);
  const descriptionId = useId();
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const paragraph = content.current;
    if (!paragraph) return;
    const measure = () => {
      const style = window.getComputedStyle(paragraph);
      // scrollHeight includes the original text below the preview clamp.
      const previewHeight = Number(style.getPropertyValue("--description-preview-lines")) * parseFloat(style.lineHeight);
      setOverflows(paragraph.scrollHeight > Math.ceil(previewHeight));
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(paragraph);
    return () => observer.disconnect();
  }, [text]);
  return <>
    <p id={descriptionId} ref={content} className={`task-description ${expanded ? "is-expanded" : ""}`}>{text}</p>
    {overflows && <button type="button" className="description-toggle" aria-controls={descriptionId} aria-expanded={expanded} onClick={() => setExpanded((current) => !current)}>{expanded ? "收起" : "展开全文"}</button>}
  </>;
}

function TaskDetail({ task, project, tasks, planned, today, onSchedule, expanded, completionNoticeTaskId, onToggleWidth, onClose, onEdit, onToggle, onTogglePin, onStatusChange, onPriorityChange, onSubtask, onAcceptanceCriterion, onArchive, onDelete, onAddFile, onRemoveFile }: {
  planned?: string; today: string; onSchedule: (date: string | null) => void;
  task: Task; project: Project; tasks: Task[]; expanded: boolean; completionNoticeTaskId: string | null; onToggleWidth: () => void; onClose: () => void; onEdit: () => void; onToggle: () => void; onTogglePin: () => void; onStatusChange: (status: TaskStatus) => void; onPriorityChange: (priority: Task["priority"]) => void; onSubtask: (id: string) => void; onAcceptanceCriterion: (id: string) => void; onArchive: () => void; onDelete: () => void; onAddFile: (kind: "attachments" | "images", file: Task["attachments"][number]) => void; onRemoveFile: (kind: "attachments" | "images", fileId: string) => void;
}) {
  const completedSubtasks = task.subtasks.filter((item) => item.completed).length;
  const [activityExpanded, setActivityExpanded] = useState(false);
  const scrollbar = useAutoHideScrollbar<HTMLDivElement>();
  const panel = useRef<HTMLElement>(null);
  const previousNotice = useRef<string | null>(null);
  const titleId = useId();
  const visibleActivity = activityItemsForDetail(task.activity, activityExpanded);
  const completedAt = completionTime(task);
  const auditTimes = taskAuditTimes(task);
  const widthLabel = expanded ? "收起全宽详情" : "展开全宽详情";
  useEffect(() => setActivityExpanded(false), [task.id]);
  useLayoutEffect(() => {
    if (scrollbar.ref.current) scrollbar.ref.current.scrollTop = 0;
    if (!document.activeElement?.closest(".modal-backdrop")) panel.current?.focus({ preventScroll: true });
  }, [task.id, scrollbar.ref]);
  useLayoutEffect(() => {
    const dismissedFor = previousNotice.current;
    previousNotice.current = completionNoticeTaskId;
    // ModalFrame restores the opener on unmount. Keep focus in any remaining editor.
    if (completionNoticeTaskId || dismissedFor !== task.id || document.querySelector(".modal-backdrop")) return;
    const firstPending = panel.current?.querySelector<HTMLInputElement>(".acceptance input:not(:checked)");
    firstPending?.scrollIntoView({ block: "center" });
    firstPending?.focus({ preventScroll: true });
  }, [completionNoticeTaskId, task.id]);
  const handlePanelKeys = (event: React.KeyboardEvent<HTMLElement>) => {
    // The detail and task queue share Tab order. Portalled viewers own Escape.
    if (event.key !== "Escape" || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    onClose();
  };
  return (
    <aside ref={panel} aria-labelledby={titleId} tabIndex={-1} onKeyDown={handlePanelKeys} className="detail-panel">
      <header className="detail-header">
        <div className="detail-title-row">
          <span className="detail-breadcrumb" title={project.name}>任务详情</span>
          <div className="detail-title-actions" role="group" aria-label="任务详情操作">
            <button type="button" className="icon-button detail-width-button" onClick={onToggleWidth} aria-label={widthLabel} aria-pressed={expanded} title={widthLabel}>{expanded ? <CornersIn /> : <CornersOut />}</button>
            {!task.archived && <button type="button" className={`icon-button detail-pin-button ${task.pinned ? "is-pinned" : ""}`} onClick={onTogglePin} aria-label={task.pinned ? "取消桌面置顶" : "置顶到桌面"} aria-pressed={task.pinned} title={task.pinned ? "取消桌面置顶" : "置顶到桌面"}><PushPin weight={task.pinned ? "fill" : "regular"} /></button>}
            <button type="button" className="icon-button" onClick={onEdit} aria-label="编辑任务" title="编辑任务"><PencilSimple /></button>
            <button type="button" className="icon-button" onClick={onClose} aria-label="关闭详情" title="关闭详情"><X /></button>
          </div>
        </div>
        <h2 id={titleId} className="detail-title" title={task.title}>{task.title}</h2>
      </header>
      <div className="detail-scroll auto-hide-scrollbar" role="region" aria-label="任务详情内容" tabIndex={0} {...scrollbar}>
      <div className="detail-summary">
        <div className="detail-fields">
          <label className="detail-field detail-select-chip">
            <StatusMark task={task} /><span aria-hidden="true">{statusLabel[task.status]}</span><CaretDown className="detail-select-caret" aria-hidden="true" />
            <select aria-label="任务状态" value={task.status} onChange={(event) => onStatusChange(event.target.value as TaskStatus)}>{statusOrder.map((status) => <option key={status} value={status}>{statusLabel[status]}</option>)}</select>
          </label>
          <label className="detail-field detail-select-chip">
            {task.priority === "high" && <Flag className="priority-flag" weight="fill" aria-hidden="true" />}<span aria-hidden="true">{priorityLabel[task.priority]}</span><CaretDown className="detail-select-caret" aria-hidden="true" />
            <select aria-label="任务优先级" value={task.priority} onChange={(event) => onPriorityChange(event.target.value as Task["priority"])}>{Object.entries(priorityLabel).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select>
          </label>
          <span className="detail-date">截止 {calendarDateLabel(task.dueDate) ?? "未安排"}</span>
          {!task.archived && task.status !== "done" && <label className="detail-plan">
            计划
            <select aria-label="计划日期" value={planned ?? ""} onChange={(event) => onSchedule(event.target.value || null)}>
              <option value="">未安排</option>
              <option value={today}>今天</option>
              <option value={dayOffset(today, 1)}>明天</option>
              {planned && planned !== today && planned !== dayOffset(today, 1) && <option value={planned}>{calendarDateLabel(planned)}</option>}
            </select>
          </label>}
          {task.status === "done" && <span className="detail-date">{completedAt ? <time dateTime={completedAt}>完成于 {completionDateTime(completedAt)}</time> : "已完成（时间未记录）"}</span>}
        </div>
        {task.tags.length > 0 && <div className="tags" aria-label="任务标签">{task.tags.map((tag) => <span key={tag}>{tag}</span>)}</div>}
      </div>
      <section className="detail-section description-section">
        <h3>描述</h3>
        {task.description ? <TaskDescription key={task.id} text={task.description} /> : <p className="empty-detail">暂无描述</p>}
      </section>
      <TaskFileSections taskId={task.id} attachments={task.attachments} images={task.images} onAdd={onAddFile} onRemove={onRemoveFile} />
      <section className="detail-section">
        <h3>子任务 <span>{completedSubtasks}/{task.subtasks.length}</span></h3>
        {task.subtasks.length ? task.subtasks.map((subtask) => (
          <label className={`check-line ${subtask.completed ? "is-completed" : ""}`} key={subtask.id}><input type="checkbox" checked={subtask.completed} onChange={() => onSubtask(subtask.id)} /><span>{subtask.title}</span></label>
        )) : <p className="empty-detail">暂无子任务</p>}
      </section>
      <section className="detail-section acceptance">
        <h3>验收标准</h3>
        {task.acceptanceCriteria.length ? task.acceptanceCriteria.map((criterion) => <label className={`check-line ${criterion.completed ? "is-completed" : ""}`} key={criterion.id}><input type="checkbox" checked={criterion.completed} onChange={() => onAcceptanceCriterion(criterion.id)} /><span>{criterion.title}</span></label>) : <p className="empty-detail">尚未设置验收标准</p>}
      </section>
      <section className="detail-section">
        <h3>依赖关系</h3>
        {task.dependencies.length ? task.dependencies.map((dependency) => {
          const dependencyTask = tasks.find((item) => item.title === dependency);
          const completed = dependencyTask?.status === "done";
          return <div className={`dependency ${completed ? "completed" : "pending"}`} key={dependency}>{completed ? <CheckCircle weight="fill" /> : <Circle />}<span>{dependency}</span><small>{dependencyTask ? (completed ? "已完成" : "未完成") : "外部依赖"}</small></div>;
        }) : <p className="empty-detail">没有阻塞依赖</p>}
      </section>
      <section className="detail-section activity">
        <header className="activity-heading">
          <h3>活动历史 <span>{task.activity.length}</span></h3>
          {task.activity.length > 4 && <button type="button" onClick={() => setActivityExpanded((current) => !current)}>{activityExpanded ? "收起" : `查看全部（${task.activity.length}）`}</button>}
        </header>
        <div className="activity-list">
          {visibleActivity.length ? visibleActivity.map((activity) => <div className="activity-item" key={activity.id}><LinkSimple /><span>{activity.action}</span><time dateTime={activity.at}>{formatActivityTime(activity.at)}</time></div>) : <p className="empty-detail">暂无活动记录</p>}
        </div>
      </section>
      <section className="detail-section detail-audit">
        <h3>任务信息</h3>
        <dl className="task-meta">
          <div><dt>项目</dt><dd><i className="project-color-dot" style={{ backgroundColor: project.color }} />{project.name}</dd></div>
          <div><dt>来源</dt><dd>{task.source}</dd></div>
          <div><dt>创建时间</dt><dd>{auditTimes.createdAt ? <time dateTime={auditTimes.createdAt}>{completionDateTime(auditTimes.createdAt)}</time> : "时间未记录"}</dd></div>
          <div><dt>更新时间</dt><dd>{auditTimes.updatedAt ? <time dateTime={auditTimes.updatedAt}>{completionDateTime(auditTimes.updatedAt)}</time> : "时间未记录"}</dd></div>
        </dl>
      </section>
      </div>
      <div className="detail-actions">
        {task.archived ? <><button className="secondary-action" onClick={onArchive}><ArrowCounterClockwise />恢复任务</button><button className="danger-action" onClick={onDelete}><Trash />永久删除</button></> : <><button className="secondary-action" onClick={onArchive}><Archive />归档</button><button className={task.status === "done" ? "secondary-action" : "primary-action"} onClick={onToggle}>{task.status === "done" ? "重新打开" : "标记完成"}</button></>}
      </div>
    </aside>
  );
}

function ScrollableSettingsPage({ label, children }: { label: string; children: ReactNode }) {
  const scrollbar = useAutoHideScrollbar<HTMLDivElement>();
  return <div className="settings-page auto-hide-scrollbar" role="region" aria-label={label} tabIndex={0} {...scrollbar}>{children}</div>;
}

function IntegrationView({ onStatusChange }: { onStatusChange: (status: AIIntegrationStatus) => void }) {
  return (
    <ScrollableSettingsPage label="连接与权限设置">
      <div className="settings-icon"><LinkSimple /></div><h1>连接与权限</h1>
      <p>选择客户端后核对 MCP 配置和 Skill 路径。</p>
      <div className="settings-card"><div><strong>本地 MCP 程序</strong><span>各客户端独立启动 MCP 进程，并共享安装版任务库。任务台关闭时连接仍可用。</span></div></div>
      <AIIntegrationCard onStatusChange={onStatusChange} />
      <div className="settings-card"><div><strong>当前数据范围</strong><span>启用后可读取、创建和更新全部本地项目</span></div></div>
      <div className="permission-note"><LockKey />写入前会检查任务版本；用户完成的任务不会被 AI 默认重新打开。客户端的工具权限仍然适用。</div>
    </ScrollableSettingsPage>
  );
}

function SettingsView({ workspace, onImport, onIntegration }: { workspace: Workspace; onIntegration: () => void; onImport: (backup: WorkspaceBackup) => Promise<void> }) {
  return <ScrollableSettingsPage label="TodoList 设置">
    <div className="settings-icon"><Gear /></div><h1>设置</h1><p>管理本地数据、桌面便签和软件更新。</p>
    <section className="settings-section" aria-label="工作环境"><h2>工作环境</h2><div className="settings-card"><div><strong>AI 客户端</strong><span>管理本机的 MCP 和 Skill 配置。</span></div><button type="button" className="secondary-action" onClick={onIntegration}>连接与权限</button></div><div className="settings-card"><div><strong>桌面便签</strong><span>在右上角的更多菜单打开桌面便签，查看手动置顶的任务。</span></div></div></section>
    <section className="settings-section" aria-label="数据与维护"><h2>数据与维护</h2><DataBackupCard workspace={workspace} onImport={onImport} /><SoftwareUpdateCard /></section>
    <section className="settings-section" aria-label="诊断"><h2>诊断</h2><LogDiagnosticsCard /></section>
  </ScrollableSettingsPage>;
}

type LogStatus = { available: boolean; directory: string | null; reason: string | null; detailedSecondsRemaining: number };
const logReason: Record<string, string> = {
  executable_unavailable: "无法确定程序位置",
  directory_unwritable: "安装目录无法创建 logs 文件夹",
  file_unwritable: "无法在 logs 文件夹写入文件",
  writer_unavailable: "日志写入线程不可用",
  rotation_failed: "日志轮转失败",
  write_failed: "日志写入失败",
};

function LogDiagnosticsCard() {
  const [status, setStatus] = useState<LogStatus | null>(null);
  const [error, setError] = useState("");
  const refresh = useCallback(async () => {
    if (!isTauri()) { setError("仅桌面程序提供本地日志"); return; }
    try {
      setStatus(await invoke<LogStatus>("logging_status"));
      setError("");
    } catch { setError("无法读取日志状态"); }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  const toggleDetail = async () => {
    try {
      setStatus(await invoke<LogStatus>("set_detailed_logging", { enabled: !status?.detailedSecondsRemaining }));
      setError("");
    } catch { setError("无法更改详细日志状态"); }
  };
  const openFolder = async () => {
    try { await invoke("open_logs_directory"); setError(""); }
    catch { setError("无法打开日志文件夹"); }
  };
  return <div className="settings-card log-diagnostics-card"><div><strong>诊断日志</strong>
    <span>{status?.available ? "GUI 日志可用" : status ? `GUI 日志不可用：${logReason[status.reason ?? ""] ?? "写入状态异常"}` : error ? "桌面日志不可用" : "正在检查日志状态"}</span>
    <span>GUI 与 MCP 各写独立文件；保存在各自程序旁的 logs 文件夹，自动限制大小并保留约 7 天。</span>
    <span>MCP 在启动时独立检查写入状态；不可用时会在其错误输出报告。</span>
    {status?.directory && <span className="log-directory">{status.directory}</span>}
    {status?.detailedSecondsRemaining ? <span>详细日志已开启，约 {Math.ceil(status.detailedSecondsRemaining / 60)} 分钟后自动关闭</span> : <span>默认记录关键事件；详细模式最长 15 分钟。</span>}
    {error && <span role="alert">{error}</span>}
    <div className="log-diagnostics-actions"><button type="button" disabled={!status?.directory} onClick={() => void openFolder()}>打开日志文件夹</button><button type="button" disabled={!status?.available} onClick={() => void toggleDetail()}>{status?.detailedSecondsRemaining ? "关闭详细日志" : "开启 15 分钟详细日志"}</button></div>
  </div><span className="quiet-badge">桌面</span></div>;
}

function CreateTaskDialog({ projects, defaultProjectId, onClose, onCreate }: {
  projects: Project[]; defaultProjectId: string; onClose: () => void; onCreate: (title: string, projectId: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState(defaultProjectId);
  const scrollbar = useAutoHideScrollbar<HTMLFormElement>();
  const submit = (event: FormEvent) => { event.preventDefault(); if (title.trim()) onCreate(title.trim(), projectId); };
  return (
    <ModalFrame label="新建任务" onClose={onClose}>
      <form className="create-dialog auto-hide-scrollbar" onSubmit={submit} {...scrollbar}>
        <div className="dialog-heading"><h2>新建任务</h2><button type="button" className="icon-button" onClick={onClose} aria-label="关闭新建任务"><X /></button></div>
        <label>任务标题<input data-dialog-initial-focus value={title} onChange={(event) => setTitle(event.target.value)} placeholder="需要完成什么？" /></label>
        <label>所属项目<select value={projectId} onChange={(event) => setProjectId(event.target.value)}>{projects.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}</select></label>
        <div className="dialog-actions"><button type="button" onClick={onClose}>取消</button><button className="dialog-primary" type="submit">创建任务</button></div>
      </form>
    </ModalFrame>
  );
}

type StorageDiagnosticsResult = { build: string; databasePath: string; readError: string | null; version: number | null; projects: number; tasks: number };

function StorageDiagnostics({ workspace, ready, storageMessage, readTrace }: { workspace: Workspace; ready: boolean; storageMessage: string; readTrace: WorkspaceReadTrace | null }) {
  const [diagnostics, setDiagnostics] = useState<StorageDiagnosticsResult | null>(null);
  const [diagnosticError, setDiagnosticError] = useState("");
  const [checking, setChecking] = useState(false);
  const inspect = async () => {
    setChecking(true);
    setDiagnosticError("");
    let timer = 0;
    try {
      if (!isTauri()) throw new Error("桌面桥接不可用");
      const result = await Promise.race([
        invoke<StorageDiagnosticsResult>("storage_diagnostics"),
        new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error("诊断读取超时")), 10000); }),
      ]);
      setDiagnostics(result);
    } catch (error) {
      setDiagnosticError(error instanceof Error ? error.message : String(error));
    } finally {
      window.clearTimeout(timer);
      setChecking(false);
    }
  };
  return <div className="storage-diagnostics"><button type="button" disabled={checking} onClick={() => void inspect()}>{checking ? "正在读取诊断…" : "查看存储诊断"}</button>
    {(diagnostics || diagnosticError) && <div className="storage-diagnostics-result" role="status">
      <div>前端 v{__APP_VERSION__}：{ready ? "读取已结束" : "读取中"}；工作区版本 {workspace.version}；{workspace.projects.length} 项目，{workspace.tasks.length} 任务；{storageMessage}</div>
      <div>桌面桥接：{isTauri() ? "可用" : "不可用"}；页面来源：{window.location.protocol}//{window.location.hostname}</div>
      {readTrace && <div>最近读取：{readTrace.command}；{readTrace.status === "ok" ? "成功" : "失败"}；{readTrace.durationMs} ms{readTrace.version !== undefined ? `；版本 ${readTrace.version}` : ""}{readTrace.projects !== undefined ? `；${readTrace.projects} 项目，${readTrace.tasks} 任务` : ""}</div>}
      {diagnostics && <><div>构建：{diagnostics.build}</div><div>数据库：{diagnostics.databasePath}</div><div>SQLite：{diagnostics.readError ? `读取失败：${diagnostics.readError}` : `版本 ${diagnostics.version ?? "无"}；${diagnostics.projects} 项目，${diagnostics.tasks} 任务`}</div></>}
      {diagnosticError && <div>诊断错误：{diagnosticError}</div>}
    </div>}
  </div>;
}

function MainApp() {
  const { workspace, ready, loaded, commit, saveCapture, refresh, storageState, storageMessage, readTrace } = useWorkspace(true);
  const softwareUpdate = useSoftwareUpdate();
  const currentDate = useCurrentDate();
  const today = localIsoDate(currentDate);
  const [navigation, setNavigation] = useState<{ items: View[]; index: number }>({ items: [{ kind: "plan" }], index: 0 });
  const view = navigation.items[navigation.index];
  const [collapsed, setCollapsed] = useState(() => window.matchMedia("(max-width: 720px)").matches);
  const [planNotice, setPlanNotice] = useState<{ taskId: string; date: string | null } | null>(null);
  useEffect(() => {
    if (!planNotice || storageState === "saving") return;
    const timer = window.setTimeout(() => setPlanNotice(null), 3400);
    return () => window.clearTimeout(timer);
  }, [planNotice, storageState]);
  const [showSearch, setShowSearch] = useState(false);
  const [filterProject, setFilterProject] = useState("");
  const quickInput = useRef<CaptureHandle>(null);
  const inbox = useMemo(() => inboxTasks(workspace), [workspace]);
  const updates = useMemo(() => view.kind === "updates" ? aiUpdates(workspace) : [], [workspace, view.kind]);
  const unread = useMemo(() => workspace.aiUpdates?.filter((row) => row.unread).length ?? 0, [workspace.aiUpdates]);
  const daily = isDailyView(view);
  const planLabels = useMemo(() => new Map(workspace.dailyPlan?.map(({ taskId, date }) => {
    const day = date === today ? "今天" : date === dayOffset(today, 1) ? "明天" : calendarDateLabel(date, currentDate);
    return [taskId, "计划 " + day];
  })), [workspace.dailyPlan, today, currentDate]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(() => new Set());
  const [detailExpanded, setDetailExpanded] = useState(false);
  const detailReturnFocus = useRef<HTMLElement | null>(null);
  const outsidePress = useRef<{ pointerId: number; x: number; y: number; moved: boolean } | null>(null);
  const outsideCloseTimer = useRef<number | null>(null);
  const [display, setDisplay] = useState<"list" | "board">("list");
  const [showCreate, setShowCreate] = useState(false);
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [createTaskAfterProject, setCreateTaskAfterProject] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [pendingDeletion, setPendingDeletion] = useState<PendingDeletion>(null);
  const [completionNoticeTaskId, setCompletionNoticeTaskId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [taskScope, setTaskScope] = useState<TaskScope>("all");
  const [taskSort, setTaskSort] = useState<TaskSort>(() => {
    try { return parseTaskSort(localStorage.getItem("todolist-list-sort")); } catch { return parseTaskSort(null); }
  });
  useEffect(() => { try { localStorage.setItem("todolist-list-sort", JSON.stringify(taskSort)); } catch { /* Sorting remains available without preference storage. */ } }, [taskSort]);
  const [openingSticky, setOpeningSticky] = useState(false);
  const [windowError, setWindowError] = useState<string | null>(null);
  const [integrationStatus, setIntegrationStatus] = useState<AIIntegrationStatus[] | null>(null);
  const [integrationError, setIntegrationError] = useState("");
  const integrationUpdate = hasAIIntegrationUpdate(integrationStatus);
  const openingStickyRef = useRef(false);
  const workspaceScrollbar = useAutoHideScrollbar<HTMLDivElement>();
  const workspaceRegion = workspaceScrollbar.ref;
  const acceptIntegrationStatus = useCallback((status: AIIntegrationStatus) => {
    setIntegrationStatus((previous) => [...(previous ?? []).filter((s) => s.client !== status.client), status]);
    setIntegrationError("");
  }, []);
  const showSticky = async (minimizeMain: boolean) => {
    if (openingStickyRef.current) return;
    openingStickyRef.current = true;
    setOpeningSticky(true);
    setWindowError(null);
    try {
      await openStickyWindow(minimizeMain);
    } catch (error) {
      setWindowError(`打开便签失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      openingStickyRef.current = false;
      setOpeningSticky(false);
    }
  };

  // The integration page performs its own refresh. A slow startup check must
  // never overwrite a newer result from that page.
  const checkIntegrations = loaded && !integrationStatus && view.kind !== "integration";
  useEffect(() => {
    if (!checkIntegrations) return;
    let active = true;
    void readAIIntegrationStatuses()
      .then((statuses) => {
        if (!active) return;
        setIntegrationStatus(statuses);
        setIntegrationError("");
      })
      .catch((error) => {
        if (active) setIntegrationError(error instanceof Error ? error.message : String(error));
      });
    return () => { active = false; };
  }, [checkIntegrations]);

  const cancelOutsideClose = useCallback(() => {
    if (outsideCloseTimer.current !== null) {
      window.clearTimeout(outsideCloseTimer.current);
      outsideCloseTimer.current = null;
    }
  }, []);
  useEffect(() => cancelOutsideClose, [cancelOutsideClose]);

  const selectTask = (taskId: string, opener?: HTMLElement) => {
    setPlanNotice(null);
    if (window.matchMedia("(max-width: 720px)").matches) setCollapsed(true);
    // Another task takes over the pane. Clicking the already selected row dismisses it.
    if (opener && taskId === selectedTaskId && outsideCloseTimer.current !== null) return;
    cancelOutsideClose();
    if (opener || !selectedTaskId) {
      const active = document.activeElement;
      detailReturnFocus.current = opener ?? (active instanceof HTMLElement && active !== document.body ? active : workspaceRegion.current);
    }
    setSelectedTaskId(taskId);
  };
  const clearSelectedTask = () => {
    cancelOutsideClose();
    setDetailExpanded(false);
    setSelectedTaskId(null);
  };

  const listFilter = useMemo(() => {
    if (isDailyView(view) || view.kind === "integration" || view.kind === "settings") return null;
    return { view, scope: taskScope, today, searchQuery };
  }, [view, taskScope, today, searchQuery]);
  const visibleTasks = useMemo(() => listFilter ? visibleTasksForList(workspace, listFilter) : [], [workspace, listFilter]);
  const sortedTasks = useMemo(() => sortTasks(visibleTasks, workspace.projects, taskSort), [visibleTasks, workspace.projects, taskSort]);
  useEffect(() => {
    const visibleIds = visibleTasks.map((task) => task.id);
    setSelectedTaskIds((current) => current.size ? reconcileSelectedTaskIds(current, visibleIds) : current);
    setPendingDeletion((pending) => {
      if (pending?.kind !== "batch") return pending;
      const taskIds = [...reconcileSelectedTaskIds(pending.taskIds, visibleIds)];
      if (taskIds.length === pending.taskIds.length) return pending;
      return taskIds.length ? { kind: "batch", taskIds } : null;
    });
  }, [visibleTasks]);

  const reorderVisibleTasks = (projectId: string, archived: boolean, visibleTaskIds: string[], orderedTaskIds: string[]) => {
    if (taskSort.key !== "manual" || !listFilter) return;
    commit((current) => {
      const currentVisibleTaskIds = visibleTasksForList(current, listFilter)
        .filter((task) => task.projectId === projectId && task.archived === archived)
        .map((task) => task.id);
      const requestedIds = new Set(visibleTaskIds);
      if (currentVisibleTaskIds.length !== requestedIds.size || currentVisibleTaskIds.some((taskId) => !requestedIds.has(taskId))) {
        throw new Error("当前任务结果已变化，未保存这次排序");
      }
      return reorderTaskSubset(current, projectId, archived, currentVisibleTaskIds, orderedTaskIds);
    });
  };

  const selectedTask = workspace.tasks.find((task) => task.id === selectedTaskId) ?? null;
  const selectedProject = selectedTask ? workspace.projects.find((project) => project.id === selectedTask.projectId) ?? null : null;
  const detailVisible = Boolean(selectedTask && selectedProject);
  useLayoutEffect(() => {
    if (detailVisible) return;
    // The selected task can also disappear on a background workspace refresh.
    if (detailExpanded) setDetailExpanded(false);
    if (!detailReturnFocus.current) return;
    const opener = detailReturnFocus.current;
    detailReturnFocus.current = null;
    if (!document.activeElement?.closest(".modal-backdrop, .image-viewer")) {
      (opener.isConnected ? opener : workspaceRegion.current)?.focus({ preventScroll: true });
    }
  }, [detailVisible, detailExpanded]);
  const editingTask = workspace.tasks.find((task) => task.id === editingTaskId) ?? null;
  const editingProject = workspace.projects.find((project) => project.id === editingProjectId) ?? null;
  const deletingProject = pendingDeletion?.kind === "project" ? workspace.projects.find((project) => project.id === pendingDeletion.projectId) ?? null : null;
  const updateTask = (taskId: string, action: string, patch: Partial<Task>) => commit((current) => nextWorkspace(current, current.tasks.map((task) => task.id === taskId ? taskWithUserActivity(task, action, patch) : task)));
  const toggleTask = (taskId: string) => {
    const task = workspace.tasks.find((item) => item.id === taskId);
    if (!task) return;
    if (task.status !== "done" && task.acceptanceCriteria.some((criterion) => !criterion.completed)) {
      selectTask(taskId);
      setCompletionNoticeTaskId(taskId);
      return;
    }
    updateTask(taskId, task.status === "done" ? "重新打开任务" : "完成任务", { status: task.status === "done" ? "todo" : "done" });
  };
  const togglePin = (taskId: string) => {
    const task = workspace.tasks.find((item) => item.id === taskId);
    if (!task || task.archived) return;
    const pinned = !task.pinned;
    const applied = commit((current) => setTaskPinned(current, taskId, pinned));
    if (applied && pinned) void showSticky(false);
  };
  const toggleSubtask = (taskId: string, subtaskId: string) => {
    const task = workspace.tasks.find((item) => item.id === taskId);
    const subtask = task?.subtasks.find((item) => item.id === subtaskId);
    if (task && subtask) {
      const completed = !subtask.completed;
      commit((current) => nextWorkspace(current, current.tasks.map((item) => item.id === taskId
        ? taskWithUserActivity(item, "更新子任务", { subtasks: item.subtasks.map((currentSubtask) => currentSubtask.id === subtaskId ? { ...currentSubtask, completed } : currentSubtask) })
        : item)));
    }
  };
  const toggleAcceptanceCriterion = (taskId: string, criterionId: string) => {
    const task = workspace.tasks.find((item) => item.id === taskId);
    const criterion = task?.acceptanceCriteria.find((item) => item.id === criterionId);
    if (task && criterion) {
      const completed = !criterion.completed;
      commit((current) => nextWorkspace(current, current.tasks.map((item) => item.id === taskId
        ? taskWithUserActivity(item, !completed && item.status === "done" ? "取消验收并重新打开任务" : "更新验收标准", {
            acceptanceCriteria: item.acceptanceCriteria.map((currentCriterion) => currentCriterion.id === criterionId ? { ...currentCriterion, completed } : currentCriterion),
            ...(!completed && item.status === "done" ? { status: "todo" as TaskStatus } : {}),
          })
        : item)));
    }
  };
  const changeTaskStatus = (taskId: string, status: TaskStatus) => {
    const task = workspace.tasks.find((item) => item.id === taskId);
    if (!task || task.status === status) return;
    if (status === "done" && task.acceptanceCriteria.some((criterion) => !criterion.completed)) {
      selectTask(taskId);
      setCompletionNoticeTaskId(taskId);
      return;
    }
    updateTask(taskId, `状态更新为${statusLabel[status]}`, { status });
  };
  const toggleArchive = (taskId: string) => {
    const task = workspace.tasks.find((item) => item.id === taskId);
    if (!task) return;
    const archived = !task.archived;
    updateTask(taskId, archived ? "归档任务" : "恢复归档任务", { archived, pinned: archived ? false : task.pinned });
    clearSelectedTask();
  };
  const deleteTask = (taskId: string) => {
    commit((current) => deleteArchivedTasksById(current, [taskId]));
    clearSelectedTask();
    setSelectedTaskIds((current) => { const next = new Set(current); next.delete(taskId); return next; });
    setPendingDeletion(null);
  };
  const createTask = (title: string, projectId: string) => {
    const input = { id: crypto.randomUUID(), projectId, title, date: view.kind === "plan" ? today : null,
      at: new Date().toISOString(), allowDuplicate: true };
    if (!commit((current) => captureIdea(current, input))) return;
    selectTask(input.id);
    setShowCreate(false);
  };
  const createProject = (name: string, color: string) => {
    const project: Project = { id: crypto.randomUUID(), name, color };
    commit((current) => ({ ...current, version: current.version + 1, projects: [...current.projects, project] }));
    selectView({ kind: "project", projectId: project.id });
    setShowCreateProject(false);
    if (createTaskAfterProject) setShowCreate(true);
    setCreateTaskAfterProject(false);
  };
  const saveProject = (projectId: string, name: string, color: string) => {
    commit((current) => ({ ...current, version: current.version + 1, projects: current.projects.map((project) => project.id === projectId ? { ...project, name, color } : project) }));
    setEditingProjectId(null);
  };
  const finishProjectDeletion = (projectId: string) => {
    if (view.kind === "project" && view.projectId === projectId) {
      selectView({ kind: "plan" });
    }
    setEditingProjectId(null);
    setPendingDeletion(null);
    setSelectedTaskIds(new Set());
    clearSelectedTask();
  };
  const moveTasksAndDeleteProject = (projectId: string, targetProjectId: string) => {
    commit((current) => moveProjectTasks(current, projectId, targetProjectId));
    finishProjectDeletion(projectId);
  };
  const moveTasksToNewProjectAndDelete = (projectId: string, name: string, color: string) => {
    const target: Project = { id: crypto.randomUUID(), name, color };
    commit((current) => moveProjectTasksToNewProject(current, projectId, target));
    finishProjectDeletion(projectId);
  };
  const deleteProject = (projectId: string) => {
    commit((current) => deleteProjectWithTasks(current, projectId));
    finishProjectDeletion(projectId);
  };
  const saveTask = (taskId: string, edits: TaskEditorPatch) => {
    const task = workspace.tasks.find((item) => item.id === taskId);
    if (!task) return;
    try {
      validateTaskCompletion(task, { ...task, ...checklistEditsOnLatest(task, edits) });
    } catch {
      selectTask(taskId);
      setCompletionNoticeTaskId(taskId);
      return;
    }
    commit((current) => editTask(current, taskId, edits));
    setEditingTaskId(null);
  };
  const importWorkspace = async (backup: WorkspaceBackup) => {
    let imported = backup.workspace;
    if (isTauri() && backup.managedFiles.length) {
      const mappings = await invoke<{ originalStorageKey: string; newStorageKey: string }[]>("restore_managed_files", { files: backup.managedFiles });
      imported = remapManagedFileStorageKeys(imported, mappings);
    }
    commit((current) => importedWorkspaceForSave(imported, current), true);
    clearSelectedTask();
    setSelectedTaskIds(new Set());
    setSearchQuery("");
    setTaskScope("all");
  };

  const toggleMultiSelection = (taskId: string) => setSelectedTaskIds((current) => {
    const next = new Set(current);
    if (next.has(taskId)) next.delete(taskId); else next.add(taskId);
    return next;
  });
  const selectAllVisible = (selected: boolean) => setSelectedTaskIds(selected ? new Set(visibleTasks.map((task) => task.id)) : new Set());
  const batchArchive = () => {
    const ids = [...selectedTaskIds];
    if (listFilter) commit((current) => applyTaskBatch(current, ids, listFilter, "archive"));
    setSelectedTaskIds(new Set());
    if (selectedTaskId && ids.includes(selectedTaskId)) clearSelectedTask();
  };
  const batchDelete = (taskIds: string[]) => {
    if (listFilter) commit((current) => applyTaskBatch(current, taskIds, listFilter, "delete"));
    setSelectedTaskIds(new Set());
    if (selectedTaskId && taskIds.includes(selectedTaskId)) clearSelectedTask();
    setPendingDeletion(null);
  };
  const addTaskFile = (taskId: string, kind: "attachments" | "images", file: Task["attachments"][number]) => {
    commit((current) => addManagedFile(current, taskId, kind, file));
  };
  const removeTaskFile = (taskId: string, kind: "attachments" | "images", fileId: string) => {
    commit((current) => removeManagedFile(current, taskId, kind, fileId));
  };

  const viewProject = view.kind === "project" ? workspace.projects.find((project) => project.id === view.projectId) : undefined;
  const currentTitle = view.kind === "project" ? viewProject?.name ?? "项目" : {
    plan: "今日计划", inbox: "收集箱", updates: "AI 更新", all: "全部任务", today: "截止今日",
    active: "进行中", archived: "已归档", integration: "连接与权限", settings: "设置",
  }[view.kind];
  const showWorkspace = view.kind !== "integration" && view.kind !== "settings";
  const defaultTaskProjectId = resolveDefaultProjectId(workspace.projects, view.kind === "project" ? view.projectId : undefined);
  const beginTaskCreation = () => {
    if (defaultTaskProjectId) {
      setShowCreate(true);
      return;
    }
    setCreateTaskAfterProject(true);
    setShowCreateProject(true);
  };
  const projectFilter = workspace.projects.some((p) => p.id === filterProject) ? filterProject : "";
  function selectView(next: View, index?: number) {
    detailReturnFocus.current = null;
    clearSelectedTask();
    if (window.matchMedia("(max-width: 720px)").matches) setCollapsed(true);
    setPlanNotice(null);
    setNavigation((previous) => {
      if (index !== undefined) return { ...previous, index };
      const current = previous.items[previous.index];
      if (current.kind === next.kind && (current.kind !== "project" || (next.kind === "project" && next.projectId === current.projectId))) return previous;
      const items = [...previous.items.slice(0, previous.index + 1), next].slice(-50);
      return { items, index: items.length - 1 };
    });
    setSearchQuery("");
    setShowSearch(false);
    setFilterProject("");
    setTaskScope("all");
    setSelectedTaskIds(new Set());
    setPendingDeletion(null);
    workspaceRegion.current?.scrollTo(0, 0);
  }

  const travel = (delta: number) => {
    for (let index = navigation.index + delta; index >= 0 && index < navigation.items.length; index += delta) {
      const next = navigation.items[index];
      if (next.kind !== "project" || workspace.projects.some((p) => p.id === next.projectId)) {
        return () => selectView(next, index);
      }
    }
  };
  const schedule = (taskId: string, date: string | null) => {
    const previous = workspace.dailyPlan?.find((item) => item.taskId === taskId)?.date ?? null;
    commit((latest) => scheduleTask(latest, taskId, date, previous));
    setPlanNotice({ taskId, date });
  };
  const beginProject = () => { setCreateTaskAfterProject(false); setShowCreateProject(true); };
  const focusCapture = (projectId?: string) => {
    if (window.matchMedia("(max-width: 720px)").matches) setCollapsed(true);
    if (!showWorkspace || view.kind === "archived" || (!daily && display === "board")) selectView({ kind: "inbox" });
    else clearSelectedTask();
    window.requestAnimationFrame(() => quickInput.current?.focus(projectId));
  };
  const focusSearch = (global: boolean) => {
    if (global || !showWorkspace) selectView({ kind: "all" });
    else clearSelectedTask();
    setShowSearch(true);
    window.requestAnimationFrame(() => searchInput.current?.focus());
  };
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.isComposing || event.repeat) return;
      if (document.querySelector(".modal-backdrop, .image-viewer")) return;
      if (event.ctrlKey || event.metaKey) {
        const key = event.key.toLowerCase();
        if (key !== "k" && key !== "f") return;
        event.preventDefault();
        if (key === "k") focusCapture();
        else focusSearch(true);
      } else if (event.key === "/" && showWorkspace && !detailExpanded) {
        if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable], .popover-panel")) return;
        event.preventDefault();
        focusSearch(false);
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });

  const recordOutsidePress = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary) return;
    outsidePress.current = detailVisible && event.button === 0 && isOutsideDetail(event.currentTarget, event.target)
      ? { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false }
      : null;
  };
  const trackOutsidePress = (event: ReactPointerEvent<HTMLDivElement>) => {
    const press = outsidePress.current;
    if (press?.pointerId !== event.pointerId || press.moved) return;
    press.moved = Math.hypot(event.clientX - press.x, event.clientY - press.y) >= DETAIL_CLICK_THRESHOLD;
  };
  const handleOutsideDetailClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const press = outsidePress.current;
    outsidePress.current = null;
    if (!detailVisible || !isOutsideDetail(event.currentTarget, event.target)) return;
    if (event.detail > 0 && (!press || press.moved)) return;
    cancelOutsideClose();
    // Wait until the clicked control and browser default action have run. This also
    // covers controls that stop propagation, such as the task-row checkbox.
    outsideCloseTimer.current = window.setTimeout(() => {
      outsideCloseTimer.current = null;
      detailReturnFocus.current = null;
      clearSelectedTask();
    }, 0);
  };

  if (!loaded) return <div className="workspace-boot" role="status">
    <h1>{ready ? "无法读取本地任务" : "正在读取本地任务"}</h1>
    <p>{ready ? storageMessage : "正在连接本机任务库，请稍候。"}</p>
    {ready && <button type="button" onClick={() => void refresh()}>重试读取</button>}
    {ready && <StorageDiagnostics workspace={workspace} ready={ready} storageMessage={storageMessage} readTrace={readTrace} />}
    {ready && <LogDiagnosticsCard />}
  </div>;

  const noticeTask = planNotice && workspace.tasks.find((task) => task.id === planNotice.taskId);
  const appliedPlan = planNotice && noticeTask && !noticeTask.archived && noticeTask.status !== "done"
    && (workspace.dailyPlan?.find((entry) => entry.taskId === noticeTask.id)?.date ?? null) === planNotice.date;
  const listHidden = detailVisible && detailExpanded;
  const sortByTime = taskSort.key !== "manual" && taskSort.key !== "project";
  return (
    <div className={"app-shell daily-shell" + (collapsed ? " rail-closed" : "") + (detailVisible ? " detail-open" : "")} onClickCapture={handleOutsideDetailClick}
      onPointerDownCapture={recordOutsidePress} onPointerMoveCapture={trackOutsidePress} onPointerUpCapture={trackOutsidePress}
      onPointerCancelCapture={(event) => { if (outsidePress.current?.pointerId === event.pointerId) outsidePress.current = null; }}>
      <DailySidebar workspace={workspace} view={view} today={today} selectedId={selectedTaskId}
        inboxCount={inbox.length} unread={unread} softwareUpdate={softwareUpdate}
        onView={selectView} onSelect={selectTask} onCreateProject={beginProject} onEditProject={setEditingProjectId}
        onDeleteProject={(projectId) => setPendingDeletion({ kind: "project", projectId })} onProjectCapture={focusCapture}
        onCollapse={() => setCollapsed(true)} onBack={travel(-1)} onForward={travel(1)} onSearch={() => focusSearch(true)} onCapture={() => focusCapture()} />
      <div className={`workbench-layout ${detailVisible ? "has-detail" : ""} ${listHidden ? "detail-expanded" : ""}`}>
        <main className="workspace-panel" inert={listHidden}>
          {!ready && <div className="loading-bar" />}
          <header className="day-bar">
            <button type="button" className="rail-reveal" aria-label="展开侧栏" title="展开侧栏" onClick={() => { clearSelectedTask(); setCollapsed(false); }}><Sidebar /></button>
            <WorkbenchPopover label="切换视图" trigger={<><span>{currentTitle}</span><CaretDown /></>}>
              {(close) => ([
                ["plan", "今日计划"], ["inbox", "收集箱"], ["updates", "AI 更新"], ["all", "全部任务"],
                ["today", "截止今日"], ["active", "进行中"], ["archived", "已归档"],
              ] as const).map(([kind, label]) => <button type="button" className="popover-action" key={kind}
                aria-current={view.kind === kind ? "page" : undefined} onClick={() => { close(); selectView({ kind }); }}>{label}</button>)}
            </WorkbenchPopover>
            <div className="day-bar-actions">
              {daily && projectFilter && <button type="button" className="active-project" onClick={() => setFilterProject("")}
                aria-label="清除项目筛选"><span>{workspace.projects.find((p) => p.id === projectFilter)?.name}</span><X /></button>}
              {daily && <WorkbenchPopover label="筛选与搜索" alignEnd active={Boolean(projectFilter || showSearch)} trigger={<SlidersHorizontal />}>
                {(close) => <>
                  <button className="popover-action" onClick={() => { close(); focusSearch(false); }}><MagnifyingGlass />搜索当前视图<small>/</small></button>
                  <div className="project-filter-list">
                    <button className="popover-action" aria-pressed={!projectFilter} onClick={() => { close(); setFilterProject(""); }}>全部项目</button>
                    {workspace.projects.map((project) => <button key={project.id} className="popover-action" title={project.name}
                      aria-pressed={project.id === projectFilter} onClick={() => { close(); setFilterProject(project.id); }}>
                      <Folder style={{ color: project.color }} /><span>{project.name}</span>
                    </button>)}
                  </div>
                </>}
              </WorkbenchPopover>}
              {showWorkspace && !daily && view.kind !== "archived" && <button className="bar-new" onClick={beginTaskCreation}><Plus />新建任务</button>}
              <WorkbenchPopover label="工作区选项" alignEnd trigger={<DotsThree weight="bold" />}>
                {(close) => <>
                  {daily && <button className="popover-action" onClick={() => { close(); beginTaskCreation(); }}><Plus />新建任务</button>}
                  {viewProject && <button className="popover-action" onClick={() => { close(); setEditingProjectId(viewProject.id); }}><PencilSimple />编辑项目</button>}
                  <button className="popover-action" onClick={() => { close(); selectView({ kind: "archived" }); }}><Archive />已归档</button>
                  <button className="popover-action" disabled={openingSticky} onClick={() => { close(); void showSticky(true); }}><Note />{openingSticky ? "正在打开便签…" : "桌面便签"}</button>
                  <button className="popover-action" onClick={() => { close(); selectView({ kind: "integration" }); }}><LinkSimple />连接与权限{integrationUpdate && <small>可更新</small>}</button>
                  <button className="popover-action" onClick={() => { close(); selectView({ kind: "settings" }); }}><Gear />设置<small>v{softwareUpdate.currentVersion}</small></button>
                  <p className="menu-note" title={integrationError}>{sidebarAIIntegrationPresentation(integrationStatus, integrationError).label}</p>
                </>}
              </WorkbenchPopover>
            </div>
          </header>
          {daily ? <>
            {showSearch && <div className="day-search">
              <MagnifyingGlass />
              <input ref={searchInput} type="search" value={searchQuery} placeholder={"搜索" + currentTitle} aria-label="搜索当前视图"
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setShowSearch(false); setSearchQuery(""); } }} />
              <button type="button" aria-label="关闭搜索" onClick={() => { setShowSearch(false); setSearchQuery(""); }}><X /></button>
            </div>}
            <div className="day-scroll auto-hide-scrollbar" role="region" aria-label={currentTitle} tabIndex={0} {...workspaceScrollbar}>
              <DailyPanel key={view.kind} view={view} date={currentDate} workspace={workspace} inbox={inbox} updates={updates}
                projectId={projectFilter} query={searchQuery} selectedId={selectedTaskId} commit={commit} onSelect={selectTask}
                onToggle={toggleTask} onSchedule={schedule} onCapture={() => focusCapture()} onCreateProject={beginProject}
                onInbox={() => selectView({ kind: "inbox" })} onIntegration={() => selectView({ kind: "integration" })} />
            </div>
          </> : showWorkspace ? <>
            <div className="workspace-tools">
              <div className="search-box">
                <MagnifyingGlass aria-hidden="true" />
                <input ref={searchInput} type="search" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Escape" && searchQuery) { event.preventDefault(); setSearchQuery(""); } }}
                  placeholder="搜索任务" aria-label="搜索当前视图" />
                {searchQuery ? <button type="button" aria-label="清除搜索" onClick={() => { setSearchQuery(""); searchInput.current?.focus(); }}><X /></button> : <kbd aria-hidden="true">/</kbd>}
              </div>
              <div className="scope-control">
                <WorkbenchPopover label="筛选任务" alignEnd active={taskScope !== "all"} trigger={<>{taskScopeLabels[taskScope]}<CaretDown aria-hidden="true" /></>}>
                  {(close) => (Object.entries(taskScopeLabels) as [TaskScope, string][]).map(([value, label]) =>
                    <button key={value} className="popover-action" aria-pressed={taskScope === value} onClick={() => { setTaskScope(value); close(); }}>{label}</button>)}
                </WorkbenchPopover>
              </div>
              <div className="view-control">
                <WorkbenchPopover label="视图" alignEnd trigger={<><SlidersHorizontal aria-hidden="true" />视图</>}>
                  {(close) => <>
                    <div className="view-options" aria-label="任务布局" role="group">
                      <button type="button" className="popover-action" aria-pressed={display === "list"} onClick={() => { setDisplay("list"); close(); }}><List />列表</button>
                      <button type="button" className="popover-action" aria-pressed={display === "board"} onClick={() => { setDisplay("board"); setSelectedTaskIds(new Set()); close(); }}><Columns />看板</button>
                    </div>
                    {display === "list" && <div className="sort-control">
                      <label htmlFor="task-sort">排序</label>
                      <select id="task-sort" value={taskSort.key} onChange={(event) => {
                        const key = event.target.value as TaskSortKey;
                        setTaskSort({ key, direction: key === "dueDate" || key === "manual" || key === "project" ? "asc" : "desc" });
                      }}>{Object.entries(taskSortLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
                      {sortByTime && <button type="button" className="sort-direction" onClick={() => setTaskSort((current) => ({ ...current, direction: current.direction === "asc" ? "desc" : "asc" }))}
                        aria-label={taskSort.direction === "asc" ? "切换为从晚到早" : "切换为从早到晚"}>
                        <ArrowUp style={{ rotate: taskSort.direction === "desc" ? "180deg" : undefined }} />{taskSort.direction === "asc" ? "从早到晚" : "从晚到早"}
                      </button>}
                    </div>}
                  </>}
                </WorkbenchPopover>
              </div>
            </div>
            {display === "list" && selectedTaskIds.size > 0 && <div className="batch-action-bar"><strong>已选 {selectedTaskIds.size} 项</strong><button type="button" onClick={() => setSelectedTaskIds(new Set())}>取消选择</button>{view.kind === "archived" ? <button type="button" className="danger-action" onClick={() => setPendingDeletion({ kind: "batch", taskIds: [...selectedTaskIds] })}><Trash />永久删除</button> : <button type="button" className="secondary-action" onClick={batchArchive}><Archive />批量归档</button>}</div>}
            <div className={`workspace-content auto-hide-scrollbar ${display === "board" ? "board-workspace" : "list-workspace"}`} role="region" aria-label={currentTitle + (display === "board" ? "看板" : "列表")} tabIndex={0} {...workspaceScrollbar}>
              {visibleTasks.length ? (display === "list" ? <ListView planLabels={planLabels} key={taskSort.key} sort={taskSort} projects={workspace.projects} tasks={sortedTasks} projectView={view.kind === "project"} selectedTaskId={selectedTaskId} selectedTaskIds={selectedTaskIds} onSelect={selectTask} onToggle={toggleTask} onTogglePin={togglePin} onMultiSelect={toggleMultiSelection} onSelectAll={selectAllVisible} onReorder={reorderVisibleTasks} onColorMark={(taskId, color) => commit((current) => setTaskColorMark(current, taskId, color))} /> : <BoardView planLabels={planLabels} projects={workspace.projects} tasks={visibleTasks} selectedTaskId={selectedTaskId} onSelect={selectTask} onToggle={toggleTask} onStatusChange={changeTaskStatus} />) : <div className="empty-workspace"><MagnifyingGlass /><strong>{searchQuery.trim() ? "没有匹配的任务" : view.kind === "archived" ? "还没有归档任务" : workspace.projects.length ? "这里还没有任务" : "从第一个项目开始"}</strong><span>{searchQuery.trim() ? "试试搜索其他关键词" : view.kind === "archived" ? "归档的任务会保留在这里" : taskScope !== "all" ? "切换筛选可查看其他任务" : workspace.projects.length ? "新建任务后会出现在相应视图" : "新建任务时会先引导创建项目"}</span>{!workspace.projects.length && !searchQuery.trim() && <StorageDiagnostics workspace={workspace} ready={ready} storageMessage={storageMessage} readTrace={readTrace} />}</div>}
            </div>
          </> : view.kind === "integration" ? <IntegrationView onStatusChange={acceptIntegrationStatus} /> : <SettingsView workspace={workspace} onImport={importWorkspace} onIntegration={() => selectView({ kind: "integration" })} />}
          {planNotice && storageState !== "error" && storageState !== "saving" && <div className="plan-notice" role="status">
            {appliedPlan ? <>
              {planNotice.date === null ? "已移出计划" : planNotice.date === today ? "已加入今日计划" : "已安排到" + (planNotice.date === dayOffset(today, 1) ? "明天" : calendarDateLabel(planNotice.date))}
              <button onClick={() => { selectTask(planNotice.taskId); setPlanNotice(null); }}>查看任务</button>
            </> : "任务已在其他窗口变更，未修改计划"}
            <button aria-label="关闭计划提示" onClick={() => setPlanNotice(null)}><X /></button>
          </div>}
          <div className="capture-slot" hidden={!showWorkspace || view.kind === "archived" || (!daily && display === "board")}>
            <QuickCapture workspace={workspace} activeProject={viewProject?.id ?? (projectFilter || undefined)} today={today} inputRef={quickInput}
              saveCapture={saveCapture} onCreateProject={beginProject} onOpen={selectTask} />
          </div>
          {(storageState === "error" || storageState === "merged") && <footer className="workspace-footer">
            <span className={`local-state ${storageState}`} role="status">{storageMessage}</span>
          </footer>}
        </main>
        {selectedTask && selectedProject && <TaskDetail task={selectedTask} project={selectedProject} tasks={workspace.tasks}
          planned={workspace.dailyPlan?.find((entry) => entry.taskId === selectedTask.id)?.date} today={today}
          onSchedule={(date) => schedule(selectedTask.id, date)} expanded={detailExpanded} completionNoticeTaskId={completionNoticeTaskId} onToggleWidth={() => setDetailExpanded((current) => !current)} onClose={clearSelectedTask} onEdit={() => setEditingTaskId(selectedTask.id)} onToggle={() => toggleTask(selectedTask.id)} onTogglePin={() => togglePin(selectedTask.id)} onStatusChange={(status) => changeTaskStatus(selectedTask.id, status)} onPriorityChange={(priority) => updateTask(selectedTask.id, "优先级更新为" + priorityLabel[priority], { priority })} onSubtask={(id) => toggleSubtask(selectedTask.id, id)} onAcceptanceCriterion={(id) => toggleAcceptanceCriterion(selectedTask.id, id)} onArchive={() => toggleArchive(selectedTask.id)} onDelete={() => setPendingDeletion({ kind: "task", taskId: selectedTask.id })} onAddFile={(kind, file) => addTaskFile(selectedTask.id, kind, file)} onRemoveFile={(kind, fileId) => removeTaskFile(selectedTask.id, kind, fileId)} />}
      </div>
      {showCreate && defaultTaskProjectId && <CreateTaskDialog projects={workspace.projects} defaultProjectId={defaultTaskProjectId} onClose={() => setShowCreate(false)} onCreate={createTask} />}
      {showCreateProject && <ProjectEditorDialog projects={workspace.projects} onClose={() => { setShowCreateProject(false); setCreateTaskAfterProject(false); }} onSave={createProject} />}
      {editingProject && <ProjectEditorDialog projects={workspace.projects} project={editingProject} activeTaskCount={workspace.tasks.filter((task) => task.projectId === editingProject.id && !task.archived).length} archivedTaskCount={workspace.tasks.filter((task) => task.projectId === editingProject.id && task.archived).length} onClose={() => setEditingProjectId(null)} onSave={(name, color) => saveProject(editingProject.id, name, color)} onRequestDelete={() => { setEditingProjectId(null); setPendingDeletion({ kind: "project", projectId: editingProject.id }); }} />}
      {editingTask && <TaskEditorDialog key={editingTask.id} task={editingTask} projects={workspace.projects} onClose={() => setEditingTaskId(null)} onSave={(edits) => saveTask(editingTask.id, edits)} />}
      {pendingDeletion?.kind === "task" && <ConfirmDialog title="永久删除任务？" description="这会从本机任务库中永久删除该任务，无法从“已归档”恢复。" confirmLabel="永久删除" onClose={() => setPendingDeletion(null)} onConfirm={() => deleteTask(pendingDeletion.taskId)} />}
      {deletingProject && <ProjectDeletionDialog project={deletingProject} projects={workspace.projects} activeTaskCount={workspace.tasks.filter((task) => task.projectId === deletingProject.id && !task.archived).length} archivedTaskCount={workspace.tasks.filter((task) => task.projectId === deletingProject.id && task.archived).length} onClose={() => setPendingDeletion(null)} onMove={(targetId) => moveTasksAndDeleteProject(deletingProject.id, targetId)} onMoveToNew={(name, color) => moveTasksToNewProjectAndDelete(deletingProject.id, name, color)} onDelete={() => deleteProject(deletingProject.id)} />}
      {pendingDeletion?.kind === "batch" && <ConfirmDialog title={`永久删除 ${pendingDeletion.taskIds.length} 个已归档任务？`} description="只会删除当前已选且仍处于“已归档”的任务；此操作不可恢复，相关托管附件与图片也会清理。" confirmLabel={`永久删除 ${pendingDeletion.taskIds.length} 项`} onClose={() => setPendingDeletion(null)} onConfirm={() => batchDelete(pendingDeletion.taskIds)} />}
      {completionNoticeTaskId && <NoticeDialog title="先确认验收标准" description="这项任务仍有未确认的验收标准。请在右侧详情中逐项确认后再标记完成。" onClose={() => setCompletionNoticeTaskId(null)} />}
      {windowError && <NoticeDialog title="无法打开便签" description={windowError} onClose={() => setWindowError(null)} />}
    </div>
  );
}

function StickyApp() {
  const { workspace, ready, loaded, commit, refresh, storageState, storageMessage } = useWorkspace(true);
  const currentDate = useCurrentDate();
  const [completionNoticeTaskId, setCompletionNoticeTaskId] = useState<string | null>(null);
  const [openingMain, setOpeningMain] = useState(false);
  const [windowError, setWindowError] = useState<string | null>(null);
  const openingMainRef = useRef(false);
  const scrollbar = useAutoHideScrollbar<HTMLDivElement>();
  const drag = usePointerTaskReorder(".sticky-task", ".sticky-body");
  useEffect(registerPreviewNote, []);
  const openTaskBoard = async () => {
    if (openingMainRef.current) return;
    openingMainRef.current = true;
    setOpeningMain(true);
    setWindowError(null);
    try {
      await openMainWindow();
    } catch (error) {
      setWindowError(`打开任务台失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      openingMainRef.current = false;
      setOpeningMain(false);
    }
  };
  const pinnedOrder = getStickyTaskOrder(workspace);
  const tasksById = new Map(workspace.tasks.map((task) => [task.id, task]));
  const pinnedTasks = pinnedOrder.map((taskId) => tasksById.get(taskId)!);
  const toggleTask = (taskId: string) => {
    const task = workspace.tasks.find((item) => item.id === taskId);
    if (!task) return;
    if (task.status !== "done" && task.acceptanceCriteria.some((criterion) => !criterion.completed)) {
      setCompletionNoticeTaskId(taskId);
      return;
    }
    const status = task.status === "done" ? "todo" : "done";
    const action = task.status === "done" ? "从便签重新打开" : "从便签完成任务";
    commit((current) => nextWorkspace(current, current.tasks.map((item) => item.id === taskId ? taskWithUserActivity(item, action, { status }) : item)));
  };
  const unpin = (taskId: string) => commit((current) => setTaskPinned(current, taskId, false));
  return (
    <div className="sticky-window">
      <header className="sticky-header" data-tauri-drag-region="deep">
        <div><PushPin weight="fill" /><span>桌面任务</span><small>{pinnedTasks.length}</small></div>
        <button data-tauri-drag-region="false" onClick={() => void closeCurrentWindow()} aria-label="关闭便签"><X /></button>
      </header>
      <div className="sticky-body auto-hide-scrollbar" role="region" aria-label="桌面置顶任务" tabIndex={0} {...scrollbar}>
        {!loaded ? <div className="sticky-empty"><strong>{ready ? "无法读取本地任务" : "正在读取本地任务"}</strong><span>{ready ? storageMessage : "请稍候"}</span>{ready && <button type="button" onClick={() => void refresh()}>重试读取</button>}</div> : pinnedTasks.length ? pinnedTasks.map((task) => (
          <article className={`sticky-task ${task.status === "done" ? "completed" : ""} ${drag.dragPreview?.taskId === task.id ? "is-reordering" : ""} ${drag.dropIndicator?.taskId === task.id ? `drop-${drag.dropIndicator.position}` : ""}`} data-task-id={task.id} key={task.id}>
            <TaskReorderHandle task={task} order={pinnedOrder} drag={drag} moveTask={(targetId, position) => commit((current) => moveStickyTask(current, task.id, targetId, position))} />
            <StatusButton task={task} onToggle={() => toggleTask(task.id)} />
            <TaskColorMarkControl title={task.title} value={task.colorMark} onChange={(color) => commit((current) => setTaskColorMark(current, task.id, color))} />
            <div className="sticky-task-copy"><strong title={task.title}>{task.title}</strong><span>{workspace.projects.find((project) => project.id === task.projectId)?.name} · {taskDateLabel(task, currentDate)}</span></div>
            <button className="sticky-unpin" onClick={() => unpin(task.id)} title="取消置顶"><PushPinSlash /></button>
          </article>
        )) : <div className="sticky-empty"><PushPin /><strong>还没有置顶任务</strong><span>在任务行点亮图钉即可置顶</span></div>}
      </div>
      <TaskDragPreview preview={drag.dragPreview} />
      <footer className="sticky-footer"><button disabled={openingMain} aria-busy={openingMain} onClick={() => void openTaskBoard()}>{openingMain ? "正在打开……" : "打开任务台"}</button><span>拖动顶部可移动</span></footer>
      {storageState === "error" && <p className="sticky-storage-error" role="alert">{storageMessage}</p>}
      {completionNoticeTaskId && <NoticeDialog title="先确认验收标准" description="请打开任务台，在任务详情中逐项确认验收标准后再完成。" onClose={() => setCompletionNoticeTaskId(null)} />}
      {windowError && <NoticeDialog title="无法打开任务台" description={windowError} onClose={() => setWindowError(null)} />}
    </div>
  );
}

export function App() {
  return new URLSearchParams(window.location.search).get("mode") === "sticky" ? <StickyApp /> : <SoftwareUpdateProvider><MainApp /></SoftwareUpdateProvider>;
}
