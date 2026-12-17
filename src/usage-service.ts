import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConfigManager } from './config';
import type { OcgaClient } from './ocga/client';
import {
  cloneTodayUsage,
  parseUsageQuota,
  UsageStore,
  type CompleteRequestResult,
  type RefreshScope,
  type StartRequestOptions,
  type TodayUsage,
  type UsageDayHistory,
  type UsageQuota,
  type UsageRecorder,
  type UsageRequestRecord,
  type UsageRequestUpdate,
  type UsageTerminalStatus,
} from './usages';

export type QuotaStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface QuotaState {
  readonly status: QuotaStatus;
  readonly quota?: UsageQuota;
  readonly error?: string;
  readonly fetchedAt?: number;
}

export interface RefreshQuotaOptions {
  readonly force?: boolean;
}

export interface UsageServiceOptions {
  /** `context.globalStorageUri.fsPath` — shared by all VS Code windows. */
  readonly storagePath: string;
  readonly legacyState?: vscode.Memento;
}

const MIN_QUOTA_REFRESH_MS = 15_000;
const QUOTA_POLL_INTERVAL_MS = 60_000;
const LIVE_UPDATE_INTERVAL_MS = 16;
const EXTERNAL_SYNC_DEBOUNCE_MS = 16;
const EXTERNAL_POLL_INTERVAL_MS = 500;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cloneQuotaState(state: QuotaState): QuotaState {
  return { ...state, ...(state.quota ? { quota: { ...state.quota } } : {}) };
}

/**
 * Tracks local token usage shared across VS Code windows and the current API
 * key's remaining quota. Usage records are appended to per-day files under the
 * extension's global storage directory (shared by every window for this user)
 * and external changes are picked up through file watchers plus polling. Quota
 * is fetched from OCGA `GET /v1/usage` and kept in memory.
 */
