import { normalizeEffortLevel } from '../reasoning-effort';
import { convertMessagesToOpenAI } from './messages';
import { convertToolsToOpenAI } from './tools';
import type {
  ChatCompletionRequestBody,
  ChatToolLike,
  MessageReasoningLookup,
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
  readonly lookupMessageReasoning?: MessageReasoningLookup;
}

export function buildChatCompletionRequest(params: BuildChatRequestParams): ChatCompletionRequestBody {
  const tools = convertToolsToOpenAI(params.tools);
  const effort = normalizeEffortLevel(params.reasoningEffort);

  // DeepSeek's official API requires `reasoning_content` on every assistant
  // history message when a thinking-mode request carries tool definitions.
  const thinkingActive = effort !== undefined && effort !== 'none';
  const includeAssistantReasoning = tools.length > 0 && thinkingActive;
  const messages = convertMessagesToOpenAI(params.messages, {
    lookupReasoning: params.lookupReasoning,
    lookupMessageReasoning: includeAssistantReasoning ? params.lookupMessageReasoning : undefined,
    includeAssistantReasoning,
  });

  const base: ChatCompletionRequestBody = {
    model: params.modelId,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };

  const withTools: ChatCompletionRequestBody =
    tools.length > 0
      ? {
          ...base,
          tools,
          tool_choice: params.toolMode === 'required' ? 'required' : 'auto',
        }
      : base;

  if (!effort) {
    return withTools;
  }
  if (effort === 'none') {
    return { ...withTools, thinking: { type: 'disabled' } };
  }
  return { ...withTools, reasoning_effort: effort };
}
