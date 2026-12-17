import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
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
  /** Reasoning effort level sent with the request (e.g. none/low/high/max). */
  readonly effort?: string;
  readonly ttftMs?: number;
  readonly durationMs?: number;
  readonly outputSpeed?: number;
  readonly error?: string;
}

export interface StartRequestOptions {
  readonly promptTokensEstimate?: number;
  readonly effort?: string;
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

const LEGACY_TODAY_USAGE_KEY = 'ocga.usages.today.v1';
const LEGACY_RECORDS_STATE_KEY = 'ocga.usages.records.v1';
const LEGACY_HISTORY_STATE_KEY = 'ocga.usages.history.v1';
const DAY_STATE_PREFIX = 'ocga.usages.day.v1.';
const DAY_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const MAX_STORED_REQUEST_RECORDS = 500;
const MAX_HISTORY_DAYS = 60;
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ACTIVE_FLUSH_MS = 16;
const ACTIVE_HEARTBEAT_MS = 30_000;
const ACTIVE_STALE_MS = 120_000;
const ACTIVE_FILE_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;
/**
 * Read APIs auto-scan the shared files at most this often. Streaming updates
 * fire every ~16ms; without a throttle each tick would trigger a full
 * readdir/stat scan of the days and active directories on the extension host.
 * External changes are pushed in by UsageService file watchers / polling,
 * which call `refreshFromDisk()` directly.
 */
const AUTO_REFRESH_INTERVAL_MS = 500;

export type RefreshScope = 'all' | 'days' | 'active';

function cloneRequestRecord(record: UsageRequestRecord): UsageRequestRecord {
  return { ...record };
}

function withTiming(record: UsageRequestRecord, nowMs: number): UsageRequestRecord {
  const firstChunkAt = record.firstChunkAt;
  const end = record.finishedAt ?? nowMs;
  const ttftMs =
    firstChunkAt !== undefined ? Math.max(0, firstChunkAt - record.startedAt) : undefined;
  let durationMs: number | undefined;
  if (firstChunkAt !== undefined) {
    durationMs = Math.max(0, end - firstChunkAt);
  } else if (record.finishedAt !== undefined) {
    durationMs = Math.max(0, record.finishedAt - record.startedAt);
  } else if (record.status === 'streaming') {
    // While waiting for the first chunk, report elapsed wait time.
    durationMs = Math.max(0, nowMs - record.startedAt);
  }
  const outputSpeed =
    firstChunkAt !== undefined &&
    durationMs !== undefined &&
    durationMs > 0 &&
    record.completionTokens > 0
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
    ...(record.effort !== undefined ? { effort: record.effort } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outputSpeed !== undefined ? { outputSpeed } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}

function restoreTerminalRecord(value: unknown): UsageRequestRecord | undefined {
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
  const effort =
    typeof value.effort === 'string' && value.effort.trim()
      ? value.effort.trim().slice(0, 32)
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
    ...(effort ? { effort } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outputSpeed !== undefined ? { outputSpeed } : {}),
    ...(error ? { error } : {}),
  };
}

function restoreStreamingRecord(value: unknown): UsageRequestRecord | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id) {
    return undefined;
  }
  if (typeof value.model !== 'string' || !value.model) {
    return undefined;
  }
  if (value.status !== 'streaming') {
    return undefined;
  }
  const startedAt = finiteNumber(value.startedAt);
  if (startedAt === undefined) {
    return undefined;
  }
  const firstChunkAt = finiteNumber(value.firstChunkAt);
  const promptTokens = numericField(value, 'promptTokens');
  const completionTokens = numericField(value, 'completionTokens');
  const totalTokens = numericField(value, 'totalTokens') || promptTokens + completionTokens;
  const effort =
    typeof value.effort === 'string' && value.effort.trim()
      ? value.effort.trim().slice(0, 32)
      : undefined;
  return {
    id: value.id,
    model: value.model,
    startedAt: Math.max(0, startedAt),
    ...(firstChunkAt !== undefined ? { firstChunkAt: Math.max(0, firstChunkAt) } : {}),
    status: 'streaming',
    promptTokens,
    completionTokens,
    cacheHitTokens: numericField(value, 'cacheHitTokens'),
    reasoningTokens: numericField(value, 'reasoningTokens'),
    totalTokens,
    estimated: value.estimated !== false,
    ...(effort ? { effort } : {}),
  };
}

function restoreRequestRecords(raw: unknown, date: string): UsageRequestRecord[] {
  if (!isRecord(raw) || raw.date !== date || !Array.isArray(raw.records)) {
    return [];
  }
  return raw.records
    .map(restoreTerminalRecord)
    .filter((record): record is UsageRequestRecord => record !== undefined)
    .slice(0, MAX_STORED_REQUEST_RECORDS);
}

