import type { StoredModelInfo } from './models';
import { effortDescription, effortLabel, normalizeEffortLevel } from './reasoning-effort';

export interface ModelConfigurationSchemaProperty {
  readonly type: 'string';
  readonly title: string;
  readonly enum: readonly string[];
  readonly enumItemLabels: readonly string[];
  readonly enumDescriptions: readonly string[];
  readonly default: string;
  readonly group: 'navigation';
}

export interface ModelConfigurationSchema {
  readonly properties: Readonly<Record<string, ModelConfigurationSchemaProperty>>;
}

/**
 * Returns the thinking levels exposed to VS Code/Copilot for this model.
 * `chat_supported_efforts` already accounts for `none` (mapped to
 * `thinking.type=disabled` on Chat Completions). Older/cached model records
 * without that field fall back to `supported_efforts` plus `none`, which is
 * how OCGA exposes disabled thinking for chat requests.
 */
export function getModelEffortLevels(model: StoredModelInfo): readonly string[] {
  if (!model.capabilities.thinking) {
    return [];
  }
  const chatLevels = model.effort?.chatSupportedLevels;
  if (chatLevels && chatLevels.length > 0) {
    return chatLevels;
  }
  const supported = model.effort?.supportedLevels;
  if (!supported || supported.length === 0) {
    return [];
  }
  return supported.includes('none') ? supported : ['none', ...supported];
}

export function getDefaultModelEffort(
  model: StoredModelInfo,
  levels: readonly string[] = getModelEffortLevels(model),
): string | undefined {
  if (levels.length === 0) {
    return undefined;
  }
  const defaultLevel = normalizeEffortLevel(model.effort?.defaultLevel);
  if (defaultLevel && levels.includes(defaultLevel)) {
    return defaultLevel;
  }
  if (levels.includes('high')) {
    return 'high';
  }
  return levels[0];
}

/**
 * Per-model configuration schema rendered by Copilot/Chat in the model
 * picker. This intentionally only declares reasoning effort; separate models
 * (e.g. flash vs flash-fast) stay distinct model IDs rather than service tiers.
 */
export function buildModelConfigurationSchema(model: StoredModelInfo): ModelConfigurationSchema | undefined {
  const levels = getModelEffortLevels(model);
  if (levels.length === 0) {
    return undefined;
  }
  const defaultEffort = getDefaultModelEffort(model, levels);
  if (!defaultEffort) {
    return undefined;
  }
  return {
    properties: {
      reasoningEffort: {
        type: 'string',
        title: '思考强度',
        enum: levels,
        enumItemLabels: levels.map((level) => effortLabel(level)),
        enumDescriptions: levels.map((level) => effortDescription(level)),
        default: defaultEffort,
        group: 'navigation',
      },
    },
  };
}

export function readModelConfigurationEffort(modelConfiguration: unknown): string | undefined {
  if (typeof modelConfiguration !== 'object' || modelConfiguration === null) {
    return undefined;
  }
  return normalizeEffortLevel((modelConfiguration as Record<string, unknown>).reasoningEffort);
}

export function resolveModelEffort(
  model: StoredModelInfo | undefined,
  modelConfiguration: unknown,
): string | undefined {
  if (!model) {
    return readModelConfigurationEffort(modelConfiguration);
  }
  const levels = getModelEffortLevels(model);
  if (levels.length === 0) {
    return undefined;
  }
  const requested = readModelConfigurationEffort(modelConfiguration);
  if (requested && levels.includes(requested)) {
    return requested;
  }
  return getDefaultModelEffort(model, levels);
}
