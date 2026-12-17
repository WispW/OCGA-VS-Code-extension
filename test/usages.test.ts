import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { Memento } from 'vscode';
import { OcgaParseError } from '../src/ocga/errors';
import {
  formatCompactTokenCount,
  formatFullTokenCount,
  formatQuotaPercent,
  mergeUsagePayload,
  parseTokenUsage,
  parseUsageQuota,
  UsageStore,
  type TodayUsage,
} from '../src/usages';

function createUsageDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'ocga-usages-test-'));
}

class FakeMemento {
  private readonly store = new Map<string, unknown>();

  keys(): readonly string[] {
    return [...this.store.keys()];
  }

  get<T>(key: string, defaultValue?: T): T | undefined {
    return this.store.has(key) ? (this.store.get(key) as T) : defaultValue;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.store.delete(key);
    } else {
      this.store.set(key, value);
    }
  }
}

const limitedQuotaResponse = {
  object: 'usage',
  key: {
    id: 'key_test_limited',
    name: '测试 Key（限额）',
  },
  daily: {
    usedTokens: 15760,
    limitTokens: 100000000,
    remainingTokens: 99984240,
    remainingPercent: 99.98,
    unlimited: false,
    windowStart: 1797436800000,
    resetsAt: 1797523200000,
    secondsUntilReset: 5677,
  },
  sampledAt: 1797517523571,
};

const unlimitedQuotaResponse = {
  object: 'usage',
  key: {
    id: 'key_test_unlimited',
    name: '测试 Key（无限制）',
  },
  daily: {
    usedTokens: 387366173,
    limitTokens: null,
    remainingTokens: null,
    remainingPercent: 100,
    unlimited: true,
    windowStart: 1797436800000,
    resetsAt: 1797523200000,
    secondsUntilReset: 5653,
  },
  sampledAt: 1797517547322,
};

test('parses DeepSeek/OpenAI token usage fields', () => {
  assert.equal(parseTokenUsage(null), undefined);
  assert.equal(parseTokenUsage({ prompt_tokens: null }), undefined);

  const parsed = parseTokenUsage({
    prompt_tokens: 1000,
    completion_tokens: 100,
    prompt_cache_hit_tokens: 800,
    completion_tokens_details: { reasoning_tokens: 20 },
  });
  assert.deepEqual(parsed, {
    promptTokens: 1000,
    completionTokens: 100,
    totalTokens: 1100,
    cacheHitTokens: 800,
    reasoningTokens: 20,
  });

  const fallback = parseTokenUsage({
    prompt_tokens: 1000,
    completion_tokens: 10,
    prompt_tokens_details: { cached_tokens: 400 },
  });
  assert.deepEqual(fallback, {
    promptTokens: 1000,
    completionTokens: 10,
    totalTokens: 1010,
    cacheHitTokens: 400,
  });

  const responsesStyle = parseTokenUsage({
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 2 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 1 },
    total_tokens: 15,
  });
  assert.deepEqual(responsesStyle, {
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    cacheHitTokens: 2,
    reasoningTokens: 1,
  });
});

test('merges partial usage payloads across chunks without null overwrites', () => {
  const merged = mergeUsagePayload(
    { prompt_tokens: 100 },
    { completion_tokens: 20, prompt_tokens: null, prompt_tokens_details: { cached_tokens: 40 } },
  );
  const mergedAgain = mergeUsagePayload(merged, {
    completion_tokens_details: { reasoning_tokens: 5 },
  });
  assert.deepEqual(parseTokenUsage(mergedAgain), {
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
    cacheHitTokens: 40,
    reasoningTokens: 5,
  });
});