export interface UsageDayHistory {
  readonly date: string;
  readonly summary: TodayUsage;
  readonly records: readonly UsageRequestRecord[];
}

interface HistoryEntry {
  readonly summary: TodayUsage;
  readonly records: UsageRequestRecord[];
}

function restoreDayEntry(raw: unknown, date: string): HistoryEntry | undefined {
  if (!isRecord(raw) || raw.date !== date) {
    return undefined;
  }
  const summary = restoreTodayUsage(raw.summary, date);
  const records = Array.isArray(raw.records)
    ? raw.records
        .map(restoreTerminalRecord)
        .filter((record): record is UsageRequestRecord => record !== undefined)
        .slice(0, MAX_STORED_REQUEST_RECORDS)
    : [];
  if (summary.requests === 0 && records.length === 0) {
    return undefined;
  }
  return { summary, records };
}

function restoreHistory(raw: unknown): Map<string, HistoryEntry> {
  const history = new Map<string, HistoryEntry>();
  if (!isRecord(raw) || !isRecord(raw.days)) {
    return history;
  }
  for (const [date, value] of Object.entries(raw.days)) {
    if (!DATE_KEY_PATTERN.test(date) || !isRecord(value)) {
      continue;
    }
    const summary = restoreTodayUsage(value.summary, date);
    const records = Array.isArray(value.records)
      ? value.records
          .map(restoreTerminalRecord)
          .filter((record): record is UsageRequestRecord => record !== undefined)
          .slice(0, MAX_STORED_REQUEST_RECORDS)
      : [];
    history.set(date, { summary, records });
  }
  return history;
}

function sortRecordsNewestFirst(records: UsageRequestRecord[]): UsageRequestRecord[] {
  return records.sort((a, b) => b.startedAt - a.startedAt);
}

interface UsageAggregate {
  readonly requests: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheHitTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly estimatedRequests: number;
}

function emptyAggregate(): UsageAggregate {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheHitTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    estimatedRequests: 0,
  };
}

function addAggregates(left: UsageAggregate, right: UsageAggregate): UsageAggregate {
  return {
    requests: left.requests + right.requests,
    promptTokens: left.promptTokens + right.promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    cacheHitTokens: left.cacheHitTokens + right.cacheHitTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    estimatedRequests: left.estimatedRequests + right.estimatedRequests,
  };
}

function subtractAggregates(base: UsageAggregate, delta: UsageAggregate): UsageAggregate {
  return {
    requests: Math.max(0, base.requests - delta.requests),
    promptTokens: Math.max(0, base.promptTokens - delta.promptTokens),
    completionTokens: Math.max(0, base.completionTokens - delta.completionTokens),
    cacheHitTokens: Math.max(0, base.cacheHitTokens - delta.cacheHitTokens),
    reasoningTokens: Math.max(0, base.reasoningTokens - delta.reasoningTokens),
    totalTokens: Math.max(0, base.totalTokens - delta.totalTokens),
    estimatedRequests: Math.max(0, base.estimatedRequests - delta.estimatedRequests),
  };
}

function hasAggregate(aggregate: UsageAggregate): boolean {
  return (
    aggregate.requests > 0 ||
    aggregate.promptTokens > 0 ||
    aggregate.completionTokens > 0 ||
    aggregate.cacheHitTokens > 0 ||
    aggregate.reasoningTokens > 0 ||
    aggregate.totalTokens > 0 ||
    aggregate.estimatedRequests > 0
  );
}

function aggregateFromRecord(record: UsageRequestRecord): UsageAggregate {
  return {
    requests: 1,
    promptTokens: record.promptTokens,
    completionTokens: record.completionTokens,
    cacheHitTokens: record.cacheHitTokens,
    reasoningTokens: record.reasoningTokens,
    totalTokens: record.totalTokens,
    estimatedRequests: record.estimated ? 1 : 0,
  };
}

function aggregateFromModelUsage(model: ModelUsage): UsageAggregate {
  return {
    requests: model.requests,
    promptTokens: model.promptTokens,
    completionTokens: model.completionTokens,
    cacheHitTokens: model.cacheHitTokens,
    reasoningTokens: model.reasoningTokens,
    totalTokens: model.totalTokens,
    estimatedRequests: model.estimatedRequests,
  };
}

function aggregateFromSummary(summary: TodayUsage): UsageAggregate {
  return {
    requests: summary.requests,
    promptTokens: summary.promptTokens,
    completionTokens: summary.completionTokens,
    cacheHitTokens: summary.cacheHitTokens,
    reasoningTokens: summary.reasoningTokens,
    totalTokens: summary.totalTokens,
    estimatedRequests: summary.estimatedRequests,
  };
}

