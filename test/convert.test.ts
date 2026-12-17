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
    { lookupReasoning: (callId) => (callId === 'call_1' ? 'reasoning trace' : undefined) },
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

test('does not attach reasoning to plain assistant messages by default', () => {
  const converted = convertMessagesToOpenAI(
    [{ role: 2, content: [{ value: 'final answer' }] }],
    { lookupReasoning: () => 'should not be used' },
  );
  assert.deepEqual(converted, [{ role: 'assistant', content: 'final answer' }]);
});

test('attaches cached reasoning to plain assistant messages when requested', () => {
  const converted = convertMessagesToOpenAI(
    [{ role: 2, content: [{ value: 'final answer' }] }],
    {
      lookupMessageReasoning: (text) => (text === 'final answer' ? 'plain reasoning' : undefined),
      includeAssistantReasoning: true,
    },
  );
  assert.deepEqual(converted, [{ role: 'assistant', content: 'final answer', reasoning_content: 'plain reasoning' }]);
});

test('ensures every assistant message has reasoning_content for tool requests in thinking mode', () => {
  const body = buildChatCompletionRequest({
    modelId: 'deepseek-v4.1-flash',
    messages: [
      { role: 1, content: [{ value: 'first' }] },
      { role: 2, content: [{ value: 'plain answer' }] },
      { role: 1, content: [{ value: 'next' }] },
      {
        role: 2,
        content: [
          { value: 'calling' },
          { callId: 'call_1', name: 'read_file', input: { path: 'a.txt' } },
        ],
      },
      { role: 1, content: [{ callId: 'call_1', content: [{ value: 'file' }] }] },
    ],
    tools: [{ name: 'read_file', description: 'Read a file' }],
    toolMode: 'auto',
    reasoningEffort: 'high',
    lookupReasoning: (callId) => (callId === 'call_1' ? 'tool reasoning' : undefined),
    lookupMessageReasoning: (text) => (text === 'plain answer' ? 'plain reasoning' : undefined),
  });

  assert.deepEqual(body.messages, [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'plain answer', reasoning_content: 'plain reasoning' },
    { role: 'user', content: 'next' },
    {
      role: 'assistant',
      content: 'calling',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
        },
      ],
      reasoning_content: 'tool reasoning',
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'file' },
  ]);

  const fallbackBody = buildChatCompletionRequest({
    modelId: 'deepseek-v4.1-flash',
    messages: [
      { role: 2, content: [{ value: 'unknown history' }] },
      { role: 1, content: [{ value: 'go on' }] },
    ],
    tools: [{ name: 'tool', description: 'desc' }],
    toolMode: 'auto',
    reasoningEffort: 'max',
  });
  assert.deepEqual(fallbackBody.messages, [
    { role: 'assistant', content: 'unknown history', reasoning_content: '' },
    { role: 'user', content: 'go on' },
  ]);
});

test('omits assistant reasoning_content when thinking is disabled or tools are absent', () => {
  const disabledBody = buildChatCompletionRequest({
    modelId: 'deepseek-v4.1-flash',
    messages: [
      { role: 2, content: [{ value: 'history' }] },
      { role: 1, content: [{ value: 'go on' }] },
    ],
    tools: [{ name: 'tool', description: 'desc' }],
    toolMode: 'auto',
    reasoningEffort: 'none',
    lookupMessageReasoning: () => 'should not be sent',
  });
  assert.equal(disabledBody.thinking?.type, 'disabled');
  assert.deepEqual(disabledBody.messages[0], { role: 'assistant', content: 'history' });

  const noToolsBody = buildChatCompletionRequest({
    modelId: 'deepseek-v4.1-flash',
    messages: [
      { role: 2, content: [{ value: 'history' }] },
      { role: 1, content: [{ value: 'go on' }] },
    ],
    toolMode: 'auto',
    reasoningEffort: 'high',
    lookupMessageReasoning: () => 'should not be sent',
  });
  assert.deepEqual(noToolsBody.messages[0], { role: 'assistant', content: 'history' });
});

test('keeps thinking parts out of assistant content and falls back to them for reasoning', () => {
  const body = buildChatCompletionRequest({
    modelId: 'deepseek-v4.1-flash',
    messages: [
      { role: 1, content: [{ value: 'question' }] },
      {
        role: 2,
        content: [
          { value: 'step one ', id: 'think_1', metadata: {} },
          { value: 'step two', id: 'think_1', metadata: {} },
          { value: 'final answer' },
        ],
      },
      { role: 1, content: [{ value: 'follow up' }] },
    ],
    tools: [{ name: 'read_file', description: 'Read a file' }],
    toolMode: 'auto',
    reasoningEffort: 'high',
  });

  assert.deepEqual(body.messages, [
    { role: 'user', content: 'question' },
    { role: 'assistant', content: 'final answer', reasoning_content: 'step one step two' },
    { role: 'user', content: 'follow up' },
  ]);

  const plainBody = buildChatCompletionRequest({
    modelId: 'deepseek-v4.1-flash',
    messages: [
      {
        role: 2,
        content: [
          { value: ['summary one', ' summary two'], id: 'think_2', metadata: {} },
          { value: 'plain answer' },
        ],
      },
    ],
    toolMode: 'auto',
    reasoningEffort: 'high',
  });
  assert.deepEqual(plainBody.messages, [{ role: 'assistant', content: 'plain answer' }]);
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
  assert.deepEqual(body.stream_options, { include_usage: true });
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
