import type { Memento } from 'vscode';
import { OcgaParseError } from './ocga/errors';

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly reasoningTokens?: number;
  readonly cacheHitTokens?: number;
  readonly totalTokens: number;
}

export interface ModelUsage {
  readonly model: string;
  readonly requests: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheHitTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly estimatedRequests: number;
}

export interface TodayUsage {
  readonly date: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheHitTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly requests: number;
  readonly estimatedRequests: number;
  readonly models: readonly ModelUsage[];
}

export interface UsageQuota {
  readonly keyId?: string;
  readonly keyName?: string;
  readonly usedTokens: number;
  readonly limitTokens: number | null;
  readonly remainingTokens: number | null;
  readonly remainingPercent?: number;
  readonly unlimited: boolean;
  readonly windowStart: number | null;
  readonly resetsAt: number | null;
  readonly secondsUntilReset: number | null;
  readonly sampledAt: number | null;
}

export type UsageRequestStatus = 'streaming' | 'completed' | 'failed' | 'cancelled';

export type UsageTerminalStatus = Exclude<UsageRequestStatus, 'streaming'>;

export interface UsageRequestRecord {
  readonly id: string;
  readonly model: string;
  readonly startedAt: number;
  readonly firstChunkAt?: number;
  readonly finishedAt?: number;
  readonly status: UsageRequestStatus;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheHitTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly estimated: boolean;
  readonly ttftMs?: number;
  readonly durationMs?: number;
  readonly outputSpeed?: number;
  readonly error?: string;
}

export interface StartRequestOptions {
  readonly promptTokensEstimate?: number;
}

export interface UsageRequestUpdate {
  readonly firstChunk?: boolean;
  readonly completionTokens?: number;
  readonly reasoningTokens?: number;
}

export interface CompleteRequestResult {
  readonly usage: TokenUsage;
  readonly estimated: boolean;
}

/**
 * Records one model request from its start through streaming updates to its
 * terminal state. Implementations may be the synchronous store or the
 * service that also emits UI events and refreshes quota.
 */
export interface UsageRecorder {
  startRequest(model: string, options?: StartRequestOptions): string;
  updateRequest(id: string, update: UsageRequestUpdate): void;
  completeRequest(id: string, result?: CompleteRequestResult): void;
  failRequest(id: string, status: UsageTerminalStatus, error?: string): void;
}

type AnyRecord = Record<string, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === 'object' && value !== null;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function nonNegativeFloat(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function recordNumber(record: AnyRecord | undefined, key: string): number | undefined {
  return record ? finiteNumber(record[key]) : undefined;
}

export function parseTokenUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }

  const promptDetails = isRecord(raw.prompt_tokens_details)
    ? raw.prompt_tokens_details
    : isRecord(raw.input_tokens_details)
      ? raw.input_tokens_details
      : undefined;
  const completionDetails = isRecord(raw.completion_tokens_details)
    ? raw.completion_tokens_details
    : isRecord(raw.output_tokens_details)
      ? raw.output_tokens_details
      : undefined;

  const promptTokens =
    nonNegativeNumber(raw.prompt_tokens) ?? nonNegativeNumber(raw.input_tokens);
  const completionTokens =
    nonNegativeNumber(raw.completion_tokens) ?? nonNegativeNumber(raw.output_tokens);
  const explicitTotal = nonNegativeNumber(raw.total_tokens);

  if (promptTokens === undefined && completionTokens === undefined && explicitTotal === undefined) {
    return undefined;
  }

  const resolvedPrompt = Math.round(promptTokens ?? 0);
  const resolvedCompletion = Math.round(completionTokens ?? 0);
  const totalTokens =
    explicitTotal !== undefined ? Math.round(explicitTotal) : resolvedPrompt + resolvedCompletion;

  const cacheHit =
    nonNegativeNumber(raw.prompt_cache_hit_tokens) ??
    nonNegativeNumber(recordNumber(promptDetails, 'cached_tokens'));
  const reasoning =
    nonNegativeNumber(recordNumber(completionDetails, 'reasoning_tokens')) ??
    nonNegativeNumber(raw.reasoning_tokens);

  return {
    promptTokens: resolvedPrompt,
    completionTokens: resolvedCompletion,
    totalTokens,
    ...(cacheHit !== undefined ? { cacheHitTokens: Math.round(cacheHit) } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: Math.round(reasoning) } : {}),
  };
}

