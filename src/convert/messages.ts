import type {
  ConvertMessagesOptions,
  OpenAIAssistantMessage,
  OpenAIContentPart,
  OpenAIMessage,
  OpenAISystemMessage,
  OpenAIToolCall,
  OpenAIToolMessage,
  RequestMessageLike,
} from './types';

const ROLE_ASSISTANT = 2;
const ROLE_SYSTEM = 3;

type AnyRecord = Record<string, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === 'object' && value !== null;
}

function normalizeContent(content: unknown): readonly unknown[] {
  if (Array.isArray(content)) {
    return content;
  }
  return content === undefined || content === null ? [] : [content];
}

function getTextValue(part: unknown): string | undefined {
  if (typeof part === 'string') {
    return part;
  }
  if (!isRecord(part)) {
    return undefined;
  }
  if (typeof part.value === 'string' && !('mimeType' in part) && !('callId' in part)) {
    return part.value;
  }
  return undefined;
}

/**
 * `vscode.LanguageModelThinkingPart` instances expose `value` plus `id` and
 * `metadata` fields (both optional). Text parts only carry `value`.
 */
function getThinkingTextValue(part: unknown): string | undefined {
  if (!isRecord(part) || !('id' in part || 'metadata' in part)) {
    return undefined;
  }
  if (typeof part.value === 'string') {
    return part.value;
  }
  if (Array.isArray(part.value) && part.value.every((entry) => typeof entry === 'string')) {
    return part.value.join('');
  }
  return undefined;
}

interface DataPartLike {
  readonly mimeType: string;
  readonly data: Uint8Array;
}

function getDataPart(part: unknown): DataPartLike | undefined {
  if (!isRecord(part) || typeof part.mimeType !== 'string') {
    return undefined;
  }
  const data = part.data;
  if (data instanceof Uint8Array) {
    return { mimeType: part.mimeType, data };
  }
  if (data instanceof ArrayBuffer) {
    return { mimeType: part.mimeType, data: new Uint8Array(data) };
  }
  if (Array.isArray(data) && data.every((item) => typeof item === 'number')) {
    return { mimeType: part.mimeType, data: Uint8Array.from(data) };
  }
  return undefined;
}

function isImageDataPart(part: DataPartLike): boolean {
  return /^image\//i.test(part.mimeType);
}

function isTextDataPart(part: DataPartLike): boolean {
  return /^text\//i.test(part.mimeType);
}

function decodeDataPartText(part: DataPartLike): string {
  return new TextDecoder().decode(part.data);
}

function imageDataUrl(part: DataPartLike): string {
  return `data:${part.mimeType};base64,${Buffer.from(part.data).toString('base64')}`;
}

interface ToolCallPartLike {
  readonly callId: string;
  readonly name: string;
  readonly input: unknown;
}

function getToolCallPart(part: unknown): ToolCallPartLike | undefined {
  if (!isRecord(part)) {
    return undefined;
  }
  if (typeof part.callId !== 'string' || typeof part.name !== 'string') {
    return undefined;
  }
  if (!('input' in part) || 'content' in part) {
    return undefined;
  }
  return { callId: part.callId, name: part.name, input: part.input };
}

interface ToolResultPartLike {
  readonly callId: string;
  readonly content: readonly unknown[];
}

function getToolResultPart(part: unknown): ToolResultPartLike | undefined {
  if (!isRecord(part) || typeof part.callId !== 'string') {
    return undefined;
  }
  if (Array.isArray(part.content)) {
    return { callId: part.callId, content: part.content };
  }
  if (typeof part.content === 'string') {
    return { callId: part.callId, content: [part.content] };
  }
  return undefined;
}

function stringifyUnknown(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized : '';
  } catch {
    return String(value);
  }
}

function serializeToolInput(input: unknown): string {
  try {
    const serialized = JSON.stringify(input ?? {});
    return typeof serialized === 'string' ? serialized : '{}';
  } catch {
    return '{}';
  }
}

function convertToolResultContent(content: readonly unknown[]): string {
  const chunks: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      chunks.push(part);
      continue;
    }
    const text = getTextValue(part);
    if (text !== undefined) {
      chunks.push(text);
      continue;
    }
    const data = getDataPart(part);
    if (data) {
      if (isTextDataPart(data)) {
        chunks.push(decodeDataPartText(data));
      } else if (isImageDataPart(data)) {
        chunks.push('[图片]');
      }
      continue;
    }
    if (isRecord(part) && 'value' in part && part.value !== undefined) {
      chunks.push(stringifyUnknown(part.value));
      continue;
    }
    if (isRecord(part) && typeof part.text === 'string') {
      chunks.push(part.text);
    }
  }
  return chunks.join('\n');
}

