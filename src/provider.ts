import * as vscode from 'vscode';
import type { ConfigManager } from './config';
import { buildChatCompletionRequest } from './convert/request';
import { parseToolCallArguments } from './convert/tools';
import {
  buildModelConfigurationSchema,
  getDefaultModelEffort,
  getModelEffortLevels,
  resolveModelEffort,
  type ModelConfigurationSchema,
} from './model-config';
import {
  fromChatModelId,
  toChatModelId,
  type ModelCatalog,
  type StoredModelInfo,
} from './models';
import type { OcgaClient } from './ocga/client';
import { OcgaCancelledError } from './ocga/errors';
import { assistantMessageReasoningKey, ReasoningCache } from './reasoning';
import { estimateMessageTokens, estimateTextTokens, IncrementalTokenEstimator } from './token-count';
import { parseTokenUsage, type UsageRecorder } from './usages';

const PROVIDER_VENDOR = 'ocga';
const LIVE_ESTIMATE_INTERVAL_MS = 16;

export class OcgaChatModelProvider
  implements vscode.LanguageModelChatProvider<vscode.LanguageModelChatInformation>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.changeEmitter.event;

  private readonly reasoningCache = new ReasoningCache();
  private hasPromptedUnconfigured = false;

  constructor(
    private readonly config: ConfigManager,
    private readonly catalog: ModelCatalog,
    private readonly client: OcgaClient,
    private readonly usage?: UsageRecorder,
  ) {}

  dispose(): void {
    this.changeEmitter.dispose();
  }

  notifyChanged(): void {
    this.hasPromptedUnconfigured = false;
    this.changeEmitter.fire();
  }

  async provideLanguageModelChatInformation(
    options: vscode.PrepareLanguageModelChatModelOptions,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelChatInformation[]> {
    const settings = this.config.getSettings();
    const apiKey = await this.config.getApiKey();

    if (!settings.baseUrl || !apiKey) {
      if (!options.silent) {
        this.promptUnconfigured(settings.rawBaseUrl, settings.baseUrlError);
      }
      return [];
    }

    const snapshot = this.catalog.getSnapshot(settings.baseUrl);
    return snapshot.models.map((model) => toLanguageModelChatInformation(model, settings.baseUrl!));
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const settings = this.config.getSettings();
    const apiKey = await this.config.getApiKey();

    if (!settings.baseUrl) {
      throw new Error(
        settings.baseUrlError
          ? `OCGA 服务地址无效：${settings.baseUrlError}。请运行“OCGA: 打开配置面板”。`
          : 'OCGA 尚未配置服务地址。请运行“OCGA: 打开配置面板”。',
      );
    }
    if (!apiKey) {
      throw new Error('OCGA 尚未配置 API Key。请运行“OCGA: 打开配置面板”。');
    }

    const baseUrl = settings.baseUrl;
    const upstreamModelId = fromChatModelId(model.id);
    const catalogModel = this.catalog.findModel(baseUrl, upstreamModelId);
    const modelConfiguration = (
      options as vscode.ProvideLanguageModelChatResponseOptions & { readonly modelConfiguration?: unknown }
    ).modelConfiguration;
    const reasoningEffort = resolveModelEffort(catalogModel, modelConfiguration);

    const body = buildChatCompletionRequest({
      modelId: upstreamModelId,
      messages,
      tools: options.tools,
      toolMode: options.toolMode === vscode.LanguageModelChatToolMode.Required ? 'required' : 'auto',
      reasoningEffort,
      lookupReasoning: (callId) => this.reasoningCache.get(callId),
      lookupMessageReasoning: (text) => this.reasoningCache.get(assistantMessageReasoningKey(text)),
    });

    const promptTokensEstimate = estimateRequestPromptTokens(messages, options.tools);
    const abortController = new AbortController();
    const cancelListener = token.onCancellationRequested(() => abortController.abort());

    let requestId: string | undefined;
    let settled = false;
    try {
      requestId = this.usage?.startRequest(upstreamModelId, {
        promptTokensEstimate,
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
      });
      const activeRequestId = requestId;
      let responseText = '';
      let streamingReasoning = '';
      let streamingToolCalls = '';
      const textEstimator = new IncrementalTokenEstimator();
      const reasoningEstimator = new IncrementalTokenEstimator();
      const toolEstimator = new IncrementalTokenEstimator();
      let lastLiveReportAt = 0;
      const reportLiveEstimate = (): void => {
        if (!activeRequestId) {
          return;
        }
        const nowMs = Date.now();
        if (nowMs - lastLiveReportAt < LIVE_ESTIMATE_INTERVAL_MS) {
          return;
        }
        lastLiveReportAt = nowMs;
        const completionTokens =
          textEstimator.value() +
          reasoningEstimator.value() +
          toolEstimator.value();
        const reasoningTokens = reasoningEstimator.value();
        this.usage?.updateRequest(activeRequestId, { completionTokens, reasoningTokens });
      };

      const result = await this.client.streamChat({
        baseUrl,
        apiKey,
        body,
        signal: abortController.signal,
        onFirstChunk: () => {
          if (activeRequestId) {
            this.usage?.updateRequest(activeRequestId, { firstChunk: true });
          }
        },
        onReasoning: (text) => {
          streamingReasoning += text;
          reasoningEstimator.add(text);
          reportLiveEstimate();
          if (reasoningEffort !== 'none' && !token.isCancellationRequested) {
            reportThinkingPart(progress, text);
          }
        },
        onToolCallDelta: (text) => {
          streamingToolCalls += text;
          toolEstimator.add(text);
          reportLiveEstimate();
        },
        onText: (text) => {
          responseText += text;
          textEstimator.add(text);
          reportLiveEstimate();
          if (!token.isCancellationRequested) {
            progress.report(new vscode.LanguageModelTextPart(text));
          }
        },
      });

      if (token.isCancellationRequested) {
        throw new vscode.CancellationError();
      }
      const parsedUsage = parseTokenUsage(result.usage);
      if (parsedUsage) {
        if (activeRequestId) {
          this.usage?.completeRequest(activeRequestId, { usage: parsedUsage, estimated: false });
        }
      } else {
        const reasoningText = result.reasoningContent || streamingReasoning;
        const outputText = `${responseText}${reasoningText}${
          result.toolCalls.length > 0
            ? result.toolCalls.map((toolCall) => `${toolCall.name}${toolCall.arguments}`).join('')
            : ''
        }`;
        const completionTokens = estimateTextTokens(outputText);
        const reasoningTokens = reasoningText ? estimateTextTokens(reasoningText) : 0;
        if (activeRequestId) {
          this.usage?.updateRequest(activeRequestId, { completionTokens, reasoningTokens });
          this.usage?.completeRequest(activeRequestId);
        }
      }
      settled = true;

      if (result.reasoningContent) {
        const reasoningKeys = result.toolCalls.map((toolCall) => toolCall.id);
        if (responseText.length > 0) {
          reasoningKeys.push(assistantMessageReasoningKey(responseText));
        }
        this.reasoningCache.remember(reasoningKeys, result.reasoningContent);
      }

      if (result.toolCalls.length > 0) {
        const preparedToolCalls = result.toolCalls.map((toolCall) => {
          if (!toolCall.name) {
            throw new Error('OCGA 返回了缺少名称的工具调用');
          }
          return {
            id: toolCall.id,
            name: toolCall.name,
            input: parseToolCallArguments(toolCall.arguments),
          };
        });

        for (const toolCall of preparedToolCalls) {
          progress.report(new vscode.LanguageModelToolCallPart(toolCall.id, toolCall.name, toolCall.input));
        }
      }
    } catch (error) {
      const cancelled = token.isCancellationRequested || error instanceof OcgaCancelledError;
      if (requestId && !settled) {
        this.usage?.failRequest(
          requestId,
          cancelled ? 'cancelled' : 'failed',
          error instanceof Error ? error.message : String(error),
        );
      }
      if (cancelled) {
        throw new vscode.CancellationError();
      }
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      cancelListener.dispose();
    }
  }

  async provideTokenCount(
    _model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken,
  ): Promise<number> {
    return typeof text === 'string' ? estimateTextTokens(text) : estimateMessageTokens(text);
  }

  private promptUnconfigured(rawBaseUrl: string, baseUrlError?: string): void {
    if (this.hasPromptedUnconfigured) {
      return;
    }
    this.hasPromptedUnconfigured = true;

    let message: string;
    if (baseUrlError) {
      message = `OCGA 服务地址无效：${baseUrlError}`;
    } else if (!rawBaseUrl) {
      message = 'OCGA 尚未配置服务地址和 API Key。';
    } else {
      message = 'OCGA 尚未配置 API Key。';
    }

    void vscode.window.showInformationMessage(message, '打开配置面板').then(async (choice) => {
      if (choice === '打开配置面板') {
        await vscode.commands.executeCommand('ocga.manage');
      }
    });
  }
}

