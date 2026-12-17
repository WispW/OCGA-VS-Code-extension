export interface OpenAITextContentPart {
  readonly type: 'text';
  readonly text: string;
}

export interface OpenAIImageContentPart {
  readonly type: 'image_url';
  readonly image_url: { readonly url: string };
}

export type OpenAIContentPart = OpenAITextContentPart | OpenAIImageContentPart;

export interface OpenAIToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export interface OpenAISystemMessage {
  readonly role: 'system';
  readonly content: string;
}

export interface OpenAIUserMessage {
  readonly role: 'user';
  readonly content: string | readonly OpenAIContentPart[];
}

export interface OpenAIAssistantMessage {
  readonly role: 'assistant';
  readonly content: string;
  readonly tool_calls?: readonly OpenAIToolCall[];
  readonly reasoning_content?: string;
}

export interface OpenAIToolMessage {
  readonly role: 'tool';
  readonly tool_call_id: string;
  readonly content: string;
}

export type OpenAIMessage = OpenAISystemMessage | OpenAIUserMessage | OpenAIAssistantMessage | OpenAIToolMessage;

export interface OpenAIToolDefinition {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: object;
  };
}

export interface ChatCompletionRequestBody {
  readonly model: string;
  readonly messages: readonly OpenAIMessage[];
  readonly stream: true;
  readonly stream_options?: { readonly include_usage: boolean };
  readonly tools?: readonly OpenAIToolDefinition[];
  readonly tool_choice?: 'auto' | 'required';
  readonly reasoning_effort?: string;
  readonly thinking?: { readonly type: 'disabled' };
}

/** Structural subset of `vscode.LanguageModelChatRequestMessage`. */
export interface RequestMessageLike {
  readonly role: number;
  readonly content: readonly unknown[];
  readonly name?: string | undefined;
}

/** Structural subset of `vscode.LanguageModelChatTool`. */
export interface ChatToolLike {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: object | undefined;
}

export type ReasoningLookup = (callId: string) => string | undefined;

export type MessageReasoningLookup = (text: string) => string | undefined;

export interface ConvertMessagesOptions {
  readonly lookupReasoning?: ReasoningLookup;
  readonly lookupMessageReasoning?: MessageReasoningLookup;
  /**
   * When true (tools present and thinking active), every assistant message
   * gets a `reasoning_content` field, falling back to an empty string when the
   * original reasoning is unknown. DeepSeek's official API rejects tool-calling
   * requests in thinking mode if assistant history omits it.
   */
  readonly includeAssistantReasoning?: boolean;
}