function addAggregateToSummary(
  summary: TodayUsage,
  model: string,
  aggregate: UsageAggregate,
): TodayUsage {
  if (!model) {
    model = '未知模型';
  }
  const index = summary.models.findIndex((entry) => entry.model === model);
  const previous = index >= 0 ? summary.models[index]! : emptyModelUsage(model);
  const nextModel: ModelUsage = {
    model,
    requests: previous.requests + aggregate.requests,
    promptTokens: previous.promptTokens + aggregate.promptTokens,
    completionTokens: previous.completionTokens + aggregate.completionTokens,
    cacheHitTokens: previous.cacheHitTokens + aggregate.cacheHitTokens,
    reasoningTokens: previous.reasoningTokens + aggregate.reasoningTokens,
    totalTokens: previous.totalTokens + aggregate.totalTokens,
    estimatedRequests: previous.estimatedRequests + aggregate.estimatedRequests,
  };
  const models = [...summary.models];
  if (index >= 0) {
    models[index] = nextModel;
  } else {
    models.push(nextModel);
  }
  return {
    date: summary.date,
    promptTokens: summary.promptTokens + aggregate.promptTokens,
    completionTokens: summary.completionTokens + aggregate.completionTokens,
    cacheHitTokens: summary.cacheHitTokens + aggregate.cacheHitTokens,
    reasoningTokens: summary.reasoningTokens + aggregate.reasoningTokens,
    totalTokens: summary.totalTokens + aggregate.totalTokens,
    requests: summary.requests + aggregate.requests,
    estimatedRequests: summary.estimatedRequests + aggregate.estimatedRequests,
    models,
  };
}

interface DayBucket {
  readonly date: string;
  summary: TodayUsage;
  readonly records: Map<string, UsageRequestRecord>;
  readonly usageIds: Set<string>;
  mtimeMs: number;
  size: number;
}

function createDayBucket(date: string): DayBucket {
  return {
    date,
    summary: emptyToday(date),
    records: new Map(),
    usageIds: new Set(),
    mtimeMs: -1,
    size: -1,
  };
}

function applyRecordToBucket(bucket: DayBucket, value: unknown): void {
  const record = restoreTerminalRecord(value);
  if (!record || bucket.records.has(record.id)) {
    return;
  }
  bucket.records.set(record.id, record);
  if (record.status === 'completed') {
    bucket.summary = addAggregateToSummary(bucket.summary, record.model, aggregateFromRecord(record));
  }
}

function applyUsageLineToBucket(bucket: DayBucket, value: AnyRecord): void {
  const id = typeof value.id === 'string' && value.id ? value.id : undefined;
  if (id) {
    if (bucket.usageIds.has(id)) {
      return;
    }
    bucket.usageIds.add(id);
  }
  const model = typeof value.model === 'string' && value.model ? value.model : '未知模型';
  const aggregate: UsageAggregate = {
    requests: Math.max(0, Math.round(nonNegativeNumber(value.requests) ?? 0)),
    promptTokens: numericField(value, 'promptTokens'),
    completionTokens: numericField(value, 'completionTokens'),
    cacheHitTokens: numericField(value, 'cacheHitTokens'),
    reasoningTokens: numericField(value, 'reasoningTokens'),
    totalTokens: numericField(value, 'totalTokens'),
    estimatedRequests: numericField(value, 'estimatedRequests'),
  };
  if (!hasAggregate(aggregate)) {
    return;
  }
  bucket.summary = addAggregateToSummary(bucket.summary, model, aggregate);
}

function parseDayContent(date: string, content: string): DayBucket {
  const bucket = createDayBucket(date);
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    if (parsed.kind === 'usage') {
      applyUsageLineToBucket(bucket, parsed);
    } else {
      applyRecordToBucket(bucket, parsed);
    }
  }
  return bucket;
}

interface ActiveFileCacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly updatedAt: number;
  readonly records: readonly UsageRequestRecord[];
}

function sameActiveRecords(
  left: ReadonlyMap<string, UsageRequestRecord>,
  right: ReadonlyMap<string, UsageRequestRecord>,
): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [id, record] of right) {
    const previous = left.get(id);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(record)) {
      return false;
    }
  }
  return true;
}

export interface UsageStoreOptions {
  /** Directory shared by every VS Code window for this user. */
  readonly directory: string;
  readonly legacyState?: Memento;
  readonly now?: () => Date;
  readonly instanceId?: string;
}

/**
 * File-backed usage store shared by all VS Code windows.
 *
 * Completed requests are appended to per-day JSONL logs under the extension's
 * global storage directory so multiple windows never overwrite each other's
 * snapshots (the same approach GCMP uses for its usage logs). Streaming
 * requests are published through per-instance active snapshot files so other
 * windows can render live "waiting / outputting" rows; stale snapshots are
 * ignored. Older `globalState` snapshots are migrated once and removed.
 */