type LanguageModelChatInformationWithConfiguration = vscode.LanguageModelChatInformation & {
  readonly configurationSchema?: ModelConfigurationSchema;
  readonly isBYOK?: boolean;
  readonly isUserSelectable?: boolean;
};

function toLanguageModelChatInformation(
  model: StoredModelInfo,
  baseUrl: string,
): vscode.LanguageModelChatInformation {
  const host = tryGetHost(baseUrl);
  const configurationSchema = buildModelConfigurationSchema(model);
  const information: LanguageModelChatInformationWithConfiguration = {
    id: toChatModelId(model.id),
    name: model.name,
    family: model.id,
    version: model.created !== undefined ? String(model.created) : '1',
    tooltip: buildTooltip(model, baseUrl),
    detail: host ? `OCGA · ${host}` : 'OCGA',
    maxInputTokens: model.maxInputTokens,
    maxOutputTokens: model.maxOutputTokens,
    capabilities: {
      imageInput: model.capabilities.imageInput,
      toolCalling: model.capabilities.toolCalling,
    },
    isBYOK: true,
    isUserSelectable: true,
    ...(configurationSchema ? { configurationSchema } : {}),
  };
  return information;
}

function buildTooltip(model: StoredModelInfo, baseUrl: string): string {
  const lines: string[] = [model.description?.trim() || model.name];
  lines.push(
    `上下文窗口：${model.contextWindow.toLocaleString('en-US')}；客户端上限：输入 ${model.maxInputTokens.toLocaleString(
      'en-US',
    )} / 输出 ${model.maxOutputTokens.toLocaleString('en-US')}`,
  );
  const levels = getModelEffortLevels(model);
  if (levels.length > 0) {
    const defaultLevel = getDefaultModelEffort(model, levels);
    const defaultText = defaultLevel ? `，默认 ${defaultLevel}` : '';
    lines.push(`思考强度：${levels.join(' / ')}${defaultText}（可在 Copilot 模型配置中调整）`);
  }
  lines.push(`服务地址：${baseUrl}`);
  return lines.join('\n');
}