test('parses limited and unlimited /v1/usage responses', () => {
  const limited = parseUsageQuota(limitedQuotaResponse);
  assert.deepEqual(limited, {
    keyId: 'key_test_limited',
    keyName: '测试 Key（限额）',
    usedTokens: 15760,
    limitTokens: 100000000,
    remainingTokens: 99984240,
    remainingPercent: 99.98,
    unlimited: false,
    windowStart: 1797436800000,
    resetsAt: 1797523200000,
    secondsUntilReset: 5677,
    sampledAt: 1797517523571,
  });

  const unlimited = parseUsageQuota(unlimitedQuotaResponse);
  assert.deepEqual(unlimited, {
    keyId: 'key_test_unlimited',
    keyName: '测试 Key（无限制）',
    usedTokens: 387366173,
    limitTokens: null,
    remainingTokens: null,
    remainingPercent: 100,
    unlimited: true,
    windowStart: 1797436800000,
    resetsAt: 1797523200000,
    secondsUntilReset: 5653,
    sampledAt: 1797517547322,
  });

  assert.throws(() => parseUsageQuota(null), OcgaParseError);
  assert.throws(() => parseUsageQuota({ object: 'usage' }), OcgaParseError);
  assert.throws(
    () => parseUsageQuota({ daily: { usedTokens: 'bad' } }),
    OcgaParseError,
  );
});

test('UsageStore aggregates today usage per model and resets on a new day', (t) => {
  const dir = createUsageDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current = new Date(2026, 11, 17, 12, 0, 0);
  const store = new UsageStore({ directory: dir, now: () => current });

  store.recordUsage(
    'model-a',
    { promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheHitTokens: 40, reasoningTokens: 5 },
    false,
  );
  store.recordUsage('model-a', { promptTokens: 10, completionTokens: 2, totalTokens: 12 }, true);
  store.recordUsage('model-b', { promptTokens: 50, completionTokens: 5, totalTokens: 55 }, false);

  const today: TodayUsage = store.getToday();
  assert.equal(today.date, '2026-12-17');
  assert.equal(today.requests, 3);
  assert.equal(today.estimatedRequests, 1);
  assert.equal(today.promptTokens, 160);
  assert.equal(today.completionTokens, 27);
  assert.equal(today.cacheHitTokens, 40);
  assert.equal(today.reasoningTokens, 5);
  assert.equal(today.totalTokens, 187);
  assert.deepEqual(
    today.models.map((model) => model.model),
    ['model-a', 'model-b'],
  );
  assert.deepEqual(today.models[0], {
    model: 'model-a',
    requests: 2,
    promptTokens: 110,
    completionTokens: 22,
    cacheHitTokens: 40,
    reasoningTokens: 5,
    totalTokens: 132,
    estimatedRequests: 1,
  });

  // Today's snapshot survives a reload.
  const restoredStore = new UsageStore({ directory: dir, now: () => current });
  const restored = restoredStore.getToday();
  assert.deepEqual(restored, today);
  restoredStore.dispose();

  current = new Date(2026, 11, 18, 0, 0, 1);
  const nextDay = store.getToday();
  assert.equal(nextDay.date, '2026-12-18');
  assert.equal(nextDay.requests, 0);
  assert.equal(nextDay.totalTokens, 0);
  assert.deepEqual(nextDay.models, []);
  store.dispose();
});

