import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatCompletionStreamParser, parseNonStreamingChatResponse } from '../src/convert/stream';
import { OcgaParseError, OcgaStreamError } from '../src/ocga/errors';

test('streams text, accumulates reasoning and tool call arguments', () => {
  const texts: string[] = [];
  const toolDeltas: string[] = [];
  const parser = new ChatCompletionStreamParser({
    onText: (text) => texts.push(text),
    onToolCallDelta: (text) => toolDeltas.push(text),
  });

  const chunks = [
    { choices: [{ delta: { reasoning_content: 'think' } }] },
    { choices: [{ delta: { reasoning_content: 'ing' } }] },
    { choices: [{ delta: { content: 'Hello' } }] },
    { choices: [{ delta: { content: ' world' } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":' },
              },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                function: { arguments: '"Beijing"}' },
              },
            ],
          },
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ];

  for (const chunk of chunks) {
    parser.handleData(JSON.stringify(chunk));
  }
  assert.equal(parser.isDone, false);
  parser.handleData('[DONE]');
  assert.equal(parser.isDone, true);
  parser.handleData(JSON.stringify({ choices: [{ delta: { content: 'ignored' } }] }));

  const result = parser.end();
  assert.deepEqual(texts, ['Hello', ' world']);
  assert.deepEqual(toolDeltas, ['get_weather{"city":', '"Beijing"}']);
  assert.equal(result.reasoningContent, 'thinking');
  assert.equal(result.finishReason, 'tool_calls');
  assert.deepEqual(result.toolCalls, [
    { id: 'call_1', name: 'get_weather', arguments: '{"city":"Beijing"}' },
  ]);
});

test('sorts multiple tool calls and allocates ids when missing', () => {
  const parser = new ChatCompletionStreamParser();
  parser.handleData(
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 1, id: 'call_b', function: { name: 'b', arguments: '{}' } },
            ],
          },
        },
      ],
    }),
  );
  parser.handleData(
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_a', function: { name: 'a' } },
            ],
          },
        },
      ],
    }),
  );
  parser.handleData(
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [{ function: { name: 'c', arguments: '{}' } }],
          },
        },
      ],
    }),
  );

  const result = parser.end();
  assert.deepEqual(
    result.toolCalls.map((call) => call.name),
    ['a', 'b', 'c'],
  );
  assert.equal(result.toolCalls[0]!.id, 'call_a');
  assert.equal(result.toolCalls[1]!.id, 'call_b');
  assert.equal(result.toolCalls[0]!.arguments, '');
  assert.equal(result.toolCalls[2]!.id.length > 0, true);
});

test('throws on stream error payloads and bad JSON', () => {
  const parser = new ChatCompletionStreamParser();
  assert.throws(
    () => parser.handleData(JSON.stringify({ error: { message: 'upstream unavailable' } })),
    (error: unknown) => error instanceof OcgaStreamError && error.message === 'upstream unavailable',
  );
  assert.throws(() => parser.handleData('{bad json'), OcgaParseError);
  assert.throws(() => parser.handleData('"string"'), OcgaParseError);
});

test('parses non-streaming chat completion responses as fallback', () => {
  const texts: string[] = [];
  const result = parseNonStreamingChatResponse(
    {
      choices: [
        {
          message: {
            content: 'plain answer',
            reasoning_content: 'reasoning',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool', arguments: '{"x":1}' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { total_tokens: 10 },
    },
    { onText: (text) => texts.push(text) },
  );
  assert.deepEqual(texts, ['plain answer']);
  assert.equal(result.reasoningContent, 'reasoning');
  assert.equal(result.finishReason, 'tool_calls');
  assert.deepEqual(result.toolCalls, [{ id: 'call_1', name: 'tool', arguments: '{"x":1}' }]);
  assert.deepEqual(result.usage, { total_tokens: 10 });
  assert.throws(() => parseNonStreamingChatResponse({ error: 'bad' }), OcgaStreamError);
});