/**
 * Merges partial usage payloads spread across multiple SSE chunks. OCGA can
 * forward chunks where only some usage fields are present; null/undefined
 * fields must not wipe values already collected.
 */
export function mergeUsagePayload(current: unknown, next: unknown): unknown {
  if (!isRecord(next)) {
    return current;
  }
  if (!isRecord(current)) {
    return next;
  }

  const merged: AnyRecord = { ...current };
  for (const [key, value] of Object.entries(next)) {
    if (value === null || value === undefined) {
      if (!(key in merged)) {
        merged[key] = value;
      }
      continue;
    }
    const previous = merged[key];
    merged[key] = isRecord(value) && isRecord(previous) ? mergeUsagePayload(previous, value) : value;
  }
  return merged;
}

export function parseUsageQuota(raw: unknown): UsageQuota {
  if (!isRecord(raw) || !isRecord(raw.daily)) {
    throw new OcgaParseError('OCGA /v1/usage 返回格式异常：缺少 daily 对象');
  }

  const daily = raw.daily;
  const usedTokens = nonNegativeNumber(daily.usedTokens);
  if (usedTokens === undefined) {
    throw new OcgaParseError('OCGA /v1/usage 返回格式异常：daily.usedTokens 无效');
  }

  const limitRaw = daily.limitTokens;
  const limitTokens =
    typeof limitRaw === 'number' && Number.isFinite(limitRaw) && limitRaw >= 0 ? limitRaw : null;
  const remainingRaw = daily.remainingTokens;
  const remainingTokens =
    typeof remainingRaw === 'number' && Number.isFinite(remainingRaw) && remainingRaw >= 0
      ? remainingRaw
      : null;
  const unlimited = daily.unlimited === true || limitTokens === null;

  let remainingPercent = nonNegativeFloat(daily.remainingPercent);
  if (remainingPercent === undefined) {
    if (unlimited) {
      remainingPercent = 100;
    } else if (limitTokens !== null && limitTokens > 0 && remainingTokens !== null) {
      remainingPercent = (remainingTokens / limitTokens) * 100;
    }
  }
  if (remainingPercent !== undefined) {
    remainingPercent = Math.min(100, Math.max(0, remainingPercent));
  }

  const key = isRecord(raw.key) ? raw.key : undefined;
  const keyId = key && typeof key.id === 'string' && key.id.trim() ? key.id.trim() : undefined;
  const keyName =
    key && typeof key.name === 'string' && key.name.trim() ? key.name.trim() : undefined;

  return {
    ...(keyId ? { keyId } : {}),
    ...(keyName ? { keyName } : {}),
    usedTokens: Math.round(usedTokens),
    limitTokens,
    remainingTokens: remainingTokens === null ? null : Math.round(remainingTokens),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    unlimited,
    windowStart: finiteNumber(daily.windowStart) ?? null,
    resetsAt: finiteNumber(daily.resetsAt) ?? null,
    secondsUntilReset: finiteNumber(daily.secondsUntilReset) ?? null,
    sampledAt: finiteNumber(raw.sampledAt) ?? null,
  };
}

export function isQuotaLimited(quota: UsageQuota | undefined): boolean {
  return (
    quota !== undefined &&
    !quota.unlimited &&
    typeof quota.remainingPercent === 'number' &&
    quota.limitTokens !== null
  );
}