test('UsageStore records streaming requests and settles with real usage', (t) => {
  const dir = createUsageDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current = new Date(2026, 11, 17, 12, 0, 0);
  const store = new UsageStore({ directory: dir, now: () => current });
  const advance = (ms: number) => {
    current = new Date(current.getTime() + ms);
  };

  const firstId = store.startRequest('model-a', { promptTokensEstimate: 80, effort: 'high' });
  let live = store.getRecords()[0]!;
  assert.equal(live.id, firstId);
  assert.equal(live.status, 'streaming');
  assert.equal(live.model, 'model-a');
  assert.equal(live.effort, 'high');
  assert.equal(live.promptTokens, 80);
  assert.equal(live.completionTokens, 0);
  assert.equal(live.totalTokens, 80);
  assert.equal(live.estimated, true);
  assert.equal(live.ttftMs, undefined);
  assert.equal(live.durationMs, 0);
  assert.equal(store.getToday().requests, 0);

  advance(100);
  store.updateRequest(firstId, { firstChunk: true });
  advance(500);
  store.updateRequest(firstId, { completionTokens: 40, reasoningTokens: 10 });
  live = store.getRecords()[0]!;
  assert.equal(live.status, 'streaming');
  assert.equal(live.ttftMs, 100);
  assert.equal(live.durationMs, 500);
  assert.equal(live.outputSpeed, 80);
  assert.equal(live.completionTokens, 40);
  assert.equal(live.reasoningTokens, 10);
  assert.equal(live.totalTokens, 120);
  assert.equal(live.estimated, true);
  assert.equal(store.getToday().requests, 0);

  advance(200);
  store.completeRequest(firstId, {
    usage: {
      promptTokens: 100,
      completionTokens: 20,
      cacheHitTokens: 40,
      reasoningTokens: 5,
      totalTokens: 120,
    },
    estimated: false,
  });
  const finished = store.getRecords()[0]!;
  assert.equal(finished.id, firstId);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.estimated, false);
  assert.equal(finished.effort, 'high');
  assert.equal(finished.promptTokens, 100);
  assert.equal(finished.completionTokens, 20);
  assert.equal(finished.cacheHitTokens, 40);
  assert.equal(finished.reasoningTokens, 5);
  assert.equal(finished.totalTokens, 120);
  assert.equal(finished.ttftMs, 100);
  assert.equal(finished.durationMs, 700);
  assert.ok(Math.abs((finished.outputSpeed ?? 0) - 20 / 0.7) < 1e-9);
  assert.equal(store.getToday().requests, 1);
  assert.equal(store.getToday().totalTokens, 120);

  advance(1000);
  const secondId = store.startRequest('model-b', { promptTokensEstimate: 10 });
  advance(50);
  store.updateRequest(secondId, { firstChunk: true });
  advance(50);
  store.updateRequest(secondId, { completionTokens: 2 });
  store.completeRequest(secondId);
  const estimatedRecord = store.getRecords()[0]!;
  assert.equal(estimatedRecord.id, secondId);
  assert.equal(estimatedRecord.status, 'completed');
  assert.equal(estimatedRecord.estimated, true);
  assert.equal(estimatedRecord.promptTokens, 10);
  assert.equal(estimatedRecord.completionTokens, 2);
  assert.equal(estimatedRecord.totalTokens, 12);
  assert.equal(store.getToday().requests, 2);
  assert.equal(store.getToday().estimatedRequests, 1);
  assert.equal(store.getToday().totalTokens, 132);

  advance(1000);
  const thirdId = store.startRequest('model-c', { promptTokensEstimate: 5 });
  advance(30);
  store.failRequest(thirdId, 'cancelled', 'user cancelled');
  const records = store.getRecords();
  assert.equal(records.length, 3);
  assert.equal(records[0]!.id, thirdId);
  assert.equal(records[0]!.status, 'cancelled');
  assert.equal(records[0]!.error, 'user cancelled');
  assert.equal(records[0]!.estimated, true);
  assert.equal(store.getToday().requests, 2);
  assert.equal(store.getToday().totalTokens, 132);

  // Completed/failed records survive a reload.
  const restored = new UsageStore({ directory: dir, now: () => current });
  assert.deepEqual(restored.getRecords(), records);
  restored.dispose();

  // Active streaming requests are shared with other open windows, but do not
  // persist once the streaming window is gone.
  const liveId = store.startRequest('model-d', { promptTokensEstimate: 7 });
  assert.equal(store.getRecords().length, 4);
  const reloadedWhileStreaming = new UsageStore({ directory: dir, now: () => current });
  const sharedLive = reloadedWhileStreaming.getRecords();
  assert.equal(sharedLive.length, 4);
  assert.equal(sharedLive[0]!.id, liveId);
  assert.equal(sharedLive[0]!.status, 'streaming');
  reloadedWhileStreaming.dispose();
  store.failRequest(liveId, 'cancelled');
  assert.equal(store.getRecords()[0]!.status, 'cancelled');

  // A new local day resets records along with aggregates.
  current = new Date(2026, 11, 18, 0, 0, 1);
  assert.deepEqual(store.getRecords(), []);
  assert.equal(store.getToday().requests, 0);
  assert.equal(store.getToday().totalTokens, 0);
  const nextDayStore = new UsageStore({ directory: dir, now: () => current });
  assert.equal(nextDayStore.getRecords().length, 0);
  nextDayStore.dispose();
  store.dispose();
});

