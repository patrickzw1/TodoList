import { invoke } from "@tauri-apps/api/core";

function isTauriRuntime() {
  return "__TAURI_INTERNALS__" in window;
}

const STICKY_WINDOW = "todolist-sticky";
type PreviewWindow = Window & { todolistStickyWindow?: Window };

function existingPreviewNote(preview: PreviewWindow) {
  const note = preview.todolistStickyWindow;
  if (note && !note.closed) return note;
  try {
    const opener = preview.opener as Window | null;
    if (opener && !opener.closed && opener.name === STICKY_WINDOW) return opener;
  } catch { /* A browser preview may be opened from another origin. */ }
}

export function registerPreviewNote() {
  if (isTauriRuntime() || window.name !== STICKY_WINDOW || !window.navigator.locks) return;
  let release: () => void = () => {};
  const untilClosed = new Promise<void>((resolve) => { release = resolve; });
  // A live note holds this lock across workbench reloads. Checking it does not
  // activate the popup, and the browser releases it when the note closes.
  void window.navigator.locks.request(STICKY_WINDOW, { mode: "shared" }, () => untilClosed);
  return release;
}

export async function openStickyWindow(minimizeMain = false) {
  if (isTauriRuntime()) {
    await invoke("open_sticky_window", { minimizeMain });
    return;
  }
  const preview = window as PreviewWindow;
  let note = existingPreviewNote(preview);
  if (note) {
    if (minimizeMain) note.focus();
    return;
  }
  const locks = await window.navigator?.locks?.query();
  note = existingPreviewNote(preview);
  if (note) {
    if (minimizeMain) note.focus();
    return;
  }
  const noteIsOpen = locks?.held?.some((lock) => lock.name === STICKY_WINDOW);
  if (noteIsOpen && !minimizeMain) return;
  const popup = window.open(noteIsOpen ? "" : "/?mode=sticky", STICKY_WINDOW, "popup,width=370,height=470");
  if (!popup) throw new Error("浏览器阻止了打开便签，请允许此站点弹出窗口后重试。");
  // An explicit request may find a note in another browsing context group.
  // If named lookup created a blank popup, load the note in it.
  if (noteIsOpen && popup.location.href === "about:blank") popup.location.replace("/?mode=sticky");
  preview.todolistStickyWindow = popup;
}

export async function openMainWindow() {
  if (isTauriRuntime()) {
    await invoke("open_main_window");
    return;
  }
  if (window.opener && !window.opener.closed) {
    window.opener.focus();
    return;
  }
  const main = window.open("/", "todolist-main");
  if (!main) throw new Error("浏览器阻止了打开任务台，请允许此站点弹出窗口后重试。");
  main.focus();
}

export async function closeCurrentWindow() {
  if (isTauriRuntime()) {
    const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    await getCurrentWebviewWindow().close();
    return;
  }
  window.close();
}
