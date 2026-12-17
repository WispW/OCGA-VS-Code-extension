import assert from 'node:assert/strict';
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
    id: 'key_21ebbe71-66a3-4365-aa5b-8fc1509382a4',
    name: '伏豪+17383224328',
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
    id: 'key_a8e24e79-ca3c-4404-a09d-b768dcae1199',
    name: '侯耀东',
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
    keyId: 'key_21ebbe71-66a3-4365-aa5b-8fc1509382a4',
    keyName: '伏豪+17383224328',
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
    keyId: 'key_a8e24e79-ca3c-4404-a09d-b768dcae1199',
    keyName: '侯耀东',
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

test('UsageStore aggregates today usage per model and resets on a new day', () => {
  const state = new FakeMemento() as unknown as Memento;
  let current = new Date(2026, 11, 17, 12, 0, 0);
  const store = new UsageStore(state, () => current);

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
  const restored = new UsageStore(state, () => current).getToday();
  assert.deepEqual(restored, today);

  current = new Date(2026, 11, 18, 0, 0, 1);
  const nextDay = store.getToday();
  assert.equal(nextDay.date, '2026-12-18');
  assert.equal(nextDay.requests, 0);
  assert.equal(nextDay.totalTokens, 0);
  assert.deepEqual(nextDay.models, []);
});

test('UsageStore records streaming requests and settles with real usage', () => {
  const state = new FakeMemento() as unknown as Memento;
  let current = new Date(2026, 11, 17, 12, 0, 0);
  const store = new UsageStore(state, () => current);
  const advance = (ms: number) => {
    current = new Date(current.getTime() + ms);
  };

  const firstId = store.startRequest('model-a', { promptTokensEstimate: 80 });
  let live = store.getRecords()[0]!;
  assert.equal(live.id, firstId);
  assert.equal(live.status, 'streaming');
  assert.equal(live.model, 'model-a');
  assert.equal(live.promptTokens, 80);
  assert.equal(live.completionTokens, 0);
  assert.equal(live.totalTokens, 80);
  assert.equal(live.estimated, true);
  assert.equal(live.ttftMs, undefined);
  assert.equal(live.durationMs, undefined);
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

  // Completed/failed records survive a reload, while in-flight requests do not.
  const restored = new UsageStore(state, () => current);
  assert.deepEqual(restored.getRecords(), records);

  const liveId = store.startRequest('model-d', { promptTokensEstimate: 7 });
  assert.equal(store.getRecords().length, 4);
  const reloadedWhileStreaming = new UsageStore(state, () => current);
  assert.equal(reloadedWhileStreaming.getRecords().length, 3);
  store.failRequest(liveId, 'cancelled');
  assert.equal(store.getRecords()[0]!.status, 'cancelled');

  // A new local day resets records along with aggregates.
  current = new Date(2026, 11, 18, 0, 0, 1);
  assert.deepEqual(store.getRecords(), []);
  assert.equal(store.getToday().requests, 0);
  assert.equal(store.getToday().totalTokens, 0);
  assert.equal(new UsageStore(state, () => current).getRecords().length, 0);
});

test('UsageStore caps stored request records at 500', () => {
  const state = new FakeMemento() as unknown as Memento;
  let current = new Date(2026, 11, 17, 12, 0, 0);
  const store = new UsageStore(state, () => current);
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