function tryGetHost(baseUrl: string): string | undefined {
  try {
    return new URL(baseUrl).host;
  } catch {
    return undefined;
  }
}

function estimateRequestPromptTokens(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  tools: readonly vscode.LanguageModelChatTool[] | undefined,
): number {
  let total = 0;
  for (const message of messages) {
    total += estimateMessageTokens(message);
  }
  if (tools && tools.length > 0) {
    try {
      total += estimateTextTokens(JSON.stringify(tools));
    } catch {
      // Ignore non-serializable tool definitions.
    }
  }
  return total;
}

interface LanguageModelThinkingPartConstructor {
  new (
    value: string | string[],
    id?: string,
    metadata?: { readonly [key: string]: unknown },
  ): vscode.LanguageModelResponsePart;
}

function getThinkingPartConstructor(): LanguageModelThinkingPartConstructor | undefined {
  const candidate = (vscode as unknown as { LanguageModelThinkingPart?: unknown }).LanguageModelThinkingPart;
  return typeof candidate === 'function'
    ? (candidate as LanguageModelThinkingPartConstructor)
    : undefined;
}

/**
 * Reports model reasoning to VS Code as a thinking part so Copilot Chat can
 * render it in a collapsible thinking section. `LanguageModelThinkingPart` is
 * exposed at runtime by VS Code 1.150+ (proposed API); when unavailable the
 * reasoning is simply not reported and text output is unaffected.
 */
function reportThinkingPart(
  progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  text: string,
): void {
  if (!text) {
    return;
  }
  const ThinkingPart = getThinkingPartConstructor();
  if (!ThinkingPart) {
    return;
  }
  progress.report(new ThinkingPart(text));
}

export { PROVIDER_VENDOR };
