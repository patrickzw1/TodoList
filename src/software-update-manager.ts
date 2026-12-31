import { friendlyUpdateError, type UpdateFailureStage } from "./update-status.ts";

export type UpdatePhase = "idle" | "checking" | "available" | "paused" | "downloading" | "downloaded" | "installing" | "latest" | "error";
export type ComponentBuildStatus = { desktopBuild: string; mcpBuild?: string; matches: boolean; message: string };
export type UpdateRecovery = { attemptId: string; version: string; state: "failed" | "cancelled"; reason: string; installerDirectory: string; explorerOpened: boolean };
export type UpdateDownloadEvent =
  | { event: "Started"; data: { contentLength: number; resumedBytes?: number; restarted?: boolean } }
  | { event: "Retrying"; data: { attempt: number; resumedBytes: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished"; data?: Record<string, never> };

function isInterrupted(error: unknown): error is { kind: "interrupted"; downloaded: number; total: number } {
  return !!error && typeof error === "object" && "kind" in error && error.kind === "interrupted" &&
    "downloaded" in error && typeof error.downloaded === "number" && error.downloaded >= 0 &&
    "total" in error && typeof error.total === "number" && error.total > error.downloaded;
}

export interface ManagedSoftwareUpdate {
  version: string;
  resumeBytes?: number;
  size?: number;
  download(onEvent: (event: UpdateDownloadEvent) => void): Promise<void>;
  install(): Promise<void>;
  close(): Promise<void>;
}

export type UpdateCheckStatus = {
  lastAttemptAt: number | null;
  /** Most recent successful check, retained when a later attempt fails. */
  lastCheckedAt: number | null;
  nextAutomaticCheckAt: number | null;
  nextManualCheckAt: number | null;
  retryAt: number | null;
  lastResult: "latest" | "available" | "error" | null;
  message: string | null;
};

export type SoftwareUpdateCheckResult = {
  update: ManagedSoftwareUpdate | null;
  status: UpdateCheckStatus;
  checked: boolean;
};

export interface SoftwareUpdateRuntime {
  desktop: boolean;
  buildVersion: string;
  now?: () => number;
  getCurrentVersion?: () => Promise<string>;
  check?: (automatic: boolean) => Promise<SoftwareUpdateCheckResult>;
  getComponentStatus?: () => Promise<ComponentBuildStatus | null>;
  getRecovery?: () => Promise<UpdateRecovery | null>;
  retryRecovery?: (attemptId: string) => Promise<void>;
  discardRecovery?: (attemptId: string) => Promise<void>;
  openRecoveryLocation?: (attemptId: string) => Promise<void>;
  relaunch?: () => Promise<void>;
}

export interface SoftwareUpdateSnapshot {
  desktop: boolean;
  currentVersion: string;
  availableVersion: string | null;
  phase: UpdatePhase;
  message: string;
  progress: number | null;
  componentStatus: ComponentBuildStatus | null;
  recovery: UpdateRecovery | null;
  lastAttemptAt: number | null;
  lastCheckedAt: number | null;
  nextAutomaticCheckAt: number | null;
  nextManualCheckAt: number | null;
  retryAt: number | null;
  checkBlockedUntil: number | null;
  lastCheckResult: UpdateCheckStatus["lastResult"];
}

export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function createSoftwareUpdateManager(runtime: SoftwareUpdateRuntime) {
  const listeners = new Set<(snapshot: SoftwareUpdateSnapshot) => void>();
  const now = runtime.now ?? Date.now;
  let disposed = false;
  let initialized = false;
  let checkInFlight: Promise<void> | null = null;
  let componentCheck: Promise<void> | null = null;
  let availableUpdate: ManagedSoftwareUpdate | null = null;
  let snapshot: SoftwareUpdateSnapshot = {
    desktop: runtime.desktop,
    currentVersion: runtime.buildVersion,
    availableVersion: null,
    phase: "idle",
    message: runtime.desktop ? "TodoList 会在后台定期检查更新，也可随时手动检查。" : "网页预览不访问桌面更新源。",
    progress: null,
    componentStatus: null,
    recovery: null,
    lastAttemptAt: null,
    lastCheckedAt: null,
    nextAutomaticCheckAt: null,
    nextManualCheckAt: null,
    retryAt: null,
    checkBlockedUntil: null,
    lastCheckResult: null,
  };

  const publish = (patch: Partial<SoftwareUpdateSnapshot>) => {
    if (disposed) return;
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener(snapshot);
  };

  const closeAvailableUpdate = async () => {
    const previous = availableUpdate;
    availableUpdate = null;
    if (previous) await previous.close();
  };

  const showFailure = (error: unknown, stage: UpdateFailureStage) => {
    publish({ phase: "error", message: friendlyUpdateError(error, stage), progress: null, availableVersion: null });
  };

  const showPaused = (version: string, downloaded: number, total: number) => {
    const progress = downloaded ? Math.floor(100 * downloaded / total) : null;
    const message = progress === null ? "暂时无法连接更新服务器，请检查网络后重试。" :
      progress === 100 ? "更新包已下载，继续后将验证签名并安装。" :
        `已保留 ${progress || "不足 1"}% 的下载进度，网络恢复后可继续下载并重启。`;
    publish({ phase: "paused", availableVersion: version, progress, message });
  };

  const runCheck = (automatic: boolean) => {
    if (!runtime.desktop || disposed || !runtime.check) return Promise.resolve();
    if (checkInFlight) return checkInFlight;
    if (["downloading", "downloaded", "installing"].includes(snapshot.phase)) return Promise.resolve();
    const blockedUntil = Math.max(snapshot.retryAt ?? 0,
      (automatic ? snapshot.nextAutomaticCheckAt : snapshot.nextManualCheckAt) ?? 0);
    if (now() < blockedUntil) return Promise.resolve();
    const operation = (async () => {
      publish({ phase: "checking", message: "正在安全检查更新……", progress: null, availableVersion: null });
      try {
        await closeAvailableUpdate();
        const { update, status, checked } = await runtime.check!(automatic);
        if (disposed) {
          if (update) await update.close();
          return;
        }
        publish({
          lastAttemptAt: status.lastAttemptAt, lastCheckedAt: status.lastCheckedAt,
          nextAutomaticCheckAt: status.nextAutomaticCheckAt, nextManualCheckAt: status.nextManualCheckAt,
          retryAt: status.retryAt, lastCheckResult: status.lastResult,
          checkBlockedUntil: Math.max(status.retryAt ?? 0, status.nextManualCheckAt ?? 0) || null,
        });
        if (!checked || status.lastResult === "error") {
          if (update) await update.close();
          publish({
            phase: status.lastResult === "error" ? "error" : "idle", availableVersion: null,
            message: status.message ?? (status.lastResult === "available"
              ? "上次检查发现可用更新；可在检查间隔结束后重新确认版本。"
              : status.lastResult === "latest" ? "上次检查未发现新版本。" : "更新检查已有记录，请在检查间隔结束后重试。"),
          });
        } else if (update) {
          availableUpdate = update;
          if (update.resumeBytes && update.size) {
            showPaused(update.version, update.resumeBytes, update.size);
          } else {
            publish({ phase: "available", availableVersion: update.version, message: `发现新版本 ${update.version}，下载前不会启动安装。` });
          }
        } else {
          publish({ phase: "latest", availableVersion: null, message: "当前已经是最新版本。" });
        }
      } catch (error) {
        showFailure(error, "check");
      }
    })();
    checkInFlight = operation.finally(() => { checkInFlight = null; });
    return checkInFlight;
  };

  const checkForUpdate = () => runCheck(false);

  const checkIfStale = () => {
    return runCheck(true);
  };

  const initialize = async () => {
    if (initialized || disposed) return;
    initialized = true;
    if (!runtime.desktop) return;
    const [version, recovery] = await Promise.all([
      runtime.getCurrentVersion?.().catch(() => runtime.buildVersion) ?? runtime.buildVersion,
      runtime.getRecovery?.().catch(() => null) ?? null,
    ]);
    publish({ currentVersion: version, recovery });
    await checkIfStale();
  };

  // Only the Settings card needs this check. It starts a separate MCP process.
  const loadComponentStatus = () => {
    if (disposed || !runtime.desktop || !runtime.getComponentStatus || snapshot.componentStatus) {
      return Promise.resolve();
    }
    if (!componentCheck) {
      componentCheck = runtime.getComponentStatus()
        .then((componentStatus) => { publish({ componentStatus }); })
        .catch(() => { /* A later visit to Settings can retry. */ })
        .finally(() => { componentCheck = null; });
    }
    return componentCheck;
  };

  const downloadAndInstall = async () => {
    const update = availableUpdate;
    if (!update || disposed || (snapshot.phase !== "available" && snapshot.phase !== "paused")) return false;
    let failureStage: UpdateFailureStage = "download";
    let downloaded = 0;
    let contentLength = 0;
    let active = true;
    publish({ phase: "downloading", message: "正在连接更新服务器……" });
    const onDownload = (event: UpdateDownloadEvent) => {
      if (!active || disposed || snapshot.phase !== "downloading") return;
      if (event.event === "Finished") {
        publish({ progress: 100 });
        return;
      }
      if (event.event === "Started") {
        contentLength = event.data.contentLength;
        downloaded = event.data.resumedBytes ?? 0;
        const message = event.data.restarted ? "更新包已变更或服务器不支持续传，正在重新下载……" :
          downloaded === contentLength ? "正在验证已下载的更新包……" :
          downloaded ? "正在继续下载更新……" : "正在下载更新，完成后将验证签名。";
        publish({ message, progress: Math.floor(100 * downloaded / contentLength) });
      } else if (event.event === "Retrying") {
        downloaded = event.data.resumedBytes;
        publish({ message: "连接中断，正在第 " + event.data.attempt + " 次重连……",
          progress: contentLength ? Math.floor(100 * downloaded / contentLength) : null });
      } else if (contentLength) {
        downloaded += event.data.chunkLength;
        const progress = Math.min(99, Math.floor(100 * downloaded / contentLength));
        if (progress !== snapshot.progress) publish({ progress });
      }
    };
    try {
      await update.download(onDownload);
      active = false;
      if (disposed || availableUpdate !== update) return false;
      publish({ phase: "downloaded", progress: 100, message: "下载完成且签名有效，正在启动安装程序……" });
      failureStage = "install";
      publish({ phase: "installing", message: "安装程序正在更新主程序与 MCP，成功后会重新打开 TodoList。请勿重复启动。" });
      await update.install();
      await runtime.relaunch?.();
      return true;
    } catch (error) {
      active = false;
      if (failureStage === "download" && isInterrupted(error)) {
        showPaused(update.version, error.downloaded, error.total);
      } else {
        showFailure(error, failureStage);
      }
      return false;
    }
  };

  const retryRetainedUpdate = async () => {
    const recovery = snapshot.recovery;
    if (!recovery || !runtime.retryRecovery || disposed) return;
    publish({ phase: "installing", message: "正在重新启动保留的安装程序；成功前不会宣称更新完成。" });
    try {
      await runtime.retryRecovery(recovery.attemptId);
    } catch (error) {
      showFailure(error, "install");
    }
  };

  const discardRetainedUpdate = async () => {
    const recovery = snapshot.recovery;
    if (!recovery || !runtime.discardRecovery || disposed) return;
    try {
      await runtime.discardRecovery(recovery.attemptId);
      publish({ recovery: null, message: "已清理这次未完成更新的专属缓存。" });
    } catch (error) {
      showFailure(error, "install");
    }
  };

  const openRetainedUpdateLocation = async () => {
    const recovery = snapshot.recovery;
    if (!recovery || !runtime.openRecoveryLocation || disposed) return;
    try {
      await runtime.openRecoveryLocation(recovery.attemptId);
    } catch (error) {
      showFailure(error, "install");
    }
  };

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    listeners.clear();
    await closeAvailableUpdate();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: (next: SoftwareUpdateSnapshot) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    initialize,
    loadComponentStatus,
    checkForUpdate,
    checkIfStale,
    downloadAndInstall,
    retryRetainedUpdate,
    discardRetainedUpdate,
    openRetainedUpdateLocation,
    dispose,
  };
}

export type SoftwareUpdateManager = ReturnType<typeof createSoftwareUpdateManager>;