export class UsageService implements UsageRecorder, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  private readonly store: UsageStore;
  private readonly watchers: fs.FSWatcher[] = [];
  private quotaState: QuotaState = { status: 'idle' };
  private quotaVersion = 0;
  private inFlight?: Promise<void>;
  private lastQuotaAttempt = 0;
  private liveTimer?: ReturnType<typeof setTimeout>;
  private lastLiveFireAt = 0;
  private externalSyncTimer?: ReturnType<typeof setTimeout>;
  private pendingSyncScope?: RefreshScope;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly externalTimer: ReturnType<typeof setInterval>;
  private disposed = false;

  constructor(
    private readonly config: ConfigManager,
    private readonly client: OcgaClient,
    options: UsageServiceOptions,
  ) {
    this.store = new UsageStore({
      directory: path.join(options.storagePath, 'usage'),
      ...(options.legacyState ? { legacyState: options.legacyState } : {}),
    });
    this.timer = setInterval(() => {
      void this.refreshQuota();
    }, QUOTA_POLL_INTERVAL_MS);
    (this.timer as { unref?: () => void }).unref?.();
    this.externalTimer = setInterval(() => {
      this.syncExternalChanges('all');
    }, EXTERNAL_POLL_INTERVAL_MS);
    (this.externalTimer as { unref?: () => void }).unref?.();
    // Separate watches so a streaming window's active-snapshot writes only
    // trigger a cheap active-directory rescan, not a full days-directory scan.
    this.watchDirectory(this.store.getDaysDirectory(), 'days');
    this.watchDirectory(this.store.getActiveDirectory(), 'active');
  }

  getToday(): TodayUsage {
    return cloneTodayUsage(this.store.getToday());
  }

  getRecords(date?: string): UsageRequestRecord[] {
    return this.store.getRecords(date);
  }

  getDates(): string[] {
    return this.store.getDates();
  }

  getDayHistory(date: string): UsageDayHistory {
    return this.store.getDayHistory(date);
  }

  getOverview(selectedDate?: string): ReturnType<UsageStore['getOverview']> {
    return this.store.getOverview(selectedDate);
  }

  getQuotaState(): QuotaState {
    return cloneQuotaState(this.quotaState);
  }

  startRequest(model: string, options?: StartRequestOptions): string {
    const id = this.store.startRequest(model, options);
    this.clearPendingLive();
    this.emitter.fire();
    return id;
  }

  updateRequest(id: string, update: UsageRequestUpdate): void {
    this.store.updateRequest(id, update);
    this.scheduleLiveChange();
  }

  completeRequest(id: string, result?: CompleteRequestResult): void {
    this.store.completeRequest(id, result);
    this.clearPendingLive();
    this.emitter.fire();
    void this.refreshQuota();
  }

  failRequest(id: string, status: UsageTerminalStatus, error?: string): void {
    this.store.failRequest(id, status, error);
    this.clearPendingLive();
    this.emitter.fire();
  }

  resetQuota(): void {
    this.quotaVersion += 1;
    this.lastQuotaAttempt = 0;
    // Drop the in-flight handle so a forced refresh after changing config or the
    // API key starts a fresh request instead of joining the invalidated one.
    this.inFlight = undefined;
    this.quotaState = { status: 'idle' };
    this.emitter.fire();
  }

  async refreshQuota(options: RefreshQuotaOptions = {}): Promise<void> {
    if (this.inFlight) {
      return this.inFlight;
    }
    if (!options.force && Date.now() - this.lastQuotaAttempt < MIN_QUOTA_REFRESH_MS) {
      return;
    }

    this.lastQuotaAttempt = Date.now();
    const promise = this.doRefreshQuota();
    this.inFlight = promise;
    try {
      await promise;
    } finally {
      if (this.inFlight === promise) {
        this.inFlight = undefined;
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    clearInterval(this.timer);
    clearInterval(this.externalTimer);
    this.clearPendingLive();
    if (this.externalSyncTimer) {
      clearTimeout(this.externalSyncTimer);
      this.externalSyncTimer = undefined;
    }
    for (const watcher of this.watchers.splice(0)) {
      try {
        watcher.close();
      } catch {
        // Ignore watcher close failures.
      }
    }
    this.store.dispose();
    this.emitter.dispose();
  }

  private watchDirectory(directory: string, scope: 'days' | 'active'): void {
    try {
      const watcher = fs.watch(directory, { persistent: false }, (_event, filename) => {
        if (scope === 'active' && this.store.isOwnActiveEvent(filename)) {
          // Ignore our own streaming snapshot writes and temp-file renames.
          return;
        }
        this.scheduleExternalSync(scope);
      });
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {
          // Ignore watcher close failures.
        }
      });
      this.watchers.push(watcher);
    } catch {
      // Polling below still keeps windows in sync when watching is unavailable.
    }
  }

  private scheduleExternalSync(scope: RefreshScope): void {
    if (this.disposed) {
      return;
    }
    if (this.externalSyncTimer) {
      if (this.pendingSyncScope && this.pendingSyncScope !== scope) {
        this.pendingSyncScope = 'all';
      }
      return;
    }
    this.pendingSyncScope = scope;
    this.externalSyncTimer = setTimeout(() => {
      this.externalSyncTimer = undefined;
      const pending = this.pendingSyncScope ?? 'all';
      this.pendingSyncScope = undefined;
      this.syncExternalChanges(pending);
    }, EXTERNAL_SYNC_DEBOUNCE_MS);
    (this.externalSyncTimer as { unref?: () => void }).unref?.();
  }

  private syncExternalChanges(scope: RefreshScope = 'all'): void {
    if (this.disposed) {
      return;
    }
    if (this.store.refreshFromDisk(scope)) {
      this.emitter.fire();
    }
  }

  private scheduleLiveChange(): void {
    if (this.disposed || this.liveTimer) {
      return;
    }
    const nowMs = Date.now();
    const elapsed = nowMs - this.lastLiveFireAt;
    if (elapsed >= LIVE_UPDATE_INTERVAL_MS) {
      this.lastLiveFireAt = nowMs;
      this.emitter.fire();
      return;
    }
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined;
      this.lastLiveFireAt = Date.now();
      this.emitter.fire();
    }, LIVE_UPDATE_INTERVAL_MS - elapsed);
    (this.liveTimer as { unref?: () => void }).unref?.();
  }

  private clearPendingLive(): void {
    if (this.liveTimer) {
      clearTimeout(this.liveTimer);
      this.liveTimer = undefined;
    }
  }

  private async doRefreshQuota(): Promise<void> {
    const version = this.quotaVersion;
    const settings = this.config.getSettings();
    const apiKey = await this.config.getApiKey();
    if (version !== this.quotaVersion) {
      return;
    }

    if (!settings.baseUrl || !apiKey) {
      this.setQuotaState({ status: 'idle' });
      return;
    }

    this.setQuotaState({
      ...this.quotaState,
      status: 'loading',
      error: undefined,
    });

    try {
      const raw = await this.client.fetchUsageJson(settings.baseUrl, apiKey);
      if (version !== this.quotaVersion) {
        return;
      }
      const quota = parseUsageQuota(raw);
      this.setQuotaState({ status: 'ready', quota, fetchedAt: Date.now() });
    } catch (error) {
      if (version !== this.quotaVersion) {
        return;
      }
      this.setQuotaState({
        status: 'error',
        ...(this.quotaState.quota ? { quota: this.quotaState.quota } : {}),
        ...(this.quotaState.fetchedAt !== undefined ? { fetchedAt: this.quotaState.fetchedAt } : {}),
        error: messageOf(error),
      });
    }
  }

  private setQuotaState(next: QuotaState): void {
    this.quotaState = next;
    this.emitter.fire();
  }
}
