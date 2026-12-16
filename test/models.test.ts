import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MODELS,
  ModelCatalog,
  fromChatModelId,
  parseModelsResponse,
  toChatModelId,
  type StoredModelInfo,
} from '../src/models';
import { OcgaParseError } from '../src/ocga/errors';
import type { Memento } from 'vscode';

const fixture = {
  object: 'list',
  data: [
    {
      id: 'deepseek-v4.1-flash',
      object: 'model',
      created: 1792195200,
      name: 'DeepSeek V4.1 Flash',
      display_name: 'DeepSeek V4.1 Flash',
      description: 'DeepSeek V4.1 Flash：1M 上下文，支持工具调用、图片输入、流式输出与思考模式。',
      endpoints: ['/v1/chat/completions', '/v1/responses'],
      context_window: 1_000_000,
      context_length: 1_000_000,
      max_input_tokens: 1_000_000,
      max_output_tokens: 384_000,
      max_completion_tokens: 384_000,
      limit: { context: 1_000_000, input: 1_000_000, output: 384_000 },
      architecture: { modality: 'text+image->text', input_modalities: ['text', 'image'] },
      capabilities: {
        tool_calling: true,
        vision: true,
        thinking: true,
        streaming: true,
        reasoning: true,
        parallel_tool_calls: true,
      },
      reasoning: {
        default_effort: 'high',
        supported_efforts: ['low', 'high', 'max'],
        chat_supported_efforts: ['none', 'low', 'high', 'max'],
      },
      effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
    },
    {
      id: 'deepseek-v4.1-flash-fast',
      display_name: 'DeepSeek V4.1 Flash Fast',
      description: '更高吞吐变体',
      created: 1797434841,
      endpoints: ['/v1/chat/completions', '/v1/responses'],
      context_window: 1_000_000,
      max_input_tokens: 1_000_000,
      max_output_tokens: 384_000,
      capabilities: { tool_calling: true, vision: true, thinking: true },
      reasoning: { default_effort: 'high', supported_efforts: ['low', 'high', 'max'] },
    },
    {
      id: 'responses-only',
      display_name: 'Responses Only',
      endpoints: ['/v1/responses'],
      capabilities: { tool_calling: true, thinking: true },
    },
  ],
};

test('parses OCGA /v1/models response and caps client token limits', () => {
  const models = parseModelsResponse(fixture);
  assert.equal(models.length, 2);

  const flash = models[0]!;
  assert.equal(flash.id, 'deepseek-v4.1-flash');
  assert.equal(flash.name, 'DeepSeek V4.1 Flash');
  assert.equal(flash.created, 1792195200);
  assert.equal(flash.contextWindow, 1_000_000);
  assert.equal(flash.maxInputTokens, 900_000);
  assert.equal(flash.maxOutputTokens, 100_000);
  assert.deepEqual(flash.capabilities, { imageInput: true, toolCalling: true, thinking: true });
  assert.deepEqual(flash.effort, {
    defaultLevel: 'high',
    supportedLevels: ['low', 'high', 'max'],
    chatSupportedLevels: ['none', 'low', 'high', 'max'],
  });

  const fast = models[1]!;
  assert.equal(fast.id, 'deepseek-v4.1-flash-fast');
  assert.equal(fast.name, 'DeepSeek V4.1 Flash Fast');
});

test('handles minimal model objects and duplicates', () => {
  const models = parseModelsResponse({
    data: [
      { id: 'minimal-model' },
      { id: 'minimal-model' },
      { id: '' },
      'not-an-object',
    ],
  });
  assert.equal(models.length, 1);
  const model = models[0]!;
  assert.equal(model.id, 'minimal-model');
  assert.equal(model.name, 'minimal-model');
  assert.equal(model.contextWindow, 1_000_000);
  assert.equal(model.maxInputTokens, 900_000);
  assert.equal(model.maxOutputTokens, 100_000);
  assert.deepEqual(model.capabilities, { imageInput: false, toolCalling: false, thinking: false });
});

test('adapts token limits for smaller context windows', () => {
  const models = parseModelsResponse({
    data: [
      {
        id: 'small-model',
        context_window: 128_000,
        max_input_tokens: 128_000,
        max_output_tokens: 8_192,
        capabilities: { tool_calling: true, vision: false, thinking: true },
      },
    ],
  });
  const model = models[0]!;
  assert.equal(model.maxOutputTokens, 8_192);
  assert.equal(model.maxInputTokens, 119_808);
});

test('skips models without chat completions endpoint', () => {
  assert.throws(
    () => parseModelsResponse({ data: [{ id: 'only-responses', endpoints: ['/v1/responses'] }] }),
    OcgaParseError,
  );
  assert.throws(() => parseModelsResponse({ data: 'oops' }), OcgaParseError);
  assert.throws(() => parseModelsResponse({ data: [] }), OcgaParseError);
});

test('derives image input from modalities when capability flags are missing', () => {
  const models = parseModelsResponse({
    data: [
      {
        id: 'modality-model',
        architecture: { input_modalities: ['text', 'image'] },
        modalities: { input: ['text', 'image'] },
      },
    ],
  });
  assert.equal(models[0]!.capabilities.imageInput, true);
});

class FakeMemento {
  private readonly store = new Map<string, unknown>();

  keys(): readonly string[] {
    return [...this.store.keys()];
  }

  get<T>(key: string, defaultValue?: T): T | undefined {
    if (this.store.has(key)) {
      return this.store.get(key) as T;
    }
    return defaultValue;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.store.delete(key);
    } else {
      this.store.set(key, value);
    }
  }
}

test('ModelCatalog uses defaults until manually updated for a base URL', async () => {
  const memento = new FakeMemento() as unknown as Memento;
  const catalog = new ModelCatalog(memento);
  const baseUrl = 'http://127.0.0.1:8787';

  const initial = catalog.getSnapshot(baseUrl);
  assert.equal(initial.source, 'default');
  assert.equal(initial.models.length, DEFAULT_MODELS.length);
  assert.equal(catalog.findModel(baseUrl, 'deepseek-v4.1-flash-fast')?.name, 'DeepSeek V4.1 Flash Fast');

  const updated: StoredModelInfo[] = [
    {
      id: 'custom-model',
      name: 'Custom Model',
      contextWindow: 1_000_000,
      maxInputTokens: 900_000,
      maxOutputTokens: 100_000,
      capabilities: { imageInput: false, toolCalling: true, thinking: false },
    },
  ];
  await catalog.save(baseUrl, updated);

  const cached = catalog.getSnapshot(baseUrl);
  assert.equal(cached.source, 'cache');
  assert.deepEqual(cached.models, updated);
  assert.equal(typeof cached.fetchedAt, 'number');

  const otherBaseUrl = catalog.getSnapshot('http://other-host:8787');
  assert.equal(otherBaseUrl.source, 'default');

  await assert.rejects(() => catalog.save(baseUrl, []), OcgaParseError);
});

test('chat model ids keep flash and flash-fast as separate models', () => {
  const ids = ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-fast'].map(toChatModelId);
  assert.deepEqual(ids, ['deepseek-v4.1-flash@ocga', 'deepseek-v4.1-flash-fast@ocga']);
  // VS Code 1.150 pairs `<id>` with `<id>-fast` into one Speed variant; no id may end with -fast.
  assert.equal(ids.some((id) => id.endsWith('-fast')), false);
  assert.deepEqual(ids.map(fromChatModelId), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-fast']);
  assert.equal(fromChatModelId('plain-model'), 'plain-model');
});