test('UsageStore caps stored request records at 500', (t) => {
  const dir = createUsageDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current = new Date(2026, 11, 17, 12, 0, 0);
  const store = new UsageStore({ directory: dir, now: () => current });
  for (let index = 0; index < 505; index += 1) {
    current = new Date(current.getTime() + 1);
    const id = store.startRequest(`model-${index}`, { promptTokensEstimate: 1 });
    store.completeRequest(id, {
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      estimated: false,
    });
  }
  const records = store.getRecords();
  assert.equal(records.length, 500);
  assert.equal(records[0]!.model, 'model-504');
  assert.equal(records[records.length - 1]!.model, 'model-5');
  assert.equal(store.getToday().requests, 505);
  assert.equal(store.getToday().totalTokens, 1010);
  store.dispose();
});

test('UsageStore keeps multi-day history and per-day request records', (t) => {
  const dir = createUsageDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current = new Date(2026, 11, 16, 10, 0, 0);
  const store = new UsageStore({ directory: dir, now: () => current });

  for (let index = 0; index < 2; index += 1) {
    const id = store.startRequest('model-a', { promptTokensEstimate: 8 });
    current = new Date(current.getTime() + 50);
    store.updateRequest(id, { firstChunk: true });
    current = new Date(current.getTime() + 100);
    store.updateRequest(id, { completionTokens: 3 });
    current = new Date(current.getTime() + 50);
    store.completeRequest(id, {
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      estimated: false,
    });
    current = new Date(current.getTime() + 1000);
  }

  assert.deepEqual(store.getDates(), ['2026-12-16']);
  assert.equal(store.getRecords('2026-12-16').length, 2);
  const firstDayRecord = store.getRecords('2026-12-16')[0]!;
  assert.equal(firstDayRecord.status, 'completed');
  assert.equal(firstDayRecord.promptTokens, 10);
  assert.equal(firstDayRecord.completionTokens, 5);
  assert.equal(firstDayRecord.totalTokens, 15);
  assert.equal(firstDayRecord.ttftMs, 50);
  assert.equal(firstDayRecord.durationMs, 150);

  current = new Date(2026, 11, 17, 9, 0, 0);
  const todayId = store.startRequest('model-b', { promptTokensEstimate: 20 });
  current = new Date(current.getTime() + 100);
  store.updateRequest(todayId, { firstChunk: true });
  current = new Date(current.getTime() + 200);
  store.updateRequest(todayId, { completionTokens: 10 });
  current = new Date(current.getTime() + 100);
  store.completeRequest(todayId, {
    usage: {
      promptTokens: 20,
      completionTokens: 10,
      cacheHitTokens: 5,
      reasoningTokens: 2,
      totalTokens: 30,
    },
    estimated: false,
  });

  assert.deepEqual(store.getDates(), ['2026-12-17', '2026-12-16']);
  assert.equal(store.getRecords().length, 1);
  assert.equal(store.getRecords()[0]!.model, 'model-b');
  assert.equal(store.getRecords().length, 1);
  assert.equal(store.getRecords('2026-12-17').length, 1);
  assert.equal(store.getRecords('2026-12-16').length, 2);

  const yesterday = store.getDayHistory('2026-12-16');
  assert.equal(yesterday.date, '2026-12-16');
  assert.equal(yesterday.summary.requests, 2);
  assert.equal(yesterday.summary.promptTokens, 20);
  assert.equal(yesterday.summary.completionTokens, 10);
  assert.equal(yesterday.summary.totalTokens, 30);
  assert.equal(yesterday.records.length, 2);
  assert.equal(yesterday.records[0]!.model, 'model-a');

  const today = store.getDayHistory('2026-12-17');
  assert.equal(today.summary.requests, 1);
  assert.equal(today.summary.totalTokens, 30);
  assert.equal(today.summary.cacheHitTokens, 5);
  assert.equal(today.summary.reasoningTokens, 2);
  assert.equal(today.records.length, 1);

  // Multi-day history survives a reload.
  const restored = new UsageStore({ directory: dir, now: () => current });
  assert.deepEqual(restored.getDates(), ['2026-12-17', '2026-12-16']);
  assert.equal(restored.getRecords('2026-12-16').length, 2);
  assert.deepEqual(restored.getDayHistory('2026-12-16'), yesterday);
  assert.equal(restored.getToday().totalTokens, 30);
  restored.dispose();

  // A new day keeps previous days available for browsing.
  current = new Date(2026, 11, 18, 9, 0, 0);
  const nextDay = store.getToday();
  assert.equal(nextDay.date, '2026-12-18');
  assert.equal(nextDay.requests, 0);
  assert.deepEqual(store.getDates(), ['2026-12-18', '2026-12-17', '2026-12-16']);
  assert.equal(store.getRecords('2026-12-17').length, 1);
  assert.equal(store.getRecords('2026-12-16').length, 2);
  assert.equal(store.getDayHistory('2026-12-17').summary.totalTokens, 30);
  store.dispose();
});

