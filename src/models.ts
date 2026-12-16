import type { Memento } from 'vscode';
import { OcgaParseError } from './ocga/errors';

export interface ModelCapabilities {
  readonly imageInput: boolean;
  readonly toolCalling: boolean;
  readonly thinking: boolean;
}

export interface ModelEffortInfo {
  readonly defaultLevel?: string;
  readonly supportedLevels: readonly string[];
  /** Effort levels accepted by Chat Completions, typically including `none`. */
  readonly chatSupportedLevels?: readonly string[];
}

export interface StoredModelInfo {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly created?: number;
  readonly contextWindow: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly capabilities: ModelCapabilities;
  readonly effort?: ModelEffortInfo;
}

/**
 * VS Code 1.150 collapses models whose ids are `<id>` and `<id>-fast` into a
 * single model row with a Standard/Fast speed selector. OCGA exposes
 * `deepseek-v4.1-flash` and `deepseek-v4.1-flash-fast` as two independent
 * models, so provider-facing ids get a suffix that never ends in `-fast`;
 * the real OCGA model id is recovered when building chat requests.
 */
const CHAT_MODEL_ID_SUFFIX = '@ocga';

export function toChatModelId(upstreamModelId: string): string {
  return `${upstreamModelId}${CHAT_MODEL_ID_SUFFIX}`;
}

export function fromChatModelId(chatModelId: string): string {
  return chatModelId.endsWith(CHAT_MODEL_ID_SUFFIX)
    ? chatModelId.slice(0, -CHAT_MODEL_ID_SUFFIX.length)
    : chatModelId;
}

/**
 * OCGA advertises 1,000,000 context / 384,000 output. VS Code chat works best
 * with input+output bounded by the context window, so we cap client output at
 * 100,000 and derive input from the remaining context (900,000 for current
 * DeepSeek V4.1 Flash models, matching OCGA's own Copilot snippet).
 */
export const CLIENT_MAX_OUTPUT_TOKENS = 100_000;
const FALLBACK_CONTEXT_WINDOW = 1_000_000;
const FALLBACK_MAX_OUTPUT_TOKENS = 384_000;

const DEFAULT_EFFORT: ModelEffortInfo = {
  defaultLevel: 'high',
  supportedLevels: ['low', 'high', 'max'],
  chatSupportedLevels: ['none', 'low', 'high', 'max'],
};

export const DEFAULT_MODELS: readonly StoredModelInfo[] = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    description: 'DeepSeek V4.1 Flash：1M 上下文，支持工具调用、图片输入、流式输出与思考模式。',
    created: 1792195200,
    contextWindow: 1_000_000,
    maxInputTokens: 900_000,
    maxOutputTokens: 100_000,
    capabilities: { imageInput: true, toolCalling: true, thinking: true },
    effort: DEFAULT_EFFORT,
  },
  {
    id: 'deepseek-v4.1-flash-fast',
    name: 'DeepSeek V4.1 Flash Fast',
    description: 'DeepSeek V4.1 Flash Fast：更高吞吐的 V4.1 Flash 变体，1M 上下文，支持工具调用、图片输入、流式输出与思考模式。',
    created: 1797434841,
    contextWindow: 1_000_000,
    maxInputTokens: 900_000,
    maxOutputTokens: 100_000,
    capabilities: { imageInput: true, toolCalling: true, thinking: true },
    effort: DEFAULT_EFFORT,
  },
];

type AnyRecord = Record<string, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === 'object' && value !== null;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function firstBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === 'boolean') {
      return value;
    }
  }
  return undefined;
}

function firstStringArray(...values: unknown[]): string[] | undefined {
  for (const value of values) {
    if (!Array.isArray(value)) {
      continue;
    }
    const strings = value
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim().toLowerCase());
    if (strings.length > 0) {
      return strings;
    }
  }
  return undefined;
}

function collectStrings(...values: unknown[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    if (!Array.isArray(value)) {
      continue;
    }
    for (const item of value) {
      if (typeof item === 'string') {
        result.push(item.toLowerCase());
      }
    }
  }
  return result;
}

function supportsChatCompletions(endpoints: unknown): boolean {
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    return true;
  }
  return endpoints.some(
    (endpoint) => typeof endpoint === 'string' && /(?:^|\/)chat\/completions\/?$/i.test(endpoint.trim()),
  );
}

