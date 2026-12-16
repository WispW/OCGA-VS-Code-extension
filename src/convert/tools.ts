import type { ChatToolLike, OpenAIToolDefinition } from './types';

const EMPTY_PARAMETERS = { type: 'object', properties: {} };

export function convertToolsToOpenAI(tools: readonly ChatToolLike[] | undefined): OpenAIToolDefinition[] {
  if (!tools || tools.length === 0) {
    return [];
  }
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.inputSchema ?? EMPTY_PARAMETERS,
    },
  }));
}

export function parseToolCallArguments(rawArguments: string): object {
  const trimmed = rawArguments.trim();
  if (!trimmed) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`模型返回的工具调用参数不是合法 JSON：${detail}`);
  }

  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as object;
  }
  return { value: parsed };
}