test('UsageStore prunes history older than 60 days', (t) => {
  const dir = createUsageDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current = new Date(2026, 11, 16, 10, 0, 0);
  const store = new UsageStore({ directory: dir, now: () => current });
  const id = store.startRequest('model-a', { promptTokensEstimate: 1 });
  store.updateRequest(id, { firstChunk: true });
  store.completeRequest(id, {
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    estimated: false,
  });
  assert.deepEqual(store.getDates(), ['2026-12-16']);
  assert.equal(existsSync(path.join(dir, 'days', '2026-12-16.jsonl')), true);

  current = new Date(2027, 2, 1, 10, 0, 0);
  assert.deepEqual(store.getDates(), ['2027-03-01']);
  assert.equal(store.getRecords('2026-12-16').length, 0);
  assert.equal(store.getDayHistory('2026-12-16').summary.requests, 0);
  assert.equal(existsSync(path.join(dir, 'days', '2026-12-16.jsonl')), false);
  const reloaded = new UsageStore({ directory: dir, now: () => current });
  assert.equal(reloaded.getDayHistory('2026-12-16').records.length, 0);
  reloaded.dispose();
  store.dispose();
});

test('UsageStore migrates legacy globalState keys into shared day files', async (t) => {
  const dir = createUsageDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = new FakeMemento();
  const current = new Date(2026, 11, 17, 12, 0, 0);
  const date = '2026-12-17';
  await state.update('ocga.usages.today.v1', {
    date,
    promptTokens: 10,
    completionTokens: 2,
    cacheHitTokens: 0,
    reasoningTokens: 0,
    totalTokens: 12,
    requests: 1,
    estimatedRequests: 0,
    models: [],
  });
  await state.update('ocga.usages.records.v1', {
    date,
    records: [
      {
        id: 'req_legacy',
        model: 'model-legacy',
        startedAt: current.getTime(),
        finishedAt: current.getTime() + 100,
        status: 'completed',
        promptTokens: 10,
        completionTokens: 2,
        cacheHitTokens: 0,
        reasoningTokens: 0,
        totalTokens: 12,
        estimated: false,
      },
    ],
  });
  const previousDate = '2026-12-16';
  await state.update(`ocga.usages.day.v1.${previousDate}`, {
    date: previousDate,
    summary: {
      date: previousDate,
      promptTokens: 20,
      completionTokens: 10,
      cacheHitTokens: 3,
      reasoningTokens: 1,
      totalTokens: 30,
      requests: 2,
      estimatedRequests: 0,
      models: [
        {
          model: 'model-prev',
          requests: 2,
          promptTokens: 20,
          completionTokens: 10,
          cacheHitTokens: 3,
          reasoningTokens: 1,
          totalTokens: 30,
          estimatedRequests: 0,
        },
      ],
    },
    records: [
      {
        id: 'req_prev',
        model: 'model-prev',
        startedAt: current.getTime() - 86_400_000,
        finishedAt: current.getTime() - 86_400_000 + 100,
        status: 'completed',
        promptTokens: 10,
        completionTokens: 2,
        cacheHitTokens: 0,
        reasoningTokens: 0,
        totalTokens: 12,
        estimated: false,
      },
    ],
  });

  const store = new UsageStore({
    directory: dir,
    legacyState: state as unknown as Memento,
    now: () => current,
  });
  assert.equal(store.getToday().requests, 1);
  assert.equal(store.getToday().totalTokens, 12);
  assert.deepEqual(store.getDates(), [date, previousDate]);
  assert.equal(store.getRecords()[0]!.id, 'req_legacy');
  assert.equal(state.get<unknown>('ocga.usages.today.v1'), undefined);
  assert.equal(state.get<unknown>('ocga.usages.records.v1'), undefined);
  assert.equal(state.get<unknown>(`ocga.usages.day.v1.${previousDate}`), undefined);

  const todayFile = path.join(dir, 'days', `${date}.jsonl`);
  assert.equal(existsSync(todayFile), true);
  assert.match(readFileSync(todayFile, 'utf8'), /req_legacy/);
  const previousHistory = store.getDayHistory(previousDate);
  assert.equal(previousHistory.summary.requests, 2);
  assert.equal(previousHistory.summary.totalTokens, 30);
  assert.equal(previousHistory.summary.cacheHitTokens, 3);
  assert.equal(previousHistory.summary.reasoningTokens, 1);
  assert.equal(previousHistory.records.length, 1);
  assert.equal(previousHistory.records[0]!.id, 'req_prev');
  store.dispose();

  const reloaded = new UsageStore({ directory: dir, now: () => current });
  assert.equal(reloaded.getToday().totalTokens, 12);
  assert.equal(reloaded.getRecords('2026-12-17').length, 1);
  assert.equal(reloaded.getDayHistory(previousDate).summary.requests, 2);
  assert.equal(reloaded.getDayHistory(previousDate).summary.totalTokens, 30);
  reloaded.dispose();
});