export class UsageStore implements UsageRecorder {
  private readonly daysDir: string;
  private readonly activeDir: string;
  private readonly instanceId: string;
  private readonly ownActiveFile: string;
  private readonly now: () => Date;
  private readonly legacyState?: Memento;
  private readonly days = new Map<string, DayBucket>();
  private readonly live = new Map<string, UsageRequestRecord>();
  private readonly remoteActive = new Map<string, UsageRequestRecord>();
  private readonly activeCache = new Map<string, ActiveFileCacheEntry>();
  private activeTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private lastPruneDate?: string;
  private lastDaysRefreshAt = 0;
  private lastActiveRefreshAt = 0;
  private disposed = false;

  constructor(options: UsageStoreOptions) {
    this.now = options.now ?? (() => new Date());
    this.legacyState = options.legacyState;
    this.instanceId = options.instanceId ?? randomBytes(6).toString('hex');
    this.daysDir = path.join(options.directory, 'days');
    this.activeDir = path.join(options.directory, 'active');
    this.ownActiveFile = path.join(this.activeDir, `${this.instanceId}.json`);
    this.ensureDirectories();
    this.refreshDays();
    this.migrateLegacy();
    this.pruneExpiredDays(true);
    this.refreshActive();
    const nowMs = Date.now();
    this.lastDaysRefreshAt = nowMs;
    this.lastActiveRefreshAt = nowMs;
  }

  getDaysDirectory(): string {
    return this.daysDir;
  }

