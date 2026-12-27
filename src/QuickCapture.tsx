import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { ArrowUp, File as FileIcon, Image as ImageIcon, Plus, X } from "@phosphor-icons/react";
import { type RefObject, useEffect, useImperativeHandle, useRef, useState } from "react";
import { CaptureDestination, CaptureProject } from "./CapturePickers";
import { captureIdea, findDuplicate, splitCapture } from "./daily-planning";
import { importBrowserFile, isImageName } from "./file-input";
import type { ManagedFile, Workspace } from "./types";
import type { SaveCapture } from "./workspace-store";

export interface CaptureHandle { focus: (projectId?: string) => void }

interface CaptureProps {
  workspace: Workspace;
  activeProject?: string;
  today: string;
  inputRef: RefObject<CaptureHandle | null>;
  saveCapture: SaveCapture;
  onCreateProject: () => void;
  onOpen: (id: string) => void;
}

type DraftFile = { key: string; name: string; source: string | File };

function draftFile(source: string | File): DraftFile {
  if (typeof source === "string") return { key: source, name: source.split(/[\\/]/).pop()!, source };
  return { key: JSON.stringify([source.name, source.size, source.lastModified]), name: source.name, source };
}

export function QuickCapture({ workspace, activeProject, today, inputRef, saveCapture, onCreateProject, onOpen }: CaptureProps) {
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [chosen, setChosen] = useState(activeProject ?? workspace.projects[0]?.id);
  const [toPlan, setToPlan] = useState(false);
  const [duplicateId, setDuplicateId] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ id: string; message: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const composing = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const project = chosen ? workspace.projects.find((item) => item.id === chosen) : workspace.projects[0];
  const textarea = useRef<HTMLTextAreaElement>(null);
  const focus = () => textarea.current?.focus({ preventScroll: true });
  useImperativeHandle(inputRef, () => ({
    focus(projectId) {
      if (projectId) {
        setChosen(projectId);
        resetFeedback();
      }
      focus();
    },
  }), []);

  useEffect(() => {
    if (activeProject) setChosen(activeProject);
    setDuplicateId(null);
  }, [activeProject]);
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(null), 3200);
    return () => window.clearTimeout(timer);
  }, [saved]);

  function resetFeedback() {
    setDuplicateId(null);
    setSaved(null);
    setError("");
  }

  function addFiles(sources: (File | string)[]) {
    if (!sources.length) return;
    resetFeedback();
    setFiles((current) => {
      const selection = new Map(current.map((item) => [item.key, item]));
      for (const source of sources) {
        const item = draftFile(source);
        selection.set(item.key, item);
      }
      return [...selection.values()];
    });
    focus();
  }

  async function chooseFiles() {
    if (!isTauri()) { fileInput.current?.click(); return; }
    try {
      const selected = await open({ multiple: true, directory: false });
      addFiles(typeof selected === "string" ? [selected] : selected ?? []);
    } catch {
      resetFeedback();
      setError("无法打开文件选择器，请重试");
    }
  }

  async function submit(allowDuplicate = false) {
    if (submitting.current || composing.current) return;
    const { title, description } = splitCapture(draft);
    if (!title) return;
    if (!workspace.projects.length) { onCreateProject(); return; }
    if (!project) { setError("原项目已移除，请重新选择项目"); return; }
    resetFeedback();
    const existing = findDuplicate(workspace, project.id, title);
    if (existing && !allowDuplicate) { setDuplicateId(existing.id); return; }

    submitting.current = true;
    setBusy(true);
    try {
      const id = crypto.randomUUID();
      const attachments: ManagedFile[] = [], images: ManagedFile[] = [], paths: string[] = [];
      for (const { name, source } of files) {
        if (typeof source === "string") paths.push(source);
        else (isImageName(name) ? images : attachments).push(await importBrowserFile(source));
      }
      const input = { id, title, description, projectId: project.id, date: toPlan ? today : null,
        at: new Date().toISOString(), allowDuplicate, attachments, images };
      const persisted = await saveCapture((w) => captureIdea(w, input), paths.length ? { taskId: id, paths } : undefined);
      if (!persisted?.tasks.some((task) => task.id === id)) {
        const conflict = persisted && findDuplicate(persisted, project.id, title);
        if (conflict) setDuplicateId(conflict.id);
        else setError("未能保存，文字和附件已保留");
        return;
      }
      setDraft("");
      setFiles([]);
      setSaved({ id, message: toPlan ? "已加入今日计划" : "已存入收集箱" });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "附件读取失败，请重新选择");
    } finally {
      submitting.current = false;
      setBusy(false);
      if (document.activeElement === document.body || textarea.current?.parentElement?.contains(document.activeElement)) focus();
    }
  }

  const duplicate = duplicateId && workspace.tasks.find((task) => task.id === duplicateId && !task.archived && task.status !== "done");
  return <div className="quick-wrap">
    {error && <div className="quick-hint quick-error" role="alert">{error}</div>}
    {duplicate && <div className="quick-hint" role="status">
      <span>项目中已有同名任务</span>
      <button type="button" onClick={() => { onOpen(duplicate.id); setDuplicateId(null); }}>查看原任务</button>
      <button type="button" onClick={() => void submit(true)}>仍然新建</button>
    </div>}
    {(busy || saved) && <div className="quick-success" role="status">
      {busy ? "正在保存…" : saved && <>{saved.message}<button type="button" onClick={() => { onOpen(saved.id); setSaved(null); }}>查看</button></>}
    </div>}
    <div className="quick-capture" role="group" aria-label="随手记" aria-busy={busy}
      onClick={(event) => { if (event.target === event.currentTarget) focus(); }}>
      {files.length > 0 && <div className="capture-files" role="list" aria-label="待添加的附件">
        {files.map(({ key, name }) => <div className="capture-file" role="listitem" key={key}>
          {isImageName(name) ? <ImageIcon /> : <FileIcon />}<span title={name}>{name}</span>
          <button type="button" aria-label={"移除附件 " + name} title="移除附件" disabled={busy}
            onClick={() => { setFiles((current) => current.filter((item) => item.key !== key)); resetFeedback(); focus(); }}>
            <X weight="bold" />
          </button>
        </div>)}
      </div>}
      <textarea ref={textarea} rows={1} readOnly={busy} value={draft} aria-label="随手记一个想法" placeholder="随手记一个想法…"
        title="Enter 发送，Shift + Enter 换行。首行是标题，后续内容存为描述" autoComplete="off"
        onChange={(event) => { setDraft(event.target.value); resetFeedback(); }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          if (!event.repeat) void submit();
        }} />
      <div className="quick-tools" onClick={(event) => { if (event.target === event.currentTarget) focus(); }}>
        <input type="file" hidden multiple ref={fileInput} aria-label="选择附件" disabled={busy}
          onChange={(event) => { addFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
        <button className="quick-add" type="button" title="添加附件" aria-label="添加附件" disabled={busy}
          onClick={() => void chooseFiles()}><Plus /></button>
        <CaptureProject projects={workspace.projects} project={project} disabled={busy} onCreate={onCreateProject}
          onChange={(id) => { setChosen(id); resetFeedback(); focus(); }} />
        <CaptureDestination toPlan={toPlan} disabled={busy}
          onChange={(plan) => { setToPlan(plan); resetFeedback(); focus(); }} />
        <span className="quick-hotkey" aria-hidden="true">Shift + Enter 换行</span>
        <button className="quick-send" type="button" aria-label="保存随手记" title="发送 (Enter)"
          disabled={!draft.trim() || busy} onClick={() => void submit()}><ArrowUp weight="bold" /></button>
      </div>
    </div>
  </div>;
}
