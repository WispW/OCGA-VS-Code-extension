import { OcgaParseError, OcgaStreamError } from '../ocga/errors';
import { mergeUsagePayload } from '../usages';

export interface RawToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface ChatStreamResult {
  readonly reasoningContent: string;
  readonly toolCalls: RawToolCall[];
  readonly finishReason?: string;
  readonly usage?: unknown;
}

export interface ChatStreamCallbacks {
  readonly onText?: (text: string) => void;
  readonly onReasoning?: (text: string) => void;
  readonly onToolCallDelta?: (text: string) => void;
}

interface ToolCallAccumulator {
  readonly index: number;
  id: string;
  name: string;
  arguments: string;
}

type AnyRecord = Record<string, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === 'object' && value !== null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toStreamError(error: AnyRecord): OcgaStreamError {
  const message = typeof error.message === 'string' && error.message.trim() ? error.message.trim() : 'OCGA 流式响应返回错误';
  return new OcgaStreamError(message);
}

function throwIfErrorPayload(payload: AnyRecord): void {
  if (typeof payload.error === 'string' && payload.error.trim()) {
    throw new OcgaStreamError(payload.error.trim());
  }
  if (isRecord(payload.error)) {
    throw toStreamError(payload.error);
  }
}

function emitContent(content: unknown, callbacks: ChatStreamCallbacks): void {
  if (typeof content === 'string') {
    if (content.length > 0) {
      callbacks.onText?.(content);
    }
    return;
  }
  if (!Array.isArray(content)) {
    return;
  }
  for (const part of content) {
    if (typeof part === 'string' && part.length > 0) {
      callbacks.onText?.(part);
    } else if (isRecord(part) && typeof part.text === 'string' && part.text.length > 0) {
      callbacks.onText?.(part.text);
    }
  }
}

/**
 * Accumulates OpenAI-compatible Chat Completions streaming chunks: text deltas,
 * reasoning deltas and incremental tool call arguments.
 */
export class ChatCompletionStreamParser {
  private readonly toolCallsByIndex = new Map<number, ToolCallAccumulator>();
  private nextSyntheticIndex = 0;
  private reasoningContent = '';
  private finishReason: string | undefined;
  private usage: unknown;
  private done = false;

  constructor(private readonly callbacks: ChatStreamCallbacks = {}) {}

  get isDone(): boolean {
    return this.done;
  }

  handleData(data: string): void {
    const trimmed = data.trim();
    if (!trimmed || this.done) {
      return;
    }
    if (trimmed === '[DONE]') {
      this.done = true;
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch (error) {
      throw new OcgaParseError(`无法解析 OCGA 流式响应：${errorMessage(error)}`);
    }
    if (!isRecord(payload)) {
      throw new OcgaParseError('OCGA 流式响应格式异常');
    }
    throwIfErrorPayload(payload);

    if ('usage' in payload) {
      this.usage = mergeUsagePayload(this.usage, payload.usage);
    }

    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    for (const choice of choices) {
      if (!isRecord(choice)) {
        continue;
      }
      if (typeof choice.finish_reason === 'string') {
        this.finishReason = choice.finish_reason;
      }

      const delta = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : undefined;
      if (!delta) {
        continue;
      }

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        this.reasoningContent += delta.reasoning_content;
        this.callbacks.onReasoning?.(delta.reasoning_content);
      }

      emitContent(delta.content, this.callbacks);

      if (Array.isArray(delta.tool_calls)) {
        this.consumeToolCalls(delta.tool_calls);
      }
    }
  }

  end(): ChatStreamResult {
    const toolCalls = [...this.toolCallsByIndex.values()]
      .sort((a, b) => a.index - b.index)
      .map((accumulator, position) => ({
        id: accumulator.id || `call_${accumulator.index}_${position}`,
        name: accumulator.name,
        arguments: accumulator.arguments,
      }));
    return {
      reasoningContent: this.reasoningContent,
      toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
    };
  }

  private consumeToolCalls(rawToolCalls: unknown[]): void {
    for (const raw of rawToolCalls) {
      if (!isRecord(raw)) {
        continue;
      }
      const fn = isRecord(raw.function) ? raw.function : undefined;
      const rawId = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : undefined;
      const rawName = typeof fn?.name === 'string' ? fn.name : typeof raw.name === 'string' ? raw.name : undefined;
      let rawArguments: string | undefined;
      if (typeof fn?.arguments === 'string') {
        rawArguments = fn.arguments;
      } else if (fn?.arguments !== undefined && fn?.arguments !== null && typeof fn.arguments === 'object') {
        rawArguments = JSON.stringify(fn.arguments);
      }

      let index: number | undefined;
      if (typeof raw.index === 'number' && Number.isInteger(raw.index) && raw.index >= 0) {
        index = raw.index;
      } else if (rawId) {
        for (const accumulator of this.toolCallsByIndex.values()) {
          if (accumulator.id === rawId) {
            index = accumulator.index;
            break;
          }
        }
      }
      if (index === undefined) {
        index = this.nextSyntheticIndex;
      }
      this.nextSyntheticIndex = Math.max(this.nextSyntheticIndex, index + 1);

      let accumulator = this.toolCallsByIndex.get(index);
      if (!accumulator) {
        accumulator = { index, id: '', name: '', arguments: '' };
        this.toolCallsByIndex.set(index, accumulator);
      }
      if (rawId && !accumulator.id) {
        accumulator.id = rawId;
      }
      const isNewName = Boolean(rawName && !accumulator.name);
      if (rawName && !accumulator.name) {
        accumulator.name = rawName;
      }
      if (rawArguments !== undefined) {
        accumulator.arguments += rawArguments;
        const delta = `${isNewName && rawName ? rawName : ''}${rawArguments}`;
        if (delta.length > 0) {
          this.callbacks.onToolCallDelta?.(delta);
        }
      }
    }
  }
}

/**
 * Fallback for compatible endpoints/proxies that return a non-streaming JSON
 * chat completion even when `stream: true` was requested.
 */
export function parseNonStreamingChatResponse(payload: unknown, callbacks: ChatStreamCallbacks = {}): ChatStreamResult {
  if (!isRecord(payload)) {
    throw new OcgaParseError('OCGA 响应格式异常');
  }
  throwIfErrorPayload(payload);

  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const choice = isRecord(choices[0]) ? choices[0] : undefined;
  const message = choice && isRecord(choice.message) ? choice.message : undefined;

  let reasoningContent = '';
  if (message && typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    reasoningContent = message.reasoning_content;
    callbacks.onReasoning?.(reasoningContent);
  }
  if (message) {
    emitContent(message.content, callbacks);
  }

  const toolCalls: RawToolCall[] = [];
  if (message && Array.isArray(message.tool_calls)) {
    let index = 0;
    for (const raw of message.tool_calls) {
      if (!isRecord(raw)) {
        continue;
      }
      const fn = isRecord(raw.function) ? raw.function : undefined;
      const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `call_${index}`;
      const name = typeof fn?.name === 'string' ? fn.name : '';
      let args = '';
      if (typeof fn?.arguments === 'string') {
        args = fn.arguments;
      } else if (fn?.arguments !== undefined && fn?.arguments !== null) {
        args = JSON.stringify(fn.arguments);
      }
      toolCalls.push({ id, name, arguments: args });
      index += 1;
    }
  }

  return {
    reasoningContent,
    toolCalls,
    finishReason: choice && typeof choice.finish_reason === 'string' ? choice.finish_reason : undefined,
    usage: payload.usage,
  };
}
