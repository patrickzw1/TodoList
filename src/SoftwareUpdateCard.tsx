import { getVersion } from "@tauri-apps/api/app";
import { Channel, invoke, isTauri, Resource } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { ArrowClockwise, DownloadSimple, FolderOpen, Trash } from "@phosphor-icons/react";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  createSoftwareUpdateManager, UPDATE_CHECK_INTERVAL_MS, type ManagedSoftwareUpdate,
  type SoftwareUpdateManager, type SoftwareUpdateRuntime, type SoftwareUpdateSnapshot,
  type UpdateDownloadEvent,
  type UpdateCheckStatus,
} from "./software-update-manager";

type CheckedUpdate = { rid: number; version: string; size: number; resumeBytes: number };

function managedUpdate({ rid, version, size, resumeBytes }: CheckedUpdate): ManagedSoftwareUpdate {
  const resource = new Resource(rid);
  return {
    version, size, resumeBytes,
    download: (onEvent) => invoke("download_stable_update", { rid, onEvent: new Channel<UpdateDownloadEvent>(onEvent) }),
    install: () => invoke("install_stable_update", { rid }),
    close: () => resource.close(),
  };
}

function createRuntime(): SoftwareUpdateRuntime {
  const desktop = isTauri();
  return {
    desktop,
    buildVersion: __APP_VERSION__,
    ...(desktop ? {
      getCurrentVersion: getVersion,
      check: async (automatic) => {
        const result = await invoke<{ update: CheckedUpdate | null; status: UpdateCheckStatus; checked: boolean }>("check_stable_update", { automatic });
        return { ...result, update: result.update ? managedUpdate(result.update) : null };
      },
      getComponentStatus: () => invoke("component_build_status"),
      getRecovery: () => invoke("update_recovery_status"),
      retryRecovery: (attemptId) => invoke("retry_update_installer", { attemptId }),
      discardRecovery: (attemptId) => invoke("discard_update_installer", { attemptId }),
      openRecoveryLocation: (attemptId) => invoke("open_update_installer_location", { attemptId }),
      relaunch,
    } : {}),
  };
}

type SoftwareUpdateContextValue = SoftwareUpdateSnapshot & {
  loadComponentStatus: SoftwareUpdateManager["loadComponentStatus"];
  checkForUpdate: SoftwareUpdateManager["checkForUpdate"];
  checkIfStale: SoftwareUpdateManager["checkIfStale"];
  downloadAndInstall: SoftwareUpdateManager["downloadAndInstall"];
  retryRetainedUpdate: SoftwareUpdateManager["retryRetainedUpdate"];
  discardRetainedUpdate: SoftwareUpdateManager["discardRetainedUpdate"];
  openRetainedUpdateLocation: SoftwareUpdateManager["openRetainedUpdateLocation"];
};

const SoftwareUpdateContext = createContext<SoftwareUpdateContextValue | null>(null);

export function SoftwareUpdateProvider({ children }: { children: ReactNode }) {
  const manager = useMemo(() => createSoftwareUpdateManager(createRuntime()), []);
  const [snapshot, setSnapshot] = useState(manager.getSnapshot);
  const disposeTimer = useRef<number | null>(null);

  useEffect(() => {
    if (disposeTimer.current !== null) window.clearTimeout(disposeTimer.current);
    disposeTimer.current = null;
    const unsubscribe = manager.subscribe(setSnapshot);
    void manager.initialize();
    if (!manager.getSnapshot().desktop) return unsubscribe;

    const checkWhenVisible = () => {
      if (document.visibilityState === "visible") void manager.checkIfStale();
    };
    const timer = window.setInterval(() => void manager.checkIfStale(), UPDATE_CHECK_INTERVAL_MS);
    window.addEventListener("focus", checkWhenVisible);
    document.addEventListener("visibilitychange", checkWhenVisible);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
      window.removeEventListener("focus", checkWhenVisible);
      document.removeEventListener("visibilitychange", checkWhenVisible);
      // React StrictMode immediately mounts the same provider again in development.
      // Delay disposal by one task so that cycle can retain the single manager.
      disposeTimer.current = window.setTimeout(() => void manager.dispose(), 0);
    };
  }, [manager]);

  const value = useMemo<SoftwareUpdateContextValue>(() => ({
    ...snapshot,
    loadComponentStatus: manager.loadComponentStatus,
    checkForUpdate: manager.checkForUpdate,
    checkIfStale: manager.checkIfStale,
    downloadAndInstall: manager.downloadAndInstall,
    retryRetainedUpdate: manager.retryRetainedUpdate,
    discardRetainedUpdate: manager.discardRetainedUpdate,
    openRetainedUpdateLocation: manager.openRetainedUpdateLocation,
  }), [manager, snapshot]);

  return <SoftwareUpdateContext.Provider value={value}>{children}</SoftwareUpdateContext.Provider>;
}