test('UsageStore shares records and live requests across windows', async (t) => {
  const dir = createUsageDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current = new Date(2026, 11, 17, 12, 0, 0);
  const now = () => current;
  const windowA = new UsageStore({ directory: dir, now, instanceId: 'window-a' });
  const windowB = new UsageStore({ directory: dir, now, instanceId: 'window-b' });

  // Window A starts streaming; window B sees the live request immediately.
  const liveId = windowA.startRequest('model-a', { promptTokensEstimate: 30, effort: 'max' });
  assert.equal(windowB.refreshFromDisk(), true);
  let recordsB = windowB.getRecords();
  assert.equal(recordsB.length, 1);
  assert.equal(recordsB[0]!.id, liveId);
  assert.equal(recordsB[0]!.status, 'streaming');
  assert.equal(recordsB[0]!.model, 'model-a');
  assert.equal(recordsB[0]!.effort, 'max');
  assert.equal(recordsB[0]!.promptTokens, 30);
  assert.equal(recordsB[0]!.estimated, true);

  // Throttled live updates become visible to the other window as well.
  current = new Date(current.getTime() + 100);
  windowA.updateRequest(liveId, { firstChunk: true });
  current = new Date(current.getTime() + 400);
  windowA.updateRequest(liveId, { completionTokens: 12, reasoningTokens: 3 });
  await new Promise<void>((resolve) => setTimeout(resolve, 320));
  windowB.refreshFromDisk();
  recordsB = windowB.getRecords();
  assert.equal(recordsB[0]!.status, 'streaming');
  assert.equal(recordsB[0]!.completionTokens, 12);
  assert.equal(recordsB[0]!.reasoningTokens, 3);
  assert.equal(recordsB[0]!.ttftMs, 100);
  assert.equal(recordsB[0]!.durationMs, 400);

  // Completion in window A updates both windows and the daily summary.
  current = new Date(current.getTime() + 100);
  windowA.completeRequest(liveId, {
    usage: {
      promptTokens: 30,
      completionTokens: 12,
      cacheHitTokens: 5,
      reasoningTokens: 3,
      totalTokens: 42,
    },
    estimated: false,
  });
  assert.equal(windowB.refreshFromDisk(), true);
  recordsB = windowB.getRecords();
  assert.equal(recordsB.length, 1);
  assert.equal(recordsB[0]!.status, 'completed');
  assert.equal(recordsB[0]!.totalTokens, 42);
  assert.equal(windowB.getToday().requests, 1);
  assert.equal(windowB.getToday().totalTokens, 42);
  assert.equal(windowB.refreshFromDisk(), false);

  // A request completed in window B is visible in window A.
  current = new Date(current.getTime() + 200);
  const idB = windowB.startRequest('model-b', { promptTokensEstimate: 10 });
  windowB.completeRequest(idB, {
    usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
    estimated: false,
  });
  assert.equal(windowA.refreshFromDisk(), true);
  const recordsA = windowA.getRecords();
  assert.equal(recordsA.length, 2);
  assert.equal(recordsA[0]!.id, idB);
  assert.equal(windowA.getToday().requests, 2);
  assert.equal(windowA.getToday().totalTokens, 56);
  assert.deepEqual(windowA.getToday().models.map((entry) => entry.model), [
    'model-a',
    'model-b',
  ]);
  assert.deepEqual(windowB.getToday(), windowA.getToday());

  // Window B does not see duplicate copies of its own live request.
  current = new Date(current.getTime() + 100);
  const idBlive = windowB.startRequest('model-b', { promptTokensEstimate: 3 });
  assert.equal(windowB.getRecords().filter((record) => record.id === idBlive).length, 1);
  windowB.failRequest(idBlive, 'cancelled');
  assert.equal(windowA.refreshFromDisk(), true);
  assert.equal(windowA.getRecords()[0]!.id, idBlive);
  assert.equal(windowA.getRecords()[0]!.status, 'cancelled');

  windowA.dispose();
  windowB.dispose();
});

test('formats token counts and quota percentages for status bar display', () => {
  assert.equal(formatCompactTokenCount(0), '0');
  assert.equal(formatCompactTokenCount(999), '999');
  assert.equal(formatCompactTokenCount(1_000), '1K');
  assert.equal(formatCompactTokenCount(15_760), '15.8K');
  assert.equal(formatCompactTokenCount(387_366_173), '387.4M');
  assert.equal(formatCompactTokenCount(1_000_000_000), '1B');
  assert.equal(formatFullTokenCount(15_760), '15,760');

  assert.equal(formatQuotaPercent(99.98), '99.98%');
  assert.equal(formatQuotaPercent(100), '100%');
  assert.equal(formatQuotaPercent(0), '0%');
  assert.equal(formatQuotaPercent(0.001), '<0.01%');
  assert.equal(formatQuotaPercent(50), '50%');
});
