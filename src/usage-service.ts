import * as vscode from 'vscode';
import type { ConfigManager } from './config';
import type { OcgaClient } from './ocga/client';
import {
  cloneTodayUsage,
  parseUsageQuota,
  UsageStore,
  type CompleteRequestResult,
  type StartRequestOptions,
  type TodayUsage,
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

const MIN_QUOTA_REFRESH_MS = 15_000;
const QUOTA_POLL_INTERVAL_MS = 60_000;
const LIVE_UPDATE_INTERVAL_MS = 150;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cloneQuotaState(state: QuotaState): QuotaState {
  return { ...state, ...(state.quota ? { quota: { ...state.quota } } : {}) };
}

/**
 * Tracks today's local token usage and the current API key's remaining quota.
 * Quota is fetched from OCGA `GET /v1/usage` and kept in memory; usage stats
 * are persisted as a single "today" snapshot in globalState.
 */
export class UsageService implements UsageRecorder, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  private readonly store: UsageStore;
  private quotaState: QuotaState = { status: 'idle' };
  private quotaVersion = 0;
  private inFlight?: Promise<void>;
  private lastQuotaAttempt = 0;
  private liveTimer?: ReturnType<typeof setTimeout>;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly config: ConfigManager,
    private readonly client: OcgaClient,
    state: vscode.Memento,
  ) {
    this.store = new UsageStore(state);
    this.timer = setInterval(() => {
      void this.refreshQuota();
    }, QUOTA_POLL_INTERVAL_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  getToday(): TodayUsage {
    return cloneTodayUsage(this.store.getToday());
  }

  getRecords(): UsageRequestRecord[] {
    return this.store.getRecords();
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
    clearInterval(this.timer);
    this.clearPendingLive();
    this.emitter.dispose();
  }

  private scheduleLiveChange(): void {
    if (this.liveTimer) {
      return;
    }
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined;
      this.emitter.fire();
    }, LIVE_UPDATE_INTERVAL_MS);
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
