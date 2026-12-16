import { normalizeEffortLevel } from '../reasoning-effort';
import { convertMessagesToOpenAI } from './messages';
import { convertToolsToOpenAI } from './tools';
import type {
  ChatCompletionRequestBody,
  ChatToolLike,
  ReasoningLookup,
  RequestMessageLike,
} from './types';

export interface BuildChatRequestParams {
  readonly modelId: string;
  readonly messages: readonly RequestMessageLike[];
  readonly tools?: readonly ChatToolLike[] | undefined;
  readonly toolMode: 'auto' | 'required';
  /** Effort selected in Copilot model configuration, or the model's default. */
  readonly reasoningEffort?: string | undefined;
  readonly lookupReasoning?: ReasoningLookup;
}

export function buildChatCompletionRequest(params: BuildChatRequestParams): ChatCompletionRequestBody {
  const messages = convertMessagesToOpenAI(params.messages, params.lookupReasoning);
  const tools = convertToolsToOpenAI(params.tools);

  const base: ChatCompletionRequestBody = {
    model: params.modelId,
    messages,
    stream: true,
  };

  const withTools: ChatCompletionRequestBody =
    tools.length > 0
      ? {
          ...base,
          tools,
          tool_choice: params.toolMode === 'required' ? 'required' : 'auto',
        }
      : base;

  const effort = normalizeEffortLevel(params.reasoningEffort);
  if (!effort) {
    return withTools;
  }
  if (effort === 'none') {
    return { ...withTools, thinking: { type: 'disabled' } };
  }
  return { ...withTools, reasoning_effort: effort };
}
