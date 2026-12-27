import { CalendarBlank, CaretDown, Check, Folder, MagnifyingGlass, Tray } from "@phosphor-icons/react";
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import type { Project } from "./types";
import { WorkbenchPopover } from "./WorkbenchPopover";

function navigate(event: KeyboardEvent<HTMLDivElement>) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  const search = event.target instanceof HTMLInputElement ? event.target : null;
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
  const current = options.indexOf(event.target as HTMLButtonElement);
  if (search && event.key === "Enter") {
    event.preventDefault();
    if (!event.repeat) {
      const selected = options.find((option) => option.getAttribute("aria-pressed") === "true");
      const match = search.value.trim() ? options[0] : selected ?? options[0];
      match?.click();
    }
    return;
  }
  if (!options.length) return;
  let next: number;
  if (event.key === "ArrowDown") next = (current + 1) % options.length;
  else if (event.key === "ArrowUp") next = current < 1 ? options.length - 1 : current - 1;
  else if (!search && event.key === "Home") next = 0;
  else if (!search && event.key === "End") next = options.length - 1;
  else return;
  event.preventDefault();
  options[next].focus();
}

function ProjectOptions({ projects, selected, choose }: {
  projects: Project[]; selected?: string; choose: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const keyword = query.trim().toLocaleLowerCase();
  const visible = keyword ? projects.filter((item) => item.name.toLocaleLowerCase().includes(keyword)) : projects;
  useLayoutEffect(() => {
    const root = list.current;
    if (!root) return;
    if (keyword) root.scrollTop = 0;
    else root.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [keyword, selected]);

  return <div onKeyDown={navigate}>
    <label className="capture-search">
      <MagnifyingGlass />
      <input data-initial-focus aria-label="搜索项目" placeholder="搜索项目" autoComplete="off"
        value={query} onChange={(event) => setQuery(event.target.value)} />
    </label>
    <div ref={list} className="capture-options">
      {visible.map((item) => <button type="button" key={item.id} aria-pressed={selected === item.id}
        title={item.name} onClick={() => choose(item.id)}>
        <Folder style={{ color: item.color }} /><span>{item.name}</span>
        {selected === item.id && <Check weight="bold" />}
      </button>)}
      {!visible.length && <p role="status">没有匹配的项目</p>}
    </div>
  </div>;
}

export function CaptureProject({ projects, project, disabled, onChange, onCreate }: {
  projects: Project[]; project?: Project; disabled: boolean;
  onChange: (id: string) => void; onCreate: () => void;
}) {
  if (!projects.length) return <button type="button" className="quick-select" disabled={disabled} onClick={onCreate}>
    <Folder />新建项目
  </button>;
  const name = project?.name ?? "选择项目";
  return <WorkbenchPopover label={"随手记项目，" + name} disabled={disabled} className="capture-project"
    trigger={<><Folder style={{ color: project?.color }} /><span title={name}>{name}</span><CaretDown /></>}>
    {(close) => <ProjectOptions projects={projects} selected={project?.id} choose={(id) => { close(); onChange(id); }} />}
  </WorkbenchPopover>;
}

const destinations = [
  { plan: false, name: "收集箱", hint: "先记下，稍后安排", icon: Tray },
  { plan: true, name: "今日计划", hint: "加入今天要做的事", icon: CalendarBlank },
];

export function CaptureDestination({ toPlan, disabled, onChange }: {
  toPlan: boolean; disabled: boolean; onChange: (value: boolean) => void;
}) {
  const current = destinations[toPlan ? 1 : 0];
  return <WorkbenchPopover label={"随手记去向，" + current.name} disabled={disabled} className="quick-destination"
    trigger={<><current.icon /><span>{current.name}</span><CaretDown /></>}>
    {(close) => <div className="capture-options" onKeyDown={navigate}>
      {destinations.map(({ plan, name, hint, icon: Icon }) =>
        <button type="button" key={name} aria-pressed={plan === toPlan} data-initial-focus={plan === toPlan || undefined}
          onClick={() => { close(); onChange(plan); }}>
          <Icon /><span>{name}<small>{hint}</small></span>
          {plan === toPlan && <Check weight="bold" />}
        </button>)}
    </div>}
  </WorkbenchPopover>;
}
