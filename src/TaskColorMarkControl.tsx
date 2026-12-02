import { Check, Trash, X } from "@phosphor-icons/react";
import { type CSSProperties, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { isTaskColorMark, taskColorMarks, type TaskColorMark } from "./task-color-marks";

const colors = Object.keys(taskColorMarks) as TaskColorMark[];
const MENU_MARGIN = 8;

export function TaskColorMarkControl({ title, value, onChange }: {
  title: string; value: TaskColorMark | null | undefined; onChange: (value: TaskColorMark | null) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const selected = isTaskColorMark(value) ? taskColorMarks[value] : undefined;

  const placeMenu = () => {
    const panel = menu.current;
    const anchor = trigger.current;
    if (!panel || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const title = anchor.closest(".task-title-cell")?.querySelector(".task-title");
    const titleEnd = title?.getBoundingClientRect().right;
    const maxLeft = window.innerWidth - panel.offsetWidth - MENU_MARGIN;
    const maxTop = window.innerHeight - panel.offsetHeight - MENU_MARGIN;
    const listRight = anchor.closest(".workspace-content")?.getBoundingClientRect().right ?? window.innerWidth;
    const alongsideTitle = titleEnd !== undefined && titleEnd + 12 <= Math.min(maxLeft, listRight - panel.offsetWidth - MENU_MARGIN);
    const below = alongsideTitle ? rect.top + rect.height / 2 + 8 : rect.bottom + 4;
    const left = alongsideTitle ? titleEnd + 12 : Math.min(rect.left, maxLeft);
    panel.style.left = Math.max(MENU_MARGIN, left) + "px";
    panel.style.top = Math.max(MENU_MARGIN, below <= maxTop ? below : rect.top - panel.offsetHeight - 4) + "px";
  };

  const openMenu = () => {
    const panel = menu.current;
    const anchor = trigger.current;
    if (!panel || !anchor || panel.matches(":popover-open")) return;
    // The top layer allows opening the menu from the last visible note row.
    panel.showPopover({ source: anchor });
    placeMenu();
    panel.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    if (!panel.contains(document.activeElement)) panel.querySelector<HTMLButtonElement>(".task-color-option")?.focus();
  };

  const close = () => {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };

  const select = (color: TaskColorMark | null) => {
    onChange(color);
    close();
  };

  useEffect(() => {
    if (!open) return;
    window.addEventListener("resize", placeMenu);
    window.addEventListener("scroll", placeMenu, true);
    return () => {
      window.removeEventListener("resize", placeMenu);
      window.removeEventListener("scroll", placeMenu, true);
    };
  }, [open]);

  const handleMenuKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".task-color-option:not(:disabled)")];
    const current = options.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    event.preventDefault();
    options[(current + step + options.length) % options.length]?.focus();
  };

  return (
    <div className="task-color-anchor">
      <button className="task-color-trigger" ref={trigger} type="button"
        data-marked={selected ? "" : undefined}
        style={selected ? { "--task-color": selected.color } as CSSProperties : undefined}
        title={selected ? `颜色标注：${selected.label}` : "颜色标注"}
        aria-label={`${title} · 颜色标注${selected ? "：" + selected.label : ""}`}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={id}
        onClick={(event) => { event.stopPropagation(); open ? close() : openMenu(); }}
        onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); openMenu(); } }}
      />
      <div ref={menu} id={id} className="task-color-menu" popover="auto" role="dialog" aria-labelledby={id + "-title"}
        onToggle={(event) => setOpen(event.newState === "open")}
        onClick={(event) => event.stopPropagation()} onKeyDown={handleMenuKeys}>
        <header><strong id={id + "-title"}>颜色标注</strong><button type="button" aria-label="关闭颜色标注" onClick={close}><X /></button></header>
        <div className="task-color-options">
          {colors.map((color) => <button key={color} className="popover-action task-color-option" type="button" aria-pressed={value === color} onClick={() => select(color)}>
            <span className="task-color-swatch" style={{ backgroundColor: taskColorMarks[color].color }} />
            {taskColorMarks[color].label}{value === color && <Check className="task-color-current" weight="bold" />}
          </button>)}
          <button className="popover-action task-color-option task-color-clear" type="button" onClick={() => select(null)} disabled={!selected}><Trash />清除标注</button>
        </div>
      </div>
    </div>
  );
}