export function localDateString(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function emptyModelUsage(model: string): ModelUsage {
  return {
    model,
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheHitTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    estimatedRequests: 0,
  };
}

function emptyToday(date: string): TodayUsage {
  return {
    date,
    promptTokens: 0,
    completionTokens: 0,
    cacheHitTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    requests: 0,
    estimatedRequests: 0,
    models: [],
  };
}

function numericField(record: AnyRecord, key: string): number {
  return Math.max(0, Math.round(nonNegativeNumber(record[key]) ?? 0));
}

function restoreModelUsage(value: unknown): ModelUsage | undefined {
  if (!isRecord(value) || typeof value.model !== 'string' || !value.model) {
    return undefined;
  }
  return {
    model: value.model,
    requests: numericField(value, 'requests'),
    promptTokens: numericField(value, 'promptTokens'),
    completionTokens: numericField(value, 'completionTokens'),
    cacheHitTokens: numericField(value, 'cacheHitTokens'),
    reasoningTokens: numericField(value, 'reasoningTokens'),
    totalTokens: numericField(value, 'totalTokens'),
    estimatedRequests: numericField(value, 'estimatedRequests'),
  };
}

export function cloneTodayUsage(usage: TodayUsage): TodayUsage {
  return {
    ...usage,
    models: usage.models.map((model) => ({ ...model })),
  };
}

function restoreTodayUsage(raw: unknown, date: string): TodayUsage {
  if (!isRecord(raw) || raw.date !== date) {
    return emptyToday(date);
  }
  const models = Array.isArray(raw.models)
    ? raw.models
        .map(restoreModelUsage)
        .filter((model): model is ModelUsage => model !== undefined)
    : [];
  return {
    date,
    promptTokens: numericField(raw, 'promptTokens'),
    completionTokens: numericField(raw, 'completionTokens'),
    cacheHitTokens: numericField(raw, 'cacheHitTokens'),
    reasoningTokens: numericField(raw, 'reasoningTokens'),
    totalTokens: numericField(raw, 'totalTokens'),
    requests: numericField(raw, 'requests'),
    estimatedRequests: numericField(raw, 'estimatedRequests'),
    models,
  };
}

const TODAY_USAGE_KEY = 'ocga.usages.today.v1';
const RECORDS_STATE_KEY = 'ocga.usages.records.v1';
const MAX_STORED_REQUEST_RECORDS = 500;

function cloneRequestRecord(record: UsageRequestRecord): UsageRequestRecord {
  return { ...record };
}

function withTiming(record: UsageRequestRecord, nowMs: number): UsageRequestRecord {
  const firstChunkAt = record.firstChunkAt;
  const end = record.finishedAt ?? nowMs;
  const ttftMs =
    firstChunkAt !== undefined ? Math.max(0, firstChunkAt - record.startedAt) : undefined;
  const hasTiming = firstChunkAt !== undefined || record.finishedAt !== undefined;
  const durationMs = hasTiming
    ? Math.max(0, end - (firstChunkAt ?? record.startedAt))
    : undefined;
  const outputSpeed =
    durationMs !== undefined && durationMs > 0 && record.completionTokens > 0
      ? record.completionTokens / (durationMs / 1000)
      : undefined;

  return {
    id: record.id,
    model: record.model,
    startedAt: record.startedAt,
    ...(firstChunkAt !== undefined ? { firstChunkAt } : {}),
    ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
    status: record.status,
    promptTokens: record.promptTokens,
    completionTokens: record.completionTokens,
    cacheHitTokens: record.cacheHitTokens,
    reasoningTokens: record.reasoningTokens,
    totalTokens: record.totalTokens,
    estimated: record.estimated,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outputSpeed !== undefined ? { outputSpeed } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}

function restoreRequestRecord(value: unknown): UsageRequestRecord | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id) {
    return undefined;
  }
  if (typeof value.model !== 'string' || !value.model) {
    return undefined;
  }
  const status = value.status;
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') {
    return undefined;
  }
  const startedAt = finiteNumber(value.startedAt);
  if (startedAt === undefined) {
    return undefined;
  }
  const firstChunkAt = finiteNumber(value.firstChunkAt);
  const finishedAt = finiteNumber(value.finishedAt);
  const ttftMs = nonNegativeNumber(value.ttftMs);
  const durationMs = nonNegativeNumber(value.durationMs);
  const outputSpeed = nonNegativeNumber(value.outputSpeed);
  const error =
    typeof value.error === 'string' && value.error.trim()
      ? value.error.trim().slice(0, 500)
      : undefined;

  return {
    id: value.id,
    model: value.model,
    startedAt: Math.max(0, startedAt),
    ...(firstChunkAt !== undefined ? { firstChunkAt: Math.max(0, firstChunkAt) } : {}),
    ...(finishedAt !== undefined ? { finishedAt: Math.max(0, finishedAt) } : {}),
    status,
    promptTokens: numericField(value, 'promptTokens'),
    completionTokens: numericField(value, 'completionTokens'),
    cacheHitTokens: numericField(value, 'cacheHitTokens'),
    reasoningTokens: numericField(value, 'reasoningTokens'),
    totalTokens: numericField(value, 'totalTokens'),
    estimated: value.estimated === true,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outputSpeed !== undefined ? { outputSpeed } : {}),
    ...(error ? { error } : {}),
  };
}

function restoreRequestRecords(raw: unknown, date: string): UsageRequestRecord[] {
  if (!isRecord(raw) || raw.date !== date || !Array.isArray(raw.records)) {
    return [];
  }
  return raw.records
    .map(restoreRequestRecord)
    .filter((record): record is UsageRequestRecord => record !== undefined)
    .slice(0, MAX_STORED_REQUEST_RECORDS);
}

