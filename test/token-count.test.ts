import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { ChatCompletionRequestBody, OpenAIMessage, OpenAIToolDefinition } from '../src/convert/types';
import {
  configureTokenizerRanks,
  estimateChatRequestTokens,
  estimateImagePartTokens,
  estimateMessageTokens,
  estimatePartsTokens,
  estimateTextTokens,
  IncrementalTokenEstimator,
  PromptTokenEstimator,
} from '../src/token-count';

const RANKS_PATH = path.join(process.cwd(), 'resources', 'o200k_base.tiktoken');

function createPngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

test('uses the o200k tokenizer when configured and the heuristic otherwise', () => {
  configureTokenizerRanks(RANKS_PATH);
  try {
    assert.equal(estimateTextTokens(''), 0);
    assert.equal(estimateTextTokens('hello world'), 2);
    assert.equal(estimateTextTokens('你好世界'), 2);
  } finally {
    configureTokenizerRanks(undefined);
  }

  assert.equal(estimateTextTokens('hello world'), 3);
  assert.equal(estimateTextTokens('你好世界'), 4);
  assert.equal(estimateTextTokens(''), 0);
});

test('estimates images by dimensions and handles thinking parts', () => {
  configureTokenizerRanks(RANKS_PATH);
  try {
    const png = createPngBytes(1024, 768);
    // 1024x768 -> 2x2 tiles of 512px => 4 * 170 + 85 = 765, plus an 18-token wrapper.
    assert.equal(estimateImagePartTokens(png, 'image/png'), 783);

    const dataUrl = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
    assert.equal(estimatePartsTokens([dataUrl]), 783);
    assert.ok(
      estimatePartsTokens([{ value: ['你好', '世界'], id: 'thinking_1', metadata: { huge: 'x'.repeat(10000) } }]) === 2,
    );

    const messageTokens = estimateMessageTokens({
      role: 1,
      content: [
        { value: 'hello' },
        { callId: 'call_1', name: 'tool', input: { x: 1 } },
        { mimeType: 'image/png', data: png },
      ],
    });
    assert.ok(messageTokens > 783);
    assert.equal(estimateMessageTokens('hello'), estimateTextTokens('hello'));
    assert.equal(estimateMessageTokens(null), 0);
  } finally {
    configureTokenizerRanks(undefined);
  }
});

test('incremental estimator matches whole-text estimates across chunks', () => {
  configureTokenizerRanks(undefined);
  const chunks = ['Hello', ' ', 'world', ' 你好', '世界'];
  const estimator = new IncrementalTokenEstimator();
  assert.equal(estimator.value(), 0);
  let joined = '';
  for (const chunk of chunks) {
    joined += chunk;
    estimator.add(chunk);
  }
  assert.equal(estimator.value(), estimateTextTokens(joined));
  assert.equal(new IncrementalTokenEstimator().add(''), 0);

  let deeplyNested: unknown = 'deep';
  for (let index = 0; index < 50_000; index += 1) {
    deeplyNested = [deeplyNested];
  }
  assert.equal(estimatePartsTokens([deeplyNested]), 0);

  configureTokenizerRanks(RANKS_PATH);
  try {
    const tokenizerEstimator = new IncrementalTokenEstimator();
    for (const chunk of chunks) {
      tokenizerEstimator.add(chunk);
    }
    tokenizerEstimator.flush();
    assert.equal(tokenizerEstimator.value(), estimateTextTokens(joined));
  } finally {
    configureTokenizerRanks(undefined);
  }
});

function createRequestMessages(reasoning: string): OpenAIMessage[] {
  return [
    { role: 'system', content: 'You are a helpful coding assistant.' },
    { role: 'user', content: 'read a.txt' },
    {
      role: 'assistant',
      content: 'checking',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
        },
      ],
      reasoning_content: reasoning,
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'file content' },
  ];
}

const TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  },
];

test('full request estimate counts injected reasoning and tool definitions', () => {
  configureTokenizerRanks(RANKS_PATH);
  try {
    const reasoning = 'step by step '.repeat(200);
    const withReasoning = createRequestMessages(reasoning);
    const withoutReasoning = createRequestMessages('');
    const withReasoningTokens = estimateChatRequestTokens({ messages: withReasoning, tools: TOOLS });
    const withoutReasoningTokens = estimateChatRequestTokens({ messages: withoutReasoning, tools: TOOLS });
    const withoutTools = estimateChatRequestTokens({ messages: withReasoning });

    assert.equal(withReasoningTokens - withoutReasoningTokens, estimateTextTokens(reasoning));
    assert.ok(withReasoningTokens > withoutTools);
  } finally {
    configureTokenizerRanks(undefined);
  }
});

test('baseline reuse adds only appended messages and falls back when identity changes', () => {
  configureTokenizerRanks(RANKS_PATH);
  try {
    let now = 1_000;
    const estimator = new PromptTokenEstimator(8, 60_000, () => now);
    const messages = createRequestMessages('step by step');
    const body: ChatCompletionRequestBody = {
      model: 'server-model-a',
      messages,
      stream: true,
      stream_options: { include_usage: true },
      tools: TOOLS,
      tool_choice: 'auto',
      reasoning_effort: 'high',
    };

    const first = estimator.estimate(body);
    assert.equal(first.usedBaseline, false);
    estimator.remember(first.snapshot, 10_000);

    const followUp: OpenAIMessage = { role: 'user', content: 'follow up question' };
    const nextBody: ChatCompletionRequestBody = {
      ...body,
      messages: [...messages, followUp],
    };
    const second = estimator.estimate(nextBody);
    assert.equal(second.usedBaseline, true);
    assert.equal(second.tokens, 10_000 + estimateMessageTokens(followUp));

    const sameRequest = estimator.estimate(body);
    assert.equal(sameRequest.usedBaseline, true);
    assert.equal(sameRequest.tokens, 10_000);

    const changedPrefix = estimator.estimate({
      ...nextBody,
      messages: [{ role: 'system', content: 'changed prompt' }, ...nextBody.messages.slice(1)],
    });
    assert.equal(changedPrefix.usedBaseline, false);

    const changedTools = estimator.estimate({ ...nextBody, tools: [] });
    assert.equal(changedTools.usedBaseline, false);

    now += 61_000;
    const expired = estimator.estimate(nextBody);
    assert.equal(expired.usedBaseline, false);
  } finally {
    configureTokenizerRanks(undefined);
  }
});
