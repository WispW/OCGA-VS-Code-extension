import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test from 'node:test';
import type { ChatCompletionRequestBody } from '../src/convert/types';
import { OcgaClient } from '../src/ocga/client';
import { OcgaCancelledError, OcgaRequestError } from '../src/ocga/errors';

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      data += chunk;
    });
    request.on('end', () => resolve(data));
    request.on('error', reject);
  });
}

async function withServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500);
      }
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Unexpected server address');
  }
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('streamChat sends a Chat Completions request and parses SSE', async () => {
  let captured: { method?: string; url?: string; headers?: IncomingMessage['headers']; body?: unknown } = {};

  await withServer(
    async (request, response) => {
      const rawBody = await readBody(request);
      captured = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: JSON.parse(rawBody),
      };

      const line = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      response.write(line({ choices: [{ delta: { reasoning_content: 'thinking' } }] }));
      response.write(line({ choices: [{ delta: { content: 'Hello' } }] }));
      response.write(
        line({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } },
                ],
              },
            },
          ],
        }),
      );
      response.write(
        line({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }],
        }),
      );
      response.write('data: [DONE]\n\n');
      response.end();
    },
    async (baseUrl) => {
      const client = new OcgaClient({ userAgent: 'ocga-vscode-test/1.0' });
      const texts: string[] = [];
      let firstChunkCalls = 0;
      const body: ChatCompletionRequestBody = {
        model: 'deepseek-v4.1-flash-fast',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        reasoning_effort: 'high',
      };
      const result = await client.streamChat({
        baseUrl,
        apiKey: 'ocga_test_key',
        body,
        signal: new AbortController().signal,
        onText: (text) => texts.push(text),
        onFirstChunk: () => {
          firstChunkCalls += 1;
        },
      });

      assert.equal(captured.method, 'POST');
      assert.equal(captured.url, '/v1/chat/completions');
      assert.equal(captured.headers?.authorization, 'Bearer ocga_test_key');
      assert.equal(captured.headers?.accept, 'text/event-stream');
      assert.equal(captured.headers?.['user-agent'], 'ocga-vscode-test/1.0');
      assert.deepEqual(captured.body, body);

      assert.deepEqual(texts, ['Hello']);
      assert.equal(firstChunkCalls, 1);
      assert.equal(result.reasoningContent, 'thinking');
      assert.deepEqual(result.toolCalls, [
        { id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
      ]);
    },
  );
});

test('streamChat parses non-streaming JSON fallback responses', async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [{ message: { content: 'fallback answer' }, finish_reason: 'stop' }],
        }),
      );
    },
    async (baseUrl) => {
      const client = new OcgaClient({ userAgent: 'ocga-vscode-test/1.0' });
      const texts: string[] = [];
      const result = await client.streamChat({
        baseUrl,
        apiKey: 'ocga_test_key',
        body: { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true },
        signal: new AbortController().signal,
        onText: (text) => texts.push(text),
      });
      assert.deepEqual(texts, ['fallback answer']);
      assert.equal(result.finishReason, 'stop');
    },
  );
});

test('fetchModelsJson sends auth and maps HTTP errors', async () => {
  let authorization: string | undefined;
  await withServer(
    (request, response) => {
      authorization = request.headers.authorization;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-v4.1-flash' }] }));
    },
    async (baseUrl) => {
      const client = new OcgaClient({ userAgent: 'ocga-vscode-test/1.0' });
      const payload = await client.fetchModelsJson(baseUrl, 'ocga_key');
      assert.equal(authorization, 'Bearer ocga_key');
      assert.deepEqual(payload, { object: 'list', data: [{ id: 'deepseek-v4.1-flash' }] });
    },
  );

  await withServer(
    (_request, response) => {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: { message: 'Missing API key', type: 'invalid_request_error', code: 'invalid_api_key' },
        }),
      );
    },
    async (baseUrl) => {
      const client = new OcgaClient({ userAgent: 'ocga-vscode-test/1.0' });
      await assert.rejects(
        () => client.fetchModelsJson(baseUrl, 'ocga_bad_key'),
        (error: unknown) => {
          assert.ok(error instanceof OcgaRequestError);
          assert.equal(error.status, 401);
          assert.equal(error.code, 'invalid_api_key');
          assert.match(error.message, /鉴权失败（401）/);
          assert.match(error.message, /Missing API key/);
          return true;
        },
      );
    },
  );
});

test('fetchUsageJson sends auth and returns /v1/usage payload', async () => {
  let captured: { method?: string; url?: string; authorization?: string; userAgent?: string } = {};
  const payload = {
    object: 'usage',
    key: { id: 'key_test', name: 'Test Key' },
    daily: {
      usedTokens: 15760,
      limitTokens: 100000000,
      remainingTokens: 99984240,
      remainingPercent: 99.98,
      unlimited: false,
    },
  };
  await withServer(
    (request, response) => {
      captured = {
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        userAgent: request.headers['user-agent'],
      };
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    },
    async (baseUrl) => {
      const client = new OcgaClient({ userAgent: 'ocga-vscode-test/1.0' });
      const result = await client.fetchUsageJson(baseUrl, 'ocga_key');
      assert.deepEqual(result, payload);
      assert.equal(captured.method, 'GET');
      assert.equal(captured.url, '/v1/usage');
      assert.equal(captured.authorization, 'Bearer ocga_key');
      assert.equal(captured.userAgent, 'ocga-vscode-test/1.0');
    },
  );
});

test('streamChat rejects with a cancellation error when aborted', async () => {
  await withServer(
    async (_request, _response) => {
      // Keep the request open until the client aborts.
      await new Promise<void>(() => {});
    },
    async (baseUrl) => {
      const client = new OcgaClient({ userAgent: 'ocga-vscode-test/1.0' });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(
        () =>
          client.streamChat({
            baseUrl,
            apiKey: 'ocga_test_key',
            body: { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true },
            signal: controller.signal,
          }),
        OcgaCancelledError,
      );
    },
  );
});