  getActiveDirectory(): string {
    return this.activeDir;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = undefined;
    }
    this.stopHeartbeat();
    try {
      fs.unlinkSync(this.ownActiveFile);
    } catch {
      // Ignore missing active snapshot files.
    }
    this.live.clear();
  }

  /**
   * Re-scans shared files and reports whether another window changed them.
   * UsageService calls this on file watcher events and polling; tests call it
   * directly to simulate external changes.
   */
  refreshFromDisk(scope: RefreshScope = 'all'): boolean {
    if (this.disposed) {
      return false;
    }
    let changed = false;
    if (scope !== 'active') {
      changed = this.refreshDays() || changed;
      this.pruneExpiredDays(false);
      this.lastDaysRefreshAt = Date.now();
    }
    if (scope !== 'days') {
      changed = this.refreshActive() || changed;
      this.lastActiveRefreshAt = Date.now();
    }
    return changed;
  }

  /**
   * Returns true when `filename` reported by the active-directory watcher
   * belongs to this window's own snapshot (or its temp file), so its own
   * high-frequency writes do not trigger rescans.
   */
  isOwnActiveEvent(filename: string | null | undefined): boolean {
    if (!filename) {
      return false;
    }
    return filename.startsWith(`${this.instanceId}.`);
  }

  private maybeRefreshDays(): void {
    const nowMs = Date.now();
    // pruneExpiredDays is cheap (once per local day) and must also run when
    // the local date rolls over even if the scan below is throttled.
    this.pruneExpiredDays(false);
    if (nowMs - this.lastDaysRefreshAt < AUTO_REFRESH_INTERVAL_MS) {
      return;
    }
    this.lastDaysRefreshAt = nowMs;
    this.refreshDays();
  }

  private maybeRefreshActive(): void {
    const nowMs = Date.now();
    if (nowMs - this.lastActiveRefreshAt < AUTO_REFRESH_INTERVAL_MS) {
      return;
    }
    this.lastActiveRefreshAt = nowMs;
    this.refreshActive();
  }

  getToday(): TodayUsage {
    const date = localDateString(this.now());
    this.maybeRefreshDays();
    const bucket = this.days.get(date);
    return bucket ? cloneTodayUsage(bucket.summary) : emptyToday(date);
  }

  /**
   * Returns everything the stats panel needs for a single refresh, scanning
   * shared files once instead of once per query. Used at high refresh rates
   * while streaming so repeated disk scans do not pile up.
   */
  getOverview(selectedDate?: string): {
    readonly today: TodayUsage;
    readonly selectedDate: string;
    readonly day: TodayUsage;
    readonly days: readonly {
      readonly date: string;
      readonly requests: number;
      readonly totalTokens: number;
    }[];
    readonly records: readonly UsageRequestRecord[];
  } {
    const nowDate = this.now();
    const todayDate = localDateString(nowDate);
    this.maybeRefreshDays();
    this.maybeRefreshActive();

    const todayBucket = this.days.get(todayDate);
    const today = todayBucket ? cloneTodayUsage(todayBucket.summary) : emptyToday(todayDate);

    const dates = new Set<string>([todayDate]);
    for (const [date, bucket] of this.days) {
      if (
        bucket.summary.requests > 0 ||
        bucket.summary.totalTokens > 0 ||
        bucket.records.size > 0
      ) {
        dates.add(date);
      }
    }
    const sortedDates = [...dates].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const resolvedDate =
      selectedDate && sortedDates.includes(selectedDate) ? selectedDate : todayDate;

    const selectedBucket = this.days.get(resolvedDate);
    const day =
      resolvedDate === todayDate
        ? today
        : selectedBucket
          ? cloneTodayUsage(selectedBucket.summary)
          : emptyToday(resolvedDate);
    const records = this.collectRecords(resolvedDate, todayDate, nowDate.getTime());
    const days = sortedDates.map((date) => {
      const bucket = this.days.get(date);
      const summary = date === todayDate ? today : bucket ? bucket.summary : emptyToday(date);
      return {
        date,
        requests: summary.requests,
        totalTokens: summary.totalTokens,
      };
    });

    return { today, selectedDate: resolvedDate, day, days, records };
  }

  private collectRecords(
    targetDate: string,
    todayDate: string,
    nowMs: number,
  ): UsageRequestRecord[] {
    const bucket = this.days.get(targetDate);
    const persisted = bucket ? [...bucket.records.values()].map(cloneRequestRecord) : [];
    if (targetDate !== todayDate) {
      return sortRecordsNewestFirst(persisted).slice(0, MAX_STORED_REQUEST_RECORDS);
    }
    const merged = new Map<string, UsageRequestRecord>();
    for (const record of [...this.live.values(), ...this.remoteActive.values()]) {
      merged.set(record.id, cloneRequestRecord(withTiming(record, nowMs)));
    }
    for (const record of persisted) {
      merged.set(record.id, record);
    }
    return sortRecordsNewestFirst([...merged.values()]).slice(0, MAX_STORED_REQUEST_RECORDS);
  }

  /**
   * Returns request records newest first. Today's records include live
   * streaming requests from this and other windows; persisted records win when
   * a request has just finished.
   */
  getRecords(date?: string): UsageRequestRecord[] {
    const nowDate = this.now();
    const todayDate = localDateString(nowDate);
    const targetDate = date ?? todayDate;
    this.maybeRefreshDays();
    if (targetDate === todayDate) {
      this.maybeRefreshActive();
    }
    return this.collectRecords(targetDate, todayDate, nowDate.getTime());
  }

  /** Returns the list of dates that have usage or request records, newest first. */
  getDates(): string[] {
    const todayDate = localDateString(this.now());
    this.maybeRefreshDays();
    const dates = new Set<string>([todayDate]);
    for (const [date, bucket] of this.days) {
      if (
        bucket.summary.requests > 0 ||
        bucket.summary.totalTokens > 0 ||
        bucket.records.size > 0
      ) {
        dates.add(date);
      }
    }
    return [...dates].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  }

  /** Returns the summary and request records for any local date. */
  getDayHistory(date: string): UsageDayHistory {
    const nowDate = this.now();
    const todayDate = localDateString(nowDate);
    this.maybeRefreshDays();
    if (date === todayDate) {
      const bucket = this.days.get(todayDate);
      return {
        date: todayDate,
        summary: bucket ? cloneTodayUsage(bucket.summary) : emptyToday(todayDate),
        records: this.getRecords(),
      };
    }
    const bucket = this.days.get(date);
    return {
      date,
      summary: bucket ? cloneTodayUsage(bucket.summary) : emptyToday(date),
      records: bucket
        ? sortRecordsNewestFirst([...bucket.records.values()].map(cloneRequestRecord)).slice(
            0,
            MAX_STORED_REQUEST_RECORDS,
          )
        : [],
    };
  }

  startRequest(model: string, options: StartRequestOptions = {}): string {
    const startedAt = this.now().getTime();
    const promptTokens = Math.max(0, Math.round(options.promptTokensEstimate ?? 0));
    const effort =
      typeof options.effort === 'string' && options.effort.trim()
        ? options.effort.trim().slice(0, 32)
        : undefined;
    const id = `req_${startedAt.toString(36)}_${this.instanceId.slice(0, 4)}_${randomBytes(3).toString('hex')}`;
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
      ...(effort ? { effort } : {}),
    };
    this.live.set(id, record);
    this.flushOwnActiveNow();
    this.ensureHeartbeat();
    return id;
  }

  updateRequest(id: string, update: UsageRequestUpdate): void {
    const current = this.live.get(id);
    if (!current) {
      return;
    }
    let next: UsageRequestRecord = current;
    if (update.firstChunk && next.firstChunkAt === undefined) {
      next = { ...next, firstChunkAt: this.now().getTime() };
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
    this.live.set(id, next);
    this.scheduleActiveFlush();
  }

  completeRequest(id: string, result?: CompleteRequestResult): void {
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

    const date = localDateString(new Date(finishedAt));
    this.appendLinesToFile(date, [JSON.stringify({ kind: 'record', ...finalized })]);
    this.flushOwnActiveNow();
    if (this.live.size === 0) {
      this.stopHeartbeat();
    }
  }

  failRequest(id: string, status: UsageTerminalStatus, error?: string): void {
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
    const date = localDateString(new Date(finishedAt));
    this.appendLinesToFile(date, [JSON.stringify({ kind: 'record', ...finalized })]);
    this.flushOwnActiveNow();
    if (this.live.size === 0) {
      this.stopHeartbeat();
    }
  }

  /**
   * Appends an aggregate usage entry without a detailed request record. Kept
   * for direct aggregation use and tests.
   */
  recordUsage(model: string, usage: TokenUsage, estimated = false): void {
    const nowDate = this.now();
    const date = localDateString(nowDate);
    const line = {
      kind: 'usage',
      id: `usage_${nowDate.getTime().toString(36)}_${randomBytes(3).toString('hex')}`,
      model,
      requests: 1,
      promptTokens: Math.max(0, Math.round(usage.promptTokens)),
      completionTokens: Math.max(0, Math.round(usage.completionTokens)),
      cacheHitTokens: Math.max(0, Math.round(usage.cacheHitTokens ?? 0)),
      reasoningTokens: Math.max(0, Math.round(usage.reasoningTokens ?? 0)),
      totalTokens: Math.max(0, Math.round(usage.totalTokens)),
      estimatedRequests: estimated ? 1 : 0,
    };
    this.appendLinesToFile(date, [JSON.stringify(line)]);
  }

  private ensureDirectories(): void {
    try {
      fs.mkdirSync(this.daysDir, { recursive: true });
    } catch {
      // Storage errors are tolerated; reads/writes below fail soft.
    }
    try {
      fs.mkdirSync(this.activeDir, { recursive: true });
    } catch {
      // Storage errors are tolerated.
    }
  }

  private dayFilePath(date: string): string {
    return path.join(this.daysDir, `${date}.jsonl`);
  }

  private refreshDays(): boolean {
    let changed = false;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.daysDir);
    } catch {
      names = [];
    }
    const seen = new Set<string>();
    for (const name of names) {
      const match = DAY_FILE_PATTERN.exec(name);
      if (!match) {
        continue;
      }
      const date = match[1]!;
      if (!DATE_KEY_PATTERN.test(date)) {
        continue;
      }
      const full = path.join(this.daysDir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      seen.add(date);
      const cached = this.days.get(date);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        continue;
      }
      let content: string;
      try {
        content = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      const bucket = parseDayContent(date, content);
      bucket.mtimeMs = stat.mtimeMs;
      bucket.size = stat.size;
      this.days.set(date, bucket);
      changed = true;
    }
    for (const date of [...this.days.keys()]) {
      if (!seen.has(date)) {
        this.days.delete(date);
        changed = true;
      }
    }
    return changed;
  }

  private refreshActive(): boolean {
    let changed = false;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.activeDir);
    } catch {
      names = [];
    }
    const nowMs = this.now().getTime();
    const seen = new Set<string>();
    const remote = new Map<string, UsageRequestRecord>();
    for (const name of names) {
      if (!name.endsWith('.json')) {
        continue;
      }
      const full = path.join(this.activeDir, name);
      if (full === this.ownActiveFile) {
        continue;
      }
      seen.add(name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      let cached = this.activeCache.get(name);
      if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        let content: string;
        try {
          content = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(content) as unknown;
        } catch {
          continue;
        }
        if (!isRecord(parsed)) {
          continue;
        }
        const updatedAt = finiteNumber(parsed.updatedAt) ?? stat.mtimeMs;
        const records: UsageRequestRecord[] = [];
        if (Array.isArray(parsed.records)) {
          for (const value of parsed.records) {
            const record = restoreStreamingRecord(value);
            if (record) {
              records.push(record);
            }
          }
        }
        cached = { mtimeMs: stat.mtimeMs, size: stat.size, updatedAt, records };
        this.activeCache.set(name, cached);
        changed = true;
      }
      if (!cached || nowMs - cached.updatedAt > ACTIVE_STALE_MS) {
        continue;
      }
      for (const record of cached.records) {
        remote.set(record.id, record);
      }
    }
    for (const name of [...this.activeCache.keys()]) {
      if (!seen.has(name)) {
        this.activeCache.delete(name);
        changed = true;
      }
    }
    if (!sameActiveRecords(this.remoteActive, remote)) {
      this.remoteActive.clear();
      for (const [id, record] of remote) {
        this.remoteActive.set(id, record);
      }
      changed = true;
    }
    return changed;
  }

  private appendLinesToFile(date: string, lines: readonly string[]): void {
    if (lines.length === 0) {
      return;
    }
    try {
      fs.mkdirSync(this.daysDir, { recursive: true });
      fs.appendFileSync(this.dayFilePath(date), `${lines.join('\n')}\n`, 'utf8');
    } catch {
      // Ignore storage failures; the next read simply won't see the line.
    }
    this.days.delete(date);
    // Ensure the next read re-scans the changed day file instead of serving a
    // throttled stale cache.
    this.lastDaysRefreshAt = 0;
  }

  private pruneExpiredDays(force: boolean): void {
    const nowDate = this.now();
    const todayDate = localDateString(nowDate);
    if (!force && this.lastPruneDate === todayDate) {
      return;
    }
    this.lastPruneDate = todayDate;
    const cutoff = new Date(nowDate);
    cutoff.setDate(cutoff.getDate() - (MAX_HISTORY_DAYS - 1));
    const cutoffDate = localDateString(cutoff);
    for (const date of [...this.days.keys()]) {
      if (date < cutoffDate) {
        this.days.delete(date);
        try {
          fs.unlinkSync(this.dayFilePath(date));
        } catch {
          // File may already be gone.
        }
      }
    }
    try {
      for (const name of fs.readdirSync(this.activeDir)) {
        const full = path.join(this.activeDir, name);
        if (full === this.ownActiveFile) {
          continue;
        }
        try {
          const stat = fs.statSync(full);
          if (Date.now() - stat.mtimeMs > ACTIVE_FILE_MAX_AGE_MS) {
            fs.unlinkSync(full);
            this.activeCache.delete(name);
          }
        } catch {
          // Ignore files removed concurrently.
        }
      }
    } catch {
      // Ignore missing active directory.
    }
  }

  private scheduleActiveFlush(): void {
    if (this.disposed || this.activeTimer) {
      return;
    }
    this.activeTimer = setTimeout(() => {
      this.activeTimer = undefined;
      this.writeOwnActive();
    }, ACTIVE_FLUSH_MS);
    (this.activeTimer as { unref?: () => void }).unref?.();
  }

  private flushOwnActiveNow(): void {
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = undefined;
    }
    this.writeOwnActive();
  }

  private writeOwnActive(): void {
    if (this.disposed) {
      return;
    }
    try {
      if (this.live.size === 0) {
        try {
          fs.unlinkSync(this.ownActiveFile);
        } catch {
          // Already removed.
        }
        return;
      }
      fs.mkdirSync(this.activeDir, { recursive: true });
      const nowMs = this.now().getTime();
      const snapshot = {
        instanceId: this.instanceId,
        updatedAt: nowMs,
        records: [...this.live.values()].map((record) => withTiming(record, nowMs)),
      };
      const tempFile = `${this.ownActiveFile}.${process.pid}.tmp`;
      fs.writeFileSync(tempFile, JSON.stringify(snapshot), 'utf8');
      fs.renameSync(tempFile, this.ownActiveFile);
    } catch {
      // Active snapshots are best-effort; local live records still render.
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer || this.disposed) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.live.size === 0) {
        this.stopHeartbeat();
        return;
      }
      this.writeOwnActive();
    }, ACTIVE_HEARTBEAT_MS);
    (this.heartbeatTimer as { unref?: () => void }).unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private migrateLegacy(): void {
    const state = this.legacyState;
    if (!state) {
      return;
    }
    let keys: readonly string[];
    try {
      keys = [...state.keys()];
    } catch {
      return;
    }
    const legacyKeys = keys.filter(
      (key) =>
        key.startsWith(DAY_STATE_PREFIX) ||
        key === LEGACY_HISTORY_STATE_KEY ||
        key === LEGACY_TODAY_USAGE_KEY ||
        key === LEGACY_RECORDS_STATE_KEY,
    );
    if (legacyKeys.length === 0) {
      return;
    }

    const entries = new Map<string, HistoryEntry>();
    const mergeEntry = (date: string, entry: HistoryEntry): void => {
      const existing = entries.get(date);
      entries.set(date, existing ? mergeDayEntries(existing, entry) : entry);
    };

    for (const key of keys) {
      if (!key.startsWith(DAY_STATE_PREFIX)) {
        continue;
      }
      const date = key.slice(DAY_STATE_PREFIX.length);
      if (!DATE_KEY_PATTERN.test(date)) {
        continue;
      }
      const entry = restoreDayEntry(state.get<unknown>(key), date);
      if (entry) {
        mergeEntry(date, entry);
      }
    }

    const legacyHistoryRaw = state.get<unknown>(LEGACY_HISTORY_STATE_KEY);
    if (legacyHistoryRaw !== undefined) {
      for (const [date, entry] of restoreHistory(legacyHistoryRaw)) {
        mergeEntry(date, entry);
      }
    }

    const legacyTodayRaw = state.get<unknown>(LEGACY_TODAY_USAGE_KEY);
    const legacyRecordsRaw = state.get<unknown>(LEGACY_RECORDS_STATE_KEY);
    if (legacyTodayRaw !== undefined || legacyRecordsRaw !== undefined) {
      const rawDate =
        isRecord(legacyTodayRaw) &&
        typeof legacyTodayRaw.date === 'string' &&
        DATE_KEY_PATTERN.test(legacyTodayRaw.date)
          ? legacyTodayRaw.date
          : isRecord(legacyRecordsRaw) &&
              typeof legacyRecordsRaw.date === 'string' &&
              DATE_KEY_PATTERN.test(legacyRecordsRaw.date)
            ? legacyRecordsRaw.date
            : localDateString(this.now());
      const summary = restoreTodayUsage(legacyTodayRaw, rawDate);
      const records = restoreRequestRecords(legacyRecordsRaw, rawDate);
      if (summary.requests > 0 || records.length > 0) {
        mergeEntry(rawDate, { summary, records });
      }
    }

    this.refreshDays();
    for (const [date, entry] of entries) {
      const bucket = this.days.get(date) ?? createDayBucket(date);
      const lines: string[] = [];
      for (const record of entry.records) {
        if (!bucket.records.has(record.id)) {
          lines.push(JSON.stringify({ kind: 'record', ...record }));
          applyRecordToBucket(bucket, record);
        }
      }
      for (const residual of computeResidualUsage(entry)) {
        const usageId = `legacy:${date}:${residual.model}`;
        if (bucket.usageIds.has(usageId)) {
          continue;
        }
        const line = {
          kind: 'usage',
          id: usageId,
          model: residual.model,
          requests: residual.aggregate.requests,
          promptTokens: residual.aggregate.promptTokens,
          completionTokens: residual.aggregate.completionTokens,
          cacheHitTokens: residual.aggregate.cacheHitTokens,
          reasoningTokens: residual.aggregate.reasoningTokens,
          totalTokens: residual.aggregate.totalTokens,
          estimatedRequests: residual.aggregate.estimatedRequests,
        };
        lines.push(JSON.stringify(line));
        applyUsageLineToBucket(bucket, line);
      }
      if (lines.length > 0) {
        this.appendLinesToFile(date, lines);
        this.days.set(date, bucket);
      }
    }

    for (const key of legacyKeys) {
      try {
        void Promise.resolve(state.update(key, undefined)).catch(() => undefined);
      } catch {
        // Ignore read-only legacy state.
      }
    }
  }
}