export class UsageStore implements UsageRecorder {
  private today: TodayUsage;
  private records: UsageRequestRecord[];
  private readonly live = new Map<string, UsageRequestRecord>();
  private requestSeq = 0;

  constructor(
    private readonly state: Memento,
    private readonly now: () => Date = () => new Date(),
  ) {
    const todayDate = localDateString(now());
    this.today = restoreTodayUsage(state.get<unknown>(TODAY_USAGE_KEY), todayDate);
    this.records = restoreRequestRecords(state.get<unknown>(RECORDS_STATE_KEY), todayDate);
  }

  getToday(): TodayUsage {
    this.ensureToday();
    return cloneTodayUsage(this.today);
  }

  /**
   * Returns today's request records newest first, including requests that are
   * still streaming (derived timing freshly computed on read).
   */
  getRecords(): UsageRequestRecord[] {
    this.ensureToday();
    const nowMs = this.now().getTime();
    const live = [...this.live.values()].map((record) =>
      cloneRequestRecord(withTiming(record, nowMs)),
    );
    const all = [...live, ...this.records.map(cloneRequestRecord)];
    return all.sort((a, b) => b.startedAt - a.startedAt);
  }

  startRequest(model: string, options: StartRequestOptions = {}): string {
    this.ensureToday();
    const startedAt = this.now().getTime();
    const promptTokens = Math.max(0, Math.round(options.promptTokensEstimate ?? 0));
    const id = `req_${startedAt.toString(36)}_${(++this.requestSeq).toString(36)}`;
    const record: UsageRequestRecord = {
      id,
      model,
      startedAt,
      status: 'streaming',
      promptTokens,
      completionTokens: 0,
      cacheHitTokens: 0,
      reasoningTokens: 0,
      totalTokens: promptTokens,
      estimated: true,
    };
    this.live.set(id, record);
    return id;
  }

  updateRequest(id: string, update: UsageRequestUpdate): void {
    const current = this.live.get(id);
    if (!current) {
      return;
    }
    const nowMs = this.now().getTime();
    let next: UsageRequestRecord = current;
    if (update.firstChunk && next.firstChunkAt === undefined) {
      next = { ...next, firstChunkAt: nowMs };
    }
    if (
      typeof update.completionTokens === 'number' &&
      Number.isFinite(update.completionTokens)
    ) {
      const completionTokens = Math.max(0, Math.round(update.completionTokens));
      next = { ...next, completionTokens, totalTokens: next.promptTokens + completionTokens };
    }
    if (
      typeof update.reasoningTokens === 'number' &&
      Number.isFinite(update.reasoningTokens)
    ) {
      next = { ...next, reasoningTokens: Math.max(0, Math.round(update.reasoningTokens)) };
    }
    if (next === current) {
      return;
    }
    this.live.set(id, withTiming(next, nowMs));
  }

  completeRequest(id: string, result?: CompleteRequestResult): void {
    this.ensureToday();
    const current = this.live.get(id);
    if (!current) {
      return;
    }
    this.live.delete(id);
    const finishedAt = this.now().getTime();
    const usage = result?.usage;
    const promptTokens = usage
      ? Math.max(0, Math.round(usage.promptTokens))
      : current.promptTokens;
    const completionTokens = usage
      ? Math.max(0, Math.round(usage.completionTokens))
      : current.completionTokens;
    const cacheHitTokens = usage
      ? Math.max(0, Math.round(usage.cacheHitTokens ?? 0))
      : current.cacheHitTokens;
    const reasoningTokens = usage
      ? Math.max(0, Math.round(usage.reasoningTokens ?? 0))
      : current.reasoningTokens;
    const totalTokens = usage
      ? Math.max(0, Math.round(usage.totalTokens))
      : promptTokens + completionTokens;
    const estimated = result ? result.estimated : true;

    const finalized = withTiming(
      {
        ...current,
        status: 'completed',
        finishedAt,
        promptTokens,
        completionTokens,
        cacheHitTokens,
        reasoningTokens,
        totalTokens,
        estimated,
      },
      finishedAt,
    );

    this.appendRecord(finalized);
    this.applyUsage(
      current.model,
      { promptTokens, completionTokens, cacheHitTokens, reasoningTokens, totalTokens },
      estimated,
    );
    this.persist();
  }

