import { ArrowUp, CalendarBlank, CaretDown, Folder, Plus, Tray } from "@phosphor-icons/react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { captureIdea, findDuplicate } from "./daily-planning";
import type { Workspace } from "./types";
import type { StorageState } from "./workspace-store";

interface CaptureProps {
  workspace: Workspace;
  activeProject?: string;
  today: string;
  inputRef: RefObject<HTMLInputElement | null>;
  storageState: StorageState;
  commit: (apply: (workspace: Workspace) => Workspace) => boolean;
  onCreateProject: () => void;
  onOpen: (id: string) => void;
}

export function QuickCapture({ workspace, activeProject, today, inputRef, storageState, commit, onCreateProject, onOpen }: CaptureProps) {
  const [title, setTitle] = useState("");
  const [chosen, setChosen] = useState(activeProject);
  const [toPlan, setToPlan] = useState(false);
  const [duplicateId, setDuplicateId] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ id: string; message: string } | null>(null);
  const submitting = useRef(false);
  const pending = useRef<{ id: string; title: string } | null>(null);
  const composing = useRef(false);
  const project = workspace.projects.find((item) => item.id === chosen) ?? workspace.projects[0];

  useEffect(() => {
    if (activeProject) setChosen(activeProject);
    setDuplicateId(null);
  }, [activeProject]);
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(null), 3200);
    return () => window.clearTimeout(timer);
  }, [saved]);
  useEffect(() => {
    const submitted = pending.current;
    if (!submitted || storageState === "saving" || storageState === "loading") return;
    pending.current = null;
    if (storageState === "error" || !workspace.tasks.some((task) => task.id === submitted.id)) {
      setSaved(null);
      setTitle((current) => current || submitted.title);
    }
  }, [storageState, workspace]);

  function submit(allowDuplicate = false) {
    const trimmed = title.trim();
    if (!trimmed || submitting.current || composing.current) return;
    if (!project) { onCreateProject(); return; }
    const existing = findDuplicate(workspace, project.id, trimmed);
    if (existing && !allowDuplicate) { setDuplicateId(existing.id); return; }
    submitting.current = true;
    const input = { id: crypto.randomUUID(), title: trimmed, projectId: project.id, date: toPlan ? today : null,
      at: new Date().toISOString(), allowDuplicate };
    if (commit((current) => captureIdea(current, input))) {
      pending.current = input;
      setTitle("");
      setDuplicateId(null);
      setSaved({ id: input.id, message: toPlan ? "已加入今日计划" : "已存入收集箱" });
      inputRef.current?.focus();
    }
    queueMicrotask(() => { submitting.current = false; });
  }

  const duplicate = duplicateId && workspace.tasks.find((task) => task.id === duplicateId && !task.archived && task.status !== "done");
  return <div className="quick-wrap">
    {duplicate && <div className="quick-hint" role="status">
      <span>项目中已有同名任务</span>
      <button type="button" onClick={() => { onOpen(duplicate.id); setDuplicateId(null); }}>查看原任务</button>
      <button type="button" onClick={() => submit(true)}>仍然新建</button>
    </div>}
    {!duplicate && saved && !title && storageState !== "error" && <div className="quick-success" role="status">
      {storageState === "saving" ? "正在保存…" : <>{saved.message}<button type="button" onClick={() => { onOpen(saved.id); setSaved(null); }}>查看</button></>}
    </div>}
    <div className="quick-capture" role="group" aria-label="随手记">
      <input ref={inputRef} value={title} aria-label="随手记一个想法" placeholder="随手记一个想法…" autoComplete="off"
        onChange={(event) => { setTitle(event.target.value); setDuplicateId(null); setSaved(null); }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          if (!event.repeat) submit();
        }} />
      <div className="quick-tools">
        <button className="quick-add" type="button" title="新建项目" aria-label="随手记新建项目" onClick={onCreateProject}><Plus /></button>
        {project ? <label className="quick-select">
          <Folder /><span>{project.name}</span><CaretDown />
          <select aria-label="随手记项目" value={project.id} onChange={(event) => { setChosen(event.target.value); setDuplicateId(null); }}>
            {workspace.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label> : <button type="button" className="quick-select" onClick={onCreateProject}><Folder />新建项目</button>}
        <label className="quick-select quick-destination">
          {toPlan ? <CalendarBlank /> : <Tray />}<span>{toPlan ? "今日计划" : "收集箱"}</span><CaretDown />
          <select aria-label="随手记去向" value={toPlan ? "plan" : "inbox"} onChange={(event) => setToPlan(event.target.value === "plan")}>
            <option value="inbox">收集箱</option>
            <option value="plan">今日计划</option>
          </select>
        </label>
        <button className="quick-send" type="button" aria-label="保存随手记" title="保存 (Enter)"
          disabled={!title.trim()} onClick={() => submit()}><ArrowUp weight="bold" /></button>
      </div>
    </div>
  </div>;
}
