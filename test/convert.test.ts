import assert from 'node:assert/strict';
import test from 'node:test';
import { parseToolCallArguments, convertToolsToOpenAI } from '../src/convert/tools';
import { buildChatCompletionRequest } from '../src/convert/request';
import { convertMessagesToOpenAI } from '../src/convert/messages';

test('converts system and user messages with text and images', () => {
  const imageBytes = Uint8Array.from([1, 2, 3]);
  const textBytes = new TextEncoder().encode('attached note');

  const converted = convertMessagesToOpenAI([
    { role: 3, content: [{ value: 'You are helpful.' }] },
    {
      role: 1,
      content: [
        { value: 'look at this' },
        { mimeType: 'image/png', data: imageBytes },
        { mimeType: 'text/plain', data: textBytes },
      ],
    },
    { role: 1, content: ['plain string part', { value: ' & more' }] },
  ]);

  assert.deepEqual(converted, [
    { role: 'system', content: 'You are helpful.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'look at thisattached note' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
      ],
    },
    { role: 'user', content: 'plain string part & more' },
  ]);
});

test('converts assistant tool calls and tool results', () => {
  const converted = convertMessagesToOpenAI(
    [
      { role: 1, content: [{ value: 'read the file' }] },
      {
        role: 2,
        content: [
          { value: 'Let me read it.' },
          { callId: 'call_1', name: 'read_file', input: { path: 'a.txt' } },
        ],
      },
      {
        role: 1,
        content: [
          {
            callId: 'call_1',
            content: [{ value: 'file body' }, { mimeType: 'text/plain', data: new TextEncoder().encode('extra') }],
          },
        ],
      },
    ],
    (callId) => (callId === 'call_1' ? 'reasoning trace' : undefined),
  );

  assert.deepEqual(converted, [
    { role: 'user', content: 'read the file' },
    {
      role: 'assistant',
      content: 'Let me read it.',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
        },
      ],
      reasoning_content: 'reasoning trace',
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'file body\nextra' },
  ]);
});

test('does not attach reasoning to plain assistant messages', () => {
  const converted = convertMessagesToOpenAI(
    [{ role: 2, content: [{ value: 'final answer' }] }],
    () => 'should not be used',
  );
  assert.deepEqual(converted, [{ role: 'assistant', content: 'final answer' }]);
});

test('parses tool arguments and converts tool definitions', () => {
  assert.deepEqual(parseToolCallArguments(''), {});
  assert.deepEqual(parseToolCallArguments('{"a":1}'), { a: 1 });
  assert.deepEqual(parseToolCallArguments('42'), { value: 42 });
  assert.throws(() => parseToolCallArguments('{bad'));

  const tools = convertToolsToOpenAI([
    { name: 'run', description: 'Run a command', inputSchema: { type: 'object', properties: {} } },
    { name: 'empty' },
  ]);
  assert.deepEqual(tools, [
    {
      type: 'function',
      function: { name: 'run', description: 'Run a command', parameters: { type: 'object', properties: {} } },
    },
    {
      type: 'function',
      function: { name: 'empty', description: '', parameters: { type: 'object', properties: {} } },
    },
  ]);
  assert.deepEqual(convertToolsToOpenAI(undefined), []);
});

test('builds request with tools, tool mode and reasoning settings', () => {
  const body = buildChatCompletionRequest({
    modelId: 'deepseek-v4.1-flash-fast',
    messages: [
      { role: 1, content: [{ value: 'hi' }] },
      { role: 2, content: [{ callId: 'call_1', name: 'read_file', input: { path: 'a.txt' } }] },
      { role: 1, content: [{ callId: 'call_1', content: [{ value: 'contents' }] }] },
    ],
    tools: [{ name: 'read_file', description: 'Read a file' }],
    toolMode: 'required',
    reasoningEffort: 'max',
    lookupReasoning: () => 'cached reasoning',
  });

  assert.equal(body.model, 'deepseek-v4.1-flash-fast');
  assert.equal(body.stream, true);
  assert.equal(body.tool_choice, 'required');
  assert.equal(body.reasoning_effort, 'max');
  assert.equal(body.thinking, undefined);
  assert.equal(body.tools?.length, 1);
  assert.equal(body.tools?.[0]!.function.parameters && typeof body.tools[0].function.parameters, 'object');
  assert.equal(body.messages[1]!.role, 'assistant');
  assert.equal((body.messages[1] as { reasoning_content?: string }).reasoning_content, 'cached reasoning');
});

test('maps reasoning none to thinking disabled and omits params when effort is absent', () => {
  const noneBody = buildChatCompletionRequest({
    modelId: 'm',
    messages: [{ role: 1, content: [{ value: 'hi' }] }],
    toolMode: 'auto',
    reasoningEffort: 'none',
  });
  assert.deepEqual(noneBody.thinking, { type: 'disabled' });
  assert.equal(noneBody.reasoning_effort, undefined);
  assert.equal(noneBody.tools, undefined);
  assert.equal(noneBody.tool_choice, undefined);

  const normalizedNone = buildChatCompletionRequest({
    modelId: 'm',
    messages: [{ role: 1, content: [{ value: 'hi' }] }],
    toolMode: 'auto',
    reasoningEffort: ' NONE ',
  });
  assert.deepEqual(normalizedNone.thinking, { type: 'disabled' });
  assert.equal(normalizedNone.reasoning_effort, undefined);

  const noEffortBody = buildChatCompletionRequest({
    modelId: 'm',
    messages: [{ role: 1, content: [{ value: 'hi' }] }],
    tools: [{ name: 'tool', description: 'desc' }],
    toolMode: 'auto',
  });
  assert.equal(noEffortBody.reasoning_effort, undefined);
  assert.equal(noEffortBody.thinking, undefined);
  assert.equal(noEffortBody.tool_choice, 'auto');

  const lowBody = buildChatCompletionRequest({
    modelId: 'm',
    messages: [{ role: 1, content: [{ value: 'hi' }] }],
    toolMode: 'auto',
    reasoningEffort: 'low',
  });
  assert.equal(lowBody.reasoning_effort, 'low');
  assert.equal(lowBody.thinking, undefined);
});
