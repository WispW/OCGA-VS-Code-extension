import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  buildChatCompletionsUrl,
  buildCopilotFallbackConfig,
  buildCopilotProviderGroups,
  COPILOT_API_KEY_INPUT,
  isHostProxyForwardedRemote,
  requiresCopilotHarness,
  resolveChatLanguageModelsPath,
} from '../src/copilot-harness';
import { DEFAULT_MODELS, type StoredModelInfo } from '../src/models';

test('resolves chatLanguageModels.json from extension global storage', () => {
  const profileDir = path.join(process.cwd(), 'User');
  const globalStorage = path.join(profileDir, 'globalStorage', 'wispw.ocga');
  assert.equal(resolveChatLanguageModelsPath(globalStorage), path.join(profileDir, 'chatLanguageModels.json'));
});

test('requires Copilot Harness config in remote windows and the Agents window', () => {
  assert.equal(requiresCopilotHarness(undefined, false), false);
  assert.equal(requiresCopilotHarness(undefined, true), true);
  assert.equal(requiresCopilotHarness('ssh-remote', false), true);
  assert.equal(requiresCopilotHarness('wsl', true), true);
});

test('detects remote kinds that receive the local proxy configuration', () => {
  assert.equal(isHostProxyForwardedRemote(undefined, []), false);
  assert.equal(isHostProxyForwardedRemote('ssh-remote', ['ssh-remote+ites-test']), false);
  assert.equal(isHostProxyForwardedRemote(undefined, ['wsl+Ubuntu-26.04']), true);
  assert.equal(isHostProxyForwardedRemote('wsl', []), true);
  assert.equal(isHostProxyForwardedRemote('dev-container', []), true);
  assert.equal(isHostProxyForwardedRemote('attached-container', []), true);
  assert.equal(isHostProxyForwardedRemote(undefined, ['attached-container+abc']), true);
});

test('builds chat completions URL without duplicating /v1', () => {
  assert.equal(
    buildChatCompletionsUrl('https://ocga.wennie99s.top/v1'),
    'https://ocga.wennie99s.top/v1/chat/completions',
  );
  assert.equal(
    buildChatCompletionsUrl('https://ocga.wennie99s.top/v1/'),
    'https://ocga.wennie99s.top/v1/chat/completions',
  );
  assert.equal(
    buildChatCompletionsUrl('https://ocga.wennie99s.top'),
    'https://ocga.wennie99s.top/v1/chat/completions',
  );
  assert.equal(
    buildChatCompletionsUrl('https://example.test/prefix/v1'),
    'https://example.test/prefix/v1/chat/completions',
  );
});

test('builds a whitelisted customendpoint provider group for OCGA models', () => {
  const groups = buildCopilotProviderGroups('https://ocga.wennie99s.top/v1', DEFAULT_MODELS, 'ocga_key');
  assert.equal(groups.length, 1);
  const group = groups[0]!;
  assert.deepEqual(Object.keys(group).sort(), ['apiKey', 'apiType', 'models', 'name', 'vendor']);
  assert.equal(group.name, 'OCGA');
  assert.equal(group.vendor, 'customendpoint');
  assert.equal(group.apiType, 'chat-completions');
  assert.equal(group.apiKey, 'ocga_key');
  assert.deepEqual(
    group.models.map((model) => model.id),
    ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-fast'],
  );

  const expectedKeys = [
    'id',
    'maxInputTokens',
    'maxOutputTokens',
    'name',
    'reasoningEffortFormat',
    'supportsReasoningEffort',
    'thinking',
    'toolCalling',
    'url',
    'vision',
  ];
  for (const model of group.models) {
    assert.deepEqual(Object.keys(model).sort(), expectedKeys);
    assert.equal(model.url, 'https://ocga.wennie99s.top/v1/chat/completions');
    assert.equal(model.toolCalling, true);
    assert.equal(model.vision, true);
    assert.equal(model.thinking, true);
    assert.equal(model.maxInputTokens, 900_000);
    assert.equal(model.maxOutputTokens, 100_000);
    assert.deepEqual(model.supportsReasoningEffort, ['low', 'high', 'max']);
    assert.equal(model.reasoningEffortFormat, 'chat-completions');
  }
});

test('handles empty model lists, special characters and non-thinking models', () => {
  assert.deepEqual(buildCopilotProviderGroups('https://ocga.wennie99s.top', [], 'key'), []);

  const special: StoredModelInfo = {
    id: 'model/"special"\nline',
    name: '  模型 "A" & <B>  ',
    contextWindow: 1000,
    maxInputTokens: 900.4,
    maxOutputTokens: 99.6,
    capabilities: { imageInput: false, toolCalling: false, thinking: false },
  };
  const groups = buildCopilotProviderGroups('https://example.test', [special], 'key');
  const model = groups[0]!.models[0]!;
  assert.equal(model.id, special.id);
  assert.equal(model.name, '模型 "A" & <B>');
  assert.equal(model.toolCalling, false);
  assert.equal(model.vision, false);
  assert.equal(model.thinking, false);
  assert.equal(model.maxInputTokens, 900);
  assert.equal(model.maxOutputTokens, 100);
  assert.equal('supportsReasoningEffort' in model, false);
  assert.equal('reasoningEffortFormat' in model, false);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(groups)));

  const thinkingWithoutEfforts: StoredModelInfo = {
    id: 'plain-thinking',
    name: '',
    contextWindow: 1000,
    maxInputTokens: 500,
    maxOutputTokens: 500,
    capabilities: { imageInput: true, toolCalling: true, thinking: true },
  };
  const thinkingModel = buildCopilotProviderGroups('https://example.test', [thinkingWithoutEfforts], 'key')[0]!
    .models[0]!;
  assert.equal(thinkingModel.name, 'plain-thinking');
  assert.equal(thinkingModel.thinking, true);
  assert.equal('supportsReasoningEffort' in thinkingModel, false);
});

test('fallback config uses an input variable instead of a raw API key', () => {
  const groups = buildCopilotFallbackConfig('https://ocga.wennie99s.top/v1', DEFAULT_MODELS);
  assert.equal(groups[0]!.apiKey, COPILOT_API_KEY_INPUT);
  assert.equal(groups[0]!.apiKey, '${input:ocgaApiKey}');
  assert.equal(groups[0]!.models.length, 2);
});
