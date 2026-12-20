import * as path from 'node:path';
import { getModelEffortLevels } from './model-config';
import type { StoredModelInfo } from './models';

export const COPILOT_CUSTOM_ENDPOINT_VENDOR = 'customendpoint';
export const COPILOT_PROVIDER_GROUP_NAME = 'OCGA';
export const COPILOT_API_KEY_INPUT = '${input:ocgaApiKey}';

export interface CopilotCustomEndpointModel {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly toolCalling: boolean;
  readonly vision: boolean;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly thinking: boolean;
  readonly supportsReasoningEffort?: readonly string[];
  readonly reasoningEffortFormat?: 'chat-completions';
}

export interface CopilotProviderGroup {
  readonly name: string;
  readonly vendor: typeof COPILOT_CUSTOM_ENDPOINT_VENDOR;
  readonly apiType: 'chat-completions';
  readonly apiKey: string;
  readonly models: readonly CopilotCustomEndpointModel[];
}

/**
 * The user-level `chatLanguageModels.json` for the current profile. Extension
 * global storage lives at `<profile>/globalStorage/<extension-id>`, so two
 * levels up is the profile directory that holds the language models file.
 */
export function resolveChatLanguageModelsPath(globalStoragePath: string): string {
  return path.resolve(globalStoragePath, '..', '..', 'chatLanguageModels.json');
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const withoutV1 = trimmed.replace(/\/v1$/i, '');
  return `${withoutV1}/v1/chat/completions`;
}

/**
 * Builds the Custom Endpoint provider groups used by the built-in Copilot
 * harness BYOK path. The group is written through
 * `lm.addLanguageModelsProviderGroup`, so the API key is stored by VS Code's
 * own secret storage instead of the JSON file.
 */
export function buildCopilotProviderGroups(
  baseUrl: string,
  models: readonly StoredModelInfo[],
  apiKey: string,
): CopilotProviderGroup[] {
  if (models.length === 0) {
    return [];
  }
  const url = buildChatCompletionsUrl(baseUrl);
  return [
    {
      name: COPILOT_PROVIDER_GROUP_NAME,
      vendor: COPILOT_CUSTOM_ENDPOINT_VENDOR,
      apiType: 'chat-completions',
      apiKey,
      models: models.map((model) => toCustomEndpointModel(model, url)),
    },
  ];
}

/** JSON fallback copied to the clipboard; the key is resolved from an input variable. */
export function buildCopilotFallbackConfig(
  baseUrl: string,
  models: readonly StoredModelInfo[],
): CopilotProviderGroup[] {
  return buildCopilotProviderGroups(baseUrl, models, COPILOT_API_KEY_INPUT);
}

function toCustomEndpointModel(model: StoredModelInfo, url: string): CopilotCustomEndpointModel {
  const effortLevels = [
    ...new Set(getModelEffortLevels(model).filter((level) => level !== 'none')),
  ];
  const thinking = model.capabilities.thinking;
  return {
    id: model.id,
    name: model.name.trim() || model.id,
    url,
    toolCalling: model.capabilities.toolCalling,
    vision: model.capabilities.imageInput,
    maxInputTokens: normalizeTokenLimit(model.maxInputTokens),
    maxOutputTokens: normalizeTokenLimit(model.maxOutputTokens),
    thinking,
    ...(thinking && effortLevels.length > 0
      ? {
          supportsReasoningEffort: effortLevels,
          reasoningEffortFormat: 'chat-completions' as const,
        }
      : {}),
  };
}

function normalizeTokenLimit(value: number): number {
  return Math.max(1, Math.round(value));
}
