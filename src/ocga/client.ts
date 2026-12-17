import {
  ChatCompletionStreamParser,
  parseNonStreamingChatResponse,
  type ChatStreamCallbacks,
  type ChatStreamResult,
} from '../convert/stream';
import type { ChatCompletionRequestBody } from '../convert/types';
import {
  OcgaCancelledError,
  OcgaError,
  OcgaNetworkError,
  OcgaParseError,
  OcgaRequestError,
} from './errors';
import { SseParser } from './sse';

export interface OcgaClientOptions {
  readonly userAgent: string;
}

export interface StreamChatOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly body: ChatCompletionRequestBody;
  readonly signal: AbortSignal;
  readonly onText?: (text: string) => void;
  readonly onReasoning?: (text: string) => void;
  readonly onToolCallDelta?: (text: string) => void;
  readonly onFirstChunk?: () => void;
}

const MODELS_TIMEOUT_MS = 20_000;
const HEALTH_TIMEOUT_MS = 10_000;
const USAGE_TIMEOUT_MS = 10_000;

export class OcgaClient {
  constructor(private readonly options: OcgaClientOptions) {}

  async fetchModelsJson(baseUrl: string, apiKey: string): Promise<unknown> {
    const url = `${baseUrl}/v1/models`;
    const response = await this.fetchWithTimeout(
      url,
      { method: 'GET', headers: this.jsonHeaders(apiKey) },
      MODELS_TIMEOUT_MS,
    );
    if (!response.ok) {
      throw await buildHttpError(response);
    }
    const text = await response.text();
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new OcgaParseError(`OCGA /v1/models 返回了无法解析的 JSON：${errorMessage(error)}`);
    }
  }

  async fetchUsageJson(baseUrl: string, apiKey: string): Promise<unknown> {
    const url = `${baseUrl}/v1/usage`;
    const response = await this.fetchWithTimeout(
      url,
      { method: 'GET', headers: this.jsonHeaders(apiKey) },
      USAGE_TIMEOUT_MS,
    );
    if (!response.ok) {
      throw await buildHttpError(response);
    }
    const text = await response.text();
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new OcgaParseError(`OCGA /v1/usage 返回了无法解析的 JSON：${errorMessage(error)}`);
    }
  }

  async fetchHealthVersion(baseUrl: string): Promise<string | undefined> {
    try {
      const response = await this.fetchWithTimeout(
        `${baseUrl}/healthz`,
        {
          method: 'GET',
          headers: { Accept: 'application/json', 'User-Agent': this.options.userAgent },
        },
        HEALTH_TIMEOUT_MS,
      );
      if (!response.ok) {
        return undefined;
      }
      const payload = JSON.parse(await response.text()) as unknown;
      if (
        typeof payload === 'object' &&
        payload !== null &&
        'version' in payload &&
        typeof (payload as { version?: unknown }).version === 'string'
      ) {
        return (payload as { version: string }).version;
      }
    } catch {
      // /healthz is optional; connection testing only requires /v1/models.
    }
    return undefined;
  }

  async streamChat(options: StreamChatOptions): Promise<ChatStreamResult> {
    const url = `${options.baseUrl}/v1/chat/completions`;
    const headers: Record<string, string> = {
      ...this.jsonHeaders(options.apiKey),
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
    };

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(options.body),
        signal: options.signal,
      });
    } catch (error) {
      if (options.signal.aborted) {
        throw new OcgaCancelledError();
      }
      throw this.wrapNetworkError(error, url);
    }

    if (!response.ok) {
      throw await buildHttpError(response);
    }
    if (!response.body) {
      throw new OcgaNetworkError('OCGA 响应为空');
    }

    const callbacks: ChatStreamCallbacks = {
      onText: options.onText,
      onReasoning: options.onReasoning,
      onToolCallDelta: options.onToolCallDelta,
    };
    let firstChunkNotified = false;
    const notifyFirstChunk = (): void => {
      if (firstChunkNotified) {
        return;
      }
      firstChunkNotified = true;
      options.onFirstChunk?.();
    };
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const text = await response.text();
      notifyFirstChunk();
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch (error) {
        throw new OcgaParseError(`OCGA 返回了无法解析的 JSON：${errorMessage(error)}`);
      }
      return parseNonStreamingChatResponse(payload, callbacks);
    }

    const streamParser = new ChatCompletionStreamParser(callbacks);
    const sse = new SseParser((event) => streamParser.handleData(event.data));
    const decoder = new TextDecoder('utf-8');
    const reader = response.body.getReader();
    let streamEnded = false;

    try {
      while (!streamParser.isDone) {
        const { done, value } = await reader.read();
        if (done) {
          streamEnded = true;
          break;
        }
        if (value) {
          notifyFirstChunk();
          sse.feed(decoder.decode(value, { stream: true }));
        }
      }
      if (streamEnded) {
        sse.feed(decoder.decode());
        sse.end();
      }
    } catch (error) {
      if (error instanceof OcgaError) {
        throw error;
      }
      if (options.signal.aborted) {
        throw new OcgaCancelledError();
      }
      throw new OcgaNetworkError(`OCGA 流式响应中断：${errorMessage(error)}`);
    } finally {
      if (!streamEnded) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancellation cleanup failures.
        }
      }
      reader.releaseLock();
    }

    return streamParser.end();
  }

  private jsonHeaders(apiKey: string): Record<string, string> {
    return {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'User-Agent': this.options.userAgent,
    };
  }

  private async fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new OcgaNetworkError(`请求 OCGA 超时（${url}）`);
      }
      throw this.wrapNetworkError(error, url);
    } finally {
      clearTimeout(timer);
    }
  }

  private wrapNetworkError(error: unknown, url: string): OcgaNetworkError {
    const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
    let reason = errorMessage(error);
    if (cause && typeof cause === 'object') {
      const record = cause as { code?: unknown; message?: unknown };
      if (typeof record.code === 'string' && record.code) {
        reason = record.code;
      } else if (typeof record.message === 'string' && record.message) {
        reason = record.message;
      }
    }
    return new OcgaNetworkError(`无法连接 OCGA 服务（${url}）：${reason}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ErrorPayload {
  readonly message?: string;
  readonly code?: string;
}

function extractErrorPayload(bodyText: string): ErrorPayload {
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    if (typeof parsed !== 'object' || parsed === null) {
      return {};
    }
    const record = parsed as Record<string, unknown>;
    const errorValue = record.error;
    const source =
      typeof errorValue === 'object' && errorValue !== null
        ? (errorValue as Record<string, unknown>)
        : record;
    return {
      message: typeof source.message === 'string' ? source.message : undefined,
      code: typeof source.code === 'string' ? source.code : undefined,
    };
  } catch {
    return {};
  }
}

async function buildHttpError(response: Response): Promise<OcgaRequestError> {
  let bodyText = '';
  try {
    bodyText = await response.text();
  } catch {
    // Ignore unreadable error bodies.
  }
  const status = response.status;
  const parsed = extractErrorPayload(bodyText);
  const detail = parsed.message?.trim() || bodyText.trim().slice(0, 300) || response.statusText || `HTTP ${status}`;

  let message: string;
  if (status === 401) {
    message = `OCGA 鉴权失败（401）：${detail}。请在“OCGA: 打开配置面板”中检查或更新 API Key。`;
  } else if (status === 403) {
    message = `OCGA 拒绝访问（403）：${detail}`;
  } else if (status === 404) {
    message = `OCGA 接口不存在（404）：${detail}。请检查服务地址是否正确。`;
  } else if (status === 429) {
    message = `OCGA 当前受限或上游不可用（429）：${detail}`;
  } else if (status >= 500) {
    message = `OCGA 服务异常（${status}）：${detail}`;
  } else {
    message = `OCGA 请求失败（${status}）：${detail}`;
  }
  return new OcgaRequestError(message, status, parsed.code);
}