export function useSoftwareUpdate() {
  const context = useContext(SoftwareUpdateContext);
  if (!context) throw new Error("useSoftwareUpdate must be used inside SoftwareUpdateProvider");
  return context;
}

export function SoftwareUpdateCard() {
  const update = useSoftwareUpdate();
  const { loadComponentStatus } = update;
  useEffect(() => { void loadComponentStatus(); }, [loadComponentStatus]);
  return <SoftwareUpdatePanel update={update} />;
}

function updateButtonLabel({ phase, progress }: SoftwareUpdateSnapshot) {
  switch (phase) {
    case "available": return "下载并重启";
    case "paused":
      if (progress === 100) return "验证并重启";
      return progress === null ? "重试下载并重启" : "继续下载并重启";
    case "checking": return "检查中……";
    case "downloading": return progress === null ? "下载中……" : `下载 ${progress}%`;
    case "downloaded": return "准备安装……";
    case "installing": return "安装中……";
    case "latest": return "再次检查";
    default: return "检查更新";
  }
}

export function SoftwareUpdatePanel({ update }: { update: SoftwareUpdateContextValue }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const until = update.checkBlockedUntil;
    if (!until || until <= Date.now()) { setNow(Date.now()); return; }
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(until - Date.now() + 50, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [update.checkBlockedUntil]);
  const checkBlocked = (update.checkBlockedUntil ?? 0) > now;
  const timeLabel = (time: number) => new Date(time).toLocaleString("zh-CN", { hour12: false });
  const busy = ["checking", "downloading", "downloaded", "installing"].includes(update.phase);
  const canDownload = update.phase === "available" || update.phase === "paused";
  return (
    <>
      <div className="settings-card update-card">
        <div>
          <strong>软件更新</strong>
          <span>当前版本 {update.currentVersion}{update.availableVersion ? ` · 可用版本 ${update.availableVersion}` : ""} · 不允许降级安装</span>
        </div>
        <button
          disabled={!update.desktop || busy || (!canDownload && checkBlocked)}
          onClick={() => void (canDownload ? update.downloadAndInstall() : update.checkForUpdate())}
        >
          {canDownload ? <DownloadSimple /> : <ArrowClockwise />}
          {updateButtonLabel(update)}
        </button>
      </div>
      <div role="status" className={`update-message ${update.phase === "error" ? "is-error" : ""}`}>
        {update.message}
        {update.progress !== null && (update.phase === "downloading" || update.phase === "paused") && <progress aria-label="更新下载进度" max="100" value={update.progress} />}
      </div>
      {update.desktop && <dl className="update-check-meta" aria-label="更新检查记录">
        <div><dt>最近尝试</dt><dd>{update.lastAttemptAt ? timeLabel(update.lastAttemptAt) : "尚未检查"}</dd></div>
        {update.lastCheckResult && <div><dt>上次结果</dt><dd>{update.lastCheckResult === "error" ? "检查失败" : update.lastCheckResult === "available" ? "发现新版本" : "当时已是最新版本"}</dd></div>}
        {update.lastCheckedAt && <div><dt>最近成功</dt><dd>{timeLabel(update.lastCheckedAt)}</dd></div>}
        {checkBlocked && update.checkBlockedUntil && <div><dt>{(update.retryAt ?? 0) >= update.checkBlockedUntil ? "限流重试时间" : "可再次检查"}</dt><dd><time dateTime={new Date(update.checkBlockedUntil).toISOString()}>{timeLabel(update.checkBlockedUntil)}</time></dd></div>}
      </dl>}
      {update.componentStatus && <div className={`update-component-state ${update.componentStatus.matches ? "is-matched" : "is-error"}`}>
        {update.componentStatus.message}
      </div>}
      {update.recovery && <div className={`update-recovery ${update.recovery.state === "failed" ? "is-error" : ""}`}>
        <div>
          <strong>{update.recovery.state === "failed" ? `版本 ${update.recovery.version} 安装失败` : `版本 ${update.recovery.version} 安装已取消`}</strong>
          <span>{update.recovery.reason}</span>
          <small title={update.recovery.installerDirectory}>安装包保留在 TodoList 专属临时目录，可重试或手动清理。</small>
        </div>
        <div className="update-recovery-actions">
          <button onClick={() => void update.retryRetainedUpdate()} disabled={busy}><ArrowClockwise />重试</button>
          <button onClick={() => void update.openRetainedUpdateLocation()}><FolderOpen />打开位置</button>
          <button className="danger-text" onClick={() => void update.discardRetainedUpdate()} disabled={busy}><Trash />清理</button>
        </div>
      </div>}
    </>
  );
}
