import { DotsSixVertical } from "@phosphor-icons/react";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";

const DRAG_THRESHOLD = 5;
const EDGE_ZONE = 52;
const MAX_SCROLL = 15;

type Position = "before" | "after";
type Drop = { taskId: string; position: Position };
type Preview = { taskId: string; title: string; x: number; y: number; width: number };
type DragSession = {
  taskId: string; title: string; handle: HTMLButtonElement; pointerId: number;
  startX: number; startY: number; x: number; y: number; width: number;
  allowedTargets: Set<string>; scrollContainer: HTMLElement | null;
  active: boolean; frame: number | null; drop: Drop | null;
  onDrop: (targetId: string, position: Position) => void;
};

export function usePointerTaskReorder(rowSelector: string, scrollSelector: string) {
  const drag = useRef<DragSession | null>(null);
  const [dragPreview, setDragPreview] = useState<Preview | null>(null);
  const [dropIndicator, setDropIndicator] = useState<Drop | null>(null);

  const updateDrop = (session: DragSession) => {
    const row = document.elementFromPoint(session.x, session.y)?.closest<HTMLElement>(rowSelector);
    const taskId = row?.dataset.taskId;
    let drop: Drop | null = null;
    if (row && taskId && session.allowedTargets.has(taskId)) {
      const bounds = row.getBoundingClientRect();
      drop = { taskId, position: session.y < bounds.top + bounds.height / 2 ? "before" : "after" };
    }
    if (drop?.taskId === session.drop?.taskId && drop?.position === session.drop?.position) return;
    session.drop = drop;
    setDropIndicator(drop);
  };

  const finish = (cancelled: boolean) => {
    const session = drag.current;
    if (!session) return;
    drag.current = null;
    if (session.frame !== null) window.cancelAnimationFrame(session.frame);
    if (session.handle.hasPointerCapture(session.pointerId)) session.handle.releasePointerCapture(session.pointerId);
    setDragPreview(null);
    setDropIndicator(null);
    if (!cancelled && session.drop) session.onDrop(session.drop.taskId, session.drop.position);
  };

  const scrollFrame = () => {
    const session = drag.current;
    if (!session?.active) return;
    if (!session.handle.isConnected) {
      finish(true);
      return;
    }
    const container = session.scrollContainer;
    if (container) {
      const bounds = container.getBoundingClientRect();
      let delta = 0;
      if (session.y < bounds.top + EDGE_ZONE) delta = -MAX_SCROLL * (1 - Math.max(0, session.y - bounds.top) / EDGE_ZONE);
      else if (session.y > bounds.bottom - EDGE_ZONE) delta = MAX_SCROLL * (1 - Math.max(0, bounds.bottom - session.y) / EDGE_ZONE);
      if (delta) container.scrollTop += delta;
      updateDrop(session);
    }
    session.frame = window.requestAnimationFrame(scrollFrame);
  };

  useEffect(() => {
    const cancelOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !drag.current) return;
      event.preventDefault();
      finish(true);
    };
    window.addEventListener("keydown", cancelOnEscape);
    return () => {
      window.removeEventListener("keydown", cancelOnEscape);
      finish(true);
    };
  }, []);

  return {
    dragPreview,
    dropIndicator,
    start(event: PointerEvent<HTMLButtonElement>, task: { id: string; title: string }, order: string[], onDrop: DragSession["onDrop"]) {
      if (event.button !== 0 || drag.current) return;
      const row = event.currentTarget.closest<HTMLElement>(rowSelector);
      if (!row) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      const allowedTargets = new Set(order);
      allowedTargets.delete(task.id);
      drag.current = {
        taskId: task.id, title: task.title, pointerId: event.pointerId, handle: event.currentTarget,
        startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY,
        width: Math.min(260, row.getBoundingClientRect().width), allowedTargets,
        scrollContainer: row.closest<HTMLElement>(scrollSelector), active: false, frame: null,
        drop: null, onDrop,
      };
    },
    move(event: PointerEvent<HTMLButtonElement>) {
      const session = drag.current;
      if (!session || session.pointerId !== event.pointerId) return;
      session.x = event.clientX;
      session.y = event.clientY;
      if (!session.active && Math.hypot(session.x - session.startX, session.y - session.startY) < DRAG_THRESHOLD) return;
      event.preventDefault();
      session.active = true;
      setDragPreview({ taskId: session.taskId, title: session.title, x: session.x, y: session.y, width: session.width });
      updateDrop(session);
      if (session.frame === null) session.frame = window.requestAnimationFrame(scrollFrame);
    },
    end(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
      const session = drag.current;
      if (!session || session.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      if (!cancelled && session.active) {
        session.x = event.clientX;
        session.y = event.clientY;
        updateDrop(session);
      }
      finish(cancelled);
    },
  };
}

export function TaskReorderHandle({ task, order, drag, moveTask }: {
  task: { id: string; title: string }; order: string[]; drag: ReturnType<typeof usePointerTaskReorder>;
  moveTask: DragSession["onDrop"];
}) {
  const moveWithKeyboard = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    event.stopPropagation();
    const up = event.key === "ArrowUp";
    const targetId = order[order.indexOf(task.id) + (up ? -1 : 1)];
    if (!targetId) return;
    moveTask(targetId, up ? "before" : "after");
    const handle = event.currentTarget;
    window.requestAnimationFrame(() => { if (handle.isConnected) handle.focus(); });
  };

  return <button
    type="button"
    className="task-reorder-handle"
    aria-label={`移动任务 ${task.title}`}
    title="拖动排序；也可用上下方向键"
    onClick={(event) => event.stopPropagation()}
    onPointerDown={(event) => drag.start(event, task, order, moveTask)}
    onPointerMove={drag.move}
    onPointerUp={(event) => drag.end(event)}
    onPointerCancel={(event) => drag.end(event, true)}
    onLostPointerCapture={(event) => drag.end(event, true)}
    onKeyDown={moveWithKeyboard}
  ><DotsSixVertical weight="bold" /></button>;
}

export function TaskDragPreview({ preview }: { preview: Preview | null }) {
  if (!preview) return null;
  return <div className="list-drag-preview" aria-hidden="true" style={{ left: preview.x + 13, top: preview.y + 13, width: preview.width }}><DotsSixVertical weight="bold" /><strong>{preview.title}</strong></div>;
}