export function parseModelsResponse(raw: unknown): StoredModelInfo[] {
  if (!isRecord(raw) || !Array.isArray(raw.data)) {
    throw new OcgaParseError('OCGA /v1/models 返回格式异常：缺少 data 数组');
  }

  const models: StoredModelInfo[] = [];
  const seenIds = new Set<string>();

  for (const item of raw.data) {
    if (!isRecord(item)) {
      continue;
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seenIds.has(id)) {
      continue;
    }
    if (!supportsChatCompletions(item.endpoints)) {
      continue;
    }

    const capabilities = isRecord(item.capabilities) ? item.capabilities : undefined;
    const architecture = isRecord(item.architecture) ? item.architecture : undefined;
    const modalities = isRecord(item.modalities) ? item.modalities : undefined;
    const limit = isRecord(item.limit) ? item.limit : undefined;
    const topProvider = isRecord(item.top_provider) ? item.top_provider : undefined;
    const reasoning = isRecord(item.reasoning) ? item.reasoning : undefined;
    const effort = isRecord(item.effort) ? item.effort : undefined;

    const contextWindow =
      positiveNumber(item.context_window) ??
      positiveNumber(item.context_length) ??
      positiveNumber(item.max_input_tokens) ??
      positiveNumber(limit?.context) ??
      FALLBACK_CONTEXT_WINDOW;

    const rawMaxOutput =
      positiveNumber(item.max_output_tokens) ??
      positiveNumber(item.max_completion_tokens) ??
      positiveNumber(item.max_tokens) ??
      positiveNumber(limit?.output) ??
      positiveNumber(topProvider?.max_completion_tokens) ??
      FALLBACK_MAX_OUTPUT_TOKENS;

    const rawMaxInput =
      positiveNumber(item.max_input_tokens) ??
      positiveNumber(item.context_length) ??
      positiveNumber(limit?.input) ??
      contextWindow;

    const maxOutputTokens = Math.max(
      1,
      Math.min(CLIENT_MAX_OUTPUT_TOKENS, rawMaxOutput, Math.max(1, contextWindow - 1)),
    );
    const maxInputTokens = Math.max(1, Math.min(rawMaxInput, contextWindow - maxOutputTokens));

    const inputModalities = collectStrings(architecture?.input_modalities, modalities?.input);
    const modalityString = typeof architecture?.modality === 'string' ? architecture.modality : '';
    const inputSideOfModality = modalityString.split('->')[0] ?? '';
    const hasImageModality = inputModalities.includes('image') || /image/i.test(inputSideOfModality);

    const toolCalling = firstBoolean(capabilities?.tool_calling, item.supports_function_calling, item.tool_call) ?? false;
    const imageInput = firstBoolean(capabilities?.vision, item.supports_vision) ?? hasImageModality;
    const thinking = firstBoolean(capabilities?.thinking, item.supports_reasoning) ?? false;

    const model: StoredModelInfo = {
      id,
      name: firstString(item.display_name, item.name, item.id) ?? id,
      description: typeof item.description === 'string' ? item.description : undefined,
      created: positiveNumber(item.created),
      contextWindow,
      maxInputTokens,
      maxOutputTokens,
      capabilities: { imageInput, toolCalling, thinking },
    };

    const defaultLevel = firstString(reasoning?.default_effort, effort?.default_level)?.toLowerCase();
    const supportedLevels = firstStringArray(reasoning?.supported_efforts, effort?.supported_levels);
    const chatSupportedLevels = firstStringArray(reasoning?.chat_supported_efforts);
    if (defaultLevel || supportedLevels || chatSupportedLevels) {
      models.push({
        ...model,
        effort: {
          ...(defaultLevel ? { defaultLevel } : {}),
          supportedLevels: supportedLevels ?? [],
          ...(chatSupportedLevels ? { chatSupportedLevels } : {}),
        },
      });
    } else {
      models.push(model);
    }
    seenIds.add(id);
  }

  if (models.length === 0) {
    throw new OcgaParseError('OCGA /v1/models 未返回可用于 Chat Completions 的模型');
  }
  return models;
}

export interface CatalogSnapshot {
  readonly source: 'cache' | 'default';
  readonly models: readonly StoredModelInfo[];
  readonly fetchedAt?: number;
}

interface StoredCatalog {
  readonly baseUrl: string;
  readonly fetchedAt: number;
  readonly models: readonly StoredModelInfo[];
}

const CATALOG_STATE_KEY = 'ocga.modelCatalog.v1';

function isStoredModelInfo(value: unknown): value is StoredModelInfo {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.id !== 'string' || typeof value.name !== 'string') {
    return false;
  }
  if (typeof value.contextWindow !== 'number' || typeof value.maxInputTokens !== 'number' || typeof value.maxOutputTokens !== 'number') {
    return false;
  }
  if (!isRecord(value.capabilities)) {
    return false;
  }
  const capabilities = value.capabilities;
  return (
    typeof capabilities.imageInput === 'boolean' &&
    typeof capabilities.toolCalling === 'boolean' &&
    typeof capabilities.thinking === 'boolean'
  );
}

export class ModelCatalog {
  constructor(private readonly state: Memento) {}

  getSnapshot(baseUrl: string): CatalogSnapshot {
    const stored = this.state.get<StoredCatalog>(CATALOG_STATE_KEY);
    if (
      stored &&
      stored.baseUrl === baseUrl &&
      Array.isArray(stored.models) &&
      stored.models.length > 0 &&
      stored.models.every(isStoredModelInfo)
    ) {
      return { source: 'cache', models: stored.models, fetchedAt: stored.fetchedAt };
    }
    return { source: 'default', models: DEFAULT_MODELS };
  }

  findModel(baseUrl: string, modelId: string): StoredModelInfo | undefined {
    return this.getSnapshot(baseUrl).models.find((model) => model.id === modelId);
  }

  async save(baseUrl: string, models: readonly StoredModelInfo[]): Promise<void> {
    if (models.length === 0) {
      throw new OcgaParseError('无法保存空的模型列表');
    }
    const catalog: StoredCatalog = {
      baseUrl,
      fetchedAt: Date.now(),
      models: [...models],
    };
    await this.state.update(CATALOG_STATE_KEY, catalog);
  }
}
