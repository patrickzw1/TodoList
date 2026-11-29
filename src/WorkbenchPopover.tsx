import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

export function WorkbenchPopover({ label, trigger, active, alignEnd, children }: {
  label: string;
  trigger: ReactNode;
  active?: boolean;
  alignEnd?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const close = () => {
    setOpen(false);
    toggle.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (open) panel.current?.querySelector<HTMLElement>("button:not(:disabled), select:not(:disabled)")?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  return (
    <div
      className="workbench-popover"
      ref={root}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <button type="button" ref={toggle} className={active ? "active" : ""} aria-label={label} aria-expanded={open} aria-controls={panelId}
        onClick={() => open ? close() : setOpen(true)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          setOpen(true);
        }}
      >{trigger}</button>
      {open && <div id={panelId} ref={panel} role="group" aria-label={label} className={alignEnd ? "popover-panel align-end" : "popover-panel"}>
        {children(close)}
      </div>}
    </div>
  );
}