  failRequest(id: string, status: UsageTerminalStatus, error?: string): void {
    this.ensureToday();
    const current = this.live.get(id);
    if (!current) {
      return;
    }
    this.live.delete(id);
    const finishedAt = this.now().getTime();
    const finalized = withTiming(
      {
        ...current,
        status,
        finishedAt,
        ...(error ? { error: error.slice(0, 500) } : {}),
      },
      finishedAt,
    );
    this.appendRecord(finalized);
    this.persistRecords();
  }

  /**
   * Aggregates a completed request without adding a detailed record. Kept for
   * direct aggregation use and tests.
   */
  recordUsage(model: string, usage: TokenUsage, estimated = false): void {
    this.ensureToday();
    this.applyUsage(model, usage, estimated);
    void this.state.update(TODAY_USAGE_KEY, this.today);
  }

  private applyUsage(model: string, usage: TokenUsage, estimated: boolean): void {
    const promptTokens = Math.max(0, Math.round(usage.promptTokens));
    const completionTokens = Math.max(0, Math.round(usage.completionTokens));
    const cacheHitTokens = Math.max(0, Math.round(usage.cacheHitTokens ?? 0));
    const reasoningTokens = Math.max(0, Math.round(usage.reasoningTokens ?? 0));
    const totalTokens = Math.max(0, Math.round(usage.totalTokens));
    const estimatedCount = estimated ? 1 : 0;

    const index = this.today.models.findIndex((entry) => entry.model === model);
    const previous = index >= 0 ? this.today.models[index]! : emptyModelUsage(model);
    const nextModel: ModelUsage = {
      model,
      requests: previous.requests + 1,
      promptTokens: previous.promptTokens + promptTokens,
      completionTokens: previous.completionTokens + completionTokens,
      cacheHitTokens: previous.cacheHitTokens + cacheHitTokens,
      reasoningTokens: previous.reasoningTokens + reasoningTokens,
      totalTokens: previous.totalTokens + totalTokens,
      estimatedRequests: previous.estimatedRequests + estimatedCount,
    };

    const models = [...this.today.models];
    if (index >= 0) {
      models[index] = nextModel;
    } else {
      models.push(nextModel);
    }

    this.today = {
      date: this.today.date,
      promptTokens: this.today.promptTokens + promptTokens,
      completionTokens: this.today.completionTokens + completionTokens,
      cacheHitTokens: this.today.cacheHitTokens + cacheHitTokens,
      reasoningTokens: this.today.reasoningTokens + reasoningTokens,
      totalTokens: this.today.totalTokens + totalTokens,
      requests: this.today.requests + 1,
      estimatedRequests: this.today.estimatedRequests + estimatedCount,
      models,
    };
  }

  private appendRecord(record: UsageRequestRecord): void {
    this.records = [cloneRequestRecord(record), ...this.records].slice(
      0,
      MAX_STORED_REQUEST_RECORDS,
    );
  }

  private persist(): void {
    void this.state.update(TODAY_USAGE_KEY, this.today);
    this.persistRecords();
  }

  private persistRecords(): void {
    void this.state.update(RECORDS_STATE_KEY, {
      date: this.today.date,
      records: this.records,
    });
  }

  private ensureToday(): void {
    const date = localDateString(this.now());
    if (this.today.date !== date) {
      this.today = emptyToday(date);
      this.records = [];
      this.persist();
    }
  }
}

export function formatCompactTokenCount(value: number): string {
  const absolute = Math.abs(value);
  const format = (scaled: number): string => {
    const fixed = scaled.toFixed(1);
    return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed;
  };
  if (absolute >= 1_000_000_000) {
    return `${format(value / 1_000_000_000)}B`;
  }
  if (absolute >= 1_000_000) {
    return `${format(value / 1_000_000)}M`;
  }
  if (absolute >= 1_000) {
    return `${format(value / 1_000)}K`;
  }
  return String(Math.round(value));
}

export function formatFullTokenCount(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

export function formatQuotaPercent(value: number): string {
  if (!Number.isFinite(value)) {
    return '—';
  }
  const clamped = Math.min(100, Math.max(0, value));
  if (clamped >= 100) {
    return '100%';
  }
  if (clamped <= 0) {
    return '0%';
  }
  if (clamped < 0.01) {
    return '<0.01%';
  }
  const rounded = Math.round(clamped * 100) / 100;
  return `${rounded}%`;
}