function convertSystemMessage(message: RequestMessageLike): OpenAISystemMessage {
  const textChunks: string[] = [];
  for (const part of normalizeContent(message.content)) {
    const text = getTextValue(part);
    if (text !== undefined) {
      textChunks.push(text);
      continue;
    }
    const data = getDataPart(part);
    if (data && isTextDataPart(data)) {
      textChunks.push(decodeDataPartText(data));
    }
  }
  return { role: 'system', content: textChunks.join('') };
}

function convertUserMessage(message: RequestMessageLike): OpenAIMessage[] {
  const converted: OpenAIMessage[] = [];
  const textChunks: string[] = [];
  const images: string[] = [];

  for (const part of normalizeContent(message.content)) {
    const toolResult = getToolResultPart(part);
    if (toolResult) {
      const toolMessage: OpenAIToolMessage = {
        role: 'tool',
        tool_call_id: toolResult.callId,
        content: convertToolResultContent(toolResult.content),
      };
      converted.push(toolMessage);
      continue;
    }

    const text = getTextValue(part);
    if (text !== undefined) {
      textChunks.push(text);
      continue;
    }

    const data = getDataPart(part);
    if (data) {
      if (isImageDataPart(data)) {
        images.push(imageDataUrl(data));
      } else if (isTextDataPart(data)) {
        textChunks.push(decodeDataPartText(data));
      }
    }
  }

  const text = textChunks.join('');
  if (images.length === 0) {
    if (text.length > 0 || converted.length === 0) {
      converted.push({ role: 'user', content: text });
    }
  } else {
    const content: OpenAIContentPart[] = [];
    if (text.length > 0) {
      content.push({ type: 'text', text });
    }
    for (const url of images) {
      content.push({ type: 'image_url', image_url: { url } });
    }
    converted.push({ role: 'user', content });
  }

  return converted;
}

function convertAssistantMessage(
  message: RequestMessageLike,
  options: ConvertMessagesOptions,
): OpenAIAssistantMessage {
  const textChunks: string[] = [];
  const thinkingChunks: string[] = [];
  const toolCalls: OpenAIToolCall[] = [];
  let reasoningContent: string | undefined;

  for (const part of normalizeContent(message.content)) {
    const thinking = getThinkingTextValue(part);
    if (thinking !== undefined) {
      if (thinking.length > 0) {
        thinkingChunks.push(thinking);
      }
      continue;
    }

    const text = getTextValue(part);
    if (text !== undefined) {
      textChunks.push(text);
      continue;
    }

    const data = getDataPart(part);
    if (data) {
      if (isTextDataPart(data)) {
        textChunks.push(decodeDataPartText(data));
      }
      continue;
    }

    const toolCall = getToolCallPart(part);
    if (toolCall) {
      const id = toolCall.callId || `ocga_call_${toolCalls.length + 1}`;
      const convertedCall: OpenAIToolCall = {
        id,
        type: 'function',
        function: {
          name: toolCall.name,
          arguments: serializeToolInput(toolCall.input),
        },
      };
      toolCalls.push(convertedCall);
      if (reasoningContent === undefined && options.lookupReasoning) {
        reasoningContent = options.lookupReasoning(id);
      }
    }
  }

  const text = textChunks.join('');
  if (reasoningContent === undefined && text.length > 0 && options.lookupMessageReasoning) {
    reasoningContent = options.lookupMessageReasoning(text);
  }
  if (reasoningContent === undefined && thinkingChunks.length > 0) {
    reasoningContent = thinkingChunks.join('');
  }

  const includeAssistantReasoning = options.includeAssistantReasoning === true;
  const reasoningFields =
    includeAssistantReasoning
      ? { reasoning_content: reasoningContent ?? '' }
      : reasoningContent !== undefined && toolCalls.length > 0
        ? { reasoning_content: reasoningContent }
        : {};

  const assistantMessage: OpenAIAssistantMessage = {
    role: 'assistant',
    content: text,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...reasoningFields,
  };
  return assistantMessage;
}

export function convertMessagesToOpenAI(
  messages: readonly RequestMessageLike[],
  options: ConvertMessagesOptions = {},
): OpenAIMessage[] {
  const converted: OpenAIMessage[] = [];
  for (const message of messages) {
    const role = Number(message.role);
    if (role === ROLE_SYSTEM) {
      converted.push(convertSystemMessage(message));
    } else if (role === ROLE_ASSISTANT) {
      converted.push(convertAssistantMessage(message, options));
    } else {
      converted.push(...convertUserMessage(message));
    }
  }
  return converted;
}
