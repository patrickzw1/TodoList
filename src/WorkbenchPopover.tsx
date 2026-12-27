import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

export function WorkbenchPopover({ label, trigger, active, alignEnd, disabled, className, children }: {
  label: string;
  trigger: ReactNode;
  active?: boolean;
  disabled?: boolean;
  className?: string;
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
    if (!open) return;
    const first = panel.current?.querySelector<HTMLElement>("[data-initial-focus]")
      ?? panel.current?.querySelector<HTMLElement>("button:not(:disabled), select:not(:disabled)");
    first?.focus({ preventScroll: true });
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
      className={className ? "workbench-popover " + className : "workbench-popover"}
      ref={root}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <button type="button" ref={toggle} disabled={disabled} className={active ? "active" : ""} aria-label={label} aria-expanded={open} aria-controls={panelId}
        onClick={() => open ? close() : setOpen(true)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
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