function computeResidualUsage(
  entry: HistoryEntry,
): { readonly model: string; readonly aggregate: UsageAggregate }[] {
  const completedByModel = new Map<string, UsageAggregate>();
  for (const record of entry.records) {
    if (record.status !== 'completed') {
      continue;
    }
    const previous = completedByModel.get(record.model) ?? emptyAggregate();
    completedByModel.set(record.model, addAggregates(previous, aggregateFromRecord(record)));
  }

  const residuals: { readonly model: string; readonly aggregate: UsageAggregate }[] = [];
  if (entry.summary.models.length > 0) {
    for (const modelUsage of entry.summary.models) {
      const completed = completedByModel.get(modelUsage.model) ?? emptyAggregate();
      const aggregate = subtractAggregates(aggregateFromModelUsage(modelUsage), completed);
      if (hasAggregate(aggregate)) {
        residuals.push({ model: modelUsage.model, aggregate });
      }
    }
  } else if (hasAggregate(aggregateFromSummary(entry.summary))) {
    let completed = emptyAggregate();
    for (const value of completedByModel.values()) {
      completed = addAggregates(completed, value);
    }
    const aggregate = subtractAggregates(aggregateFromSummary(entry.summary), completed);
    if (hasAggregate(aggregate)) {
      residuals.push({ model: '未知模型', aggregate });
    }
  }
  return residuals;
}

function mergeDayEntries(older: HistoryEntry, newer: HistoryEntry): HistoryEntry {
  if (newer.summary.requests > 0 || newer.records.length > 0) {
    return {
      summary: cloneTodayUsage(newer.summary),
      records: newer.records.map(cloneRequestRecord),
    };
  }
  return {
    summary: cloneTodayUsage(older.summary),
    records: older.records.map(cloneRequestRecord),
  };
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
