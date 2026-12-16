import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildModelConfigurationSchema,
  getDefaultModelEffort,
  getModelEffortLevels,
  readModelConfigurationEffort,
  resolveModelEffort,
} from '../src/model-config';
import { DEFAULT_MODELS, type StoredModelInfo } from '../src/models';

const baseModel: StoredModelInfo = {
  id: 'demo-model',
  name: 'Demo Model',
  contextWindow: 1_000_000,
  maxInputTokens: 900_000,
  maxOutputTokens: 100_000,
  capabilities: { imageInput: true, toolCalling: true, thinking: true },
  effort: {
    defaultLevel: 'high',
    supportedLevels: ['low', 'high', 'max'],
    chatSupportedLevels: ['none', 'low', 'high', 'max'],
  },
};

test('builds Copilot model configuration schema with only reasoningEffort', () => {
  const schema = buildModelConfigurationSchema(DEFAULT_MODELS[0]!);
  assert.ok(schema);
  assert.deepEqual(Object.keys(schema.properties), ['reasoningEffort']);

  const property = schema.properties.reasoningEffort!;
  assert.equal(property.type, 'string');
  assert.equal(property.title, '思考强度');
  assert.deepEqual(property.enum, ['none', 'low', 'high', 'max']);
  assert.deepEqual(property.enumItemLabels, ['关闭思考', '低', '高', '最高']);
  assert.equal(property.enumDescriptions.length, 4);
  assert.equal(property.default, 'high');
  assert.equal(property.group, 'navigation');
});

test('falls back to supported levels plus none when chat_supported_efforts is missing', () => {
  const legacy: StoredModelInfo = {
    ...baseModel,
    effort: { defaultLevel: 'high', supportedLevels: ['low', 'high', 'max'] },
  };
  assert.deepEqual(getModelEffortLevels(legacy), ['none', 'low', 'high', 'max']);
  assert.equal(getDefaultModelEffort(legacy), 'high');
  assert.deepEqual(buildModelConfigurationSchema(legacy)?.properties.reasoningEffort?.enum, [
    'none',
    'low',
    'high',
    'max',
  ]);
});

test('does not expose reasoning settings for non-thinking models', () => {
  const noThinking: StoredModelInfo = {
    ...baseModel,
    capabilities: { ...baseModel.capabilities, thinking: false },
  };
  assert.deepEqual(getModelEffortLevels(noThinking), []);
  assert.equal(buildModelConfigurationSchema(noThinking), undefined);
  assert.equal(resolveModelEffort(noThinking, { reasoningEffort: 'none' }), undefined);
});

test('resolves effort selected in Copilot model configuration', () => {
  assert.equal(readModelConfigurationEffort({ reasoningEffort: ' LOW ' }), 'low');
  assert.equal(readModelConfigurationEffort(null), undefined);
  assert.equal(readModelConfigurationEffort({}), undefined);

  assert.equal(resolveModelEffort(baseModel, { reasoningEffort: 'none' }), 'none');
  assert.equal(resolveModelEffort(baseModel, { reasoningEffort: 'low' }), 'low');
  assert.equal(resolveModelEffort(baseModel, { reasoningEffort: 'max' }), 'max');
  // Unknown or unsupported values fall back to the model's declared default.
  assert.equal(resolveModelEffort(baseModel, { reasoningEffort: 'medium' }), 'high');
  // Only reasoningEffort is honored; service tier is not a supported configuration.
  assert.equal(resolveModelEffort(baseModel, { serviceTier: 'fast' }), 'high');
  assert.equal(resolveModelEffort(baseModel, undefined), 'high');
  assert.equal(resolveModelEffort(undefined, { reasoningEffort: 'low' }), 'low');
  assert.equal(resolveModelEffort(undefined, undefined), undefined);
});
