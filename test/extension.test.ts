import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

type Listener<T> = (event: T) => unknown;

class MockEventEmitter<T = void> {
  private readonly listeners = new Set<Listener<T>>();

  readonly event = (listener: Listener<T>) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(event?: T): void {
    for (const listener of [...this.listeners]) {
      listener(event as T);
    }
  }

  dispose(): void {
    this.listeners.clear();
  }
}

class MockTextPart {
  constructor(readonly value: string) {}
}

class MockToolCallPart {
  constructor(
    readonly callId: string,
    readonly name: string,
    readonly input: object,
  ) {}
}

class MockDataPart {
  constructor(
    readonly data: Uint8Array,
    readonly mimeType: string,
  ) {}
}

class MockCancellationError extends Error {}

class MockThemeColor {
  constructor(readonly id: string) {}
}

class FakeMemento {
  private readonly store = new Map<string, unknown>();

  keys(): readonly string[] {
    return [...this.store.keys()];
  }

  get<T>(key: string, defaultValue?: T): T | undefined {
    return this.store.has(key) ? (this.store.get(key) as T) : defaultValue;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.store.delete(key);
    } else {
      this.store.set(key, value);
    }
  }
}

interface FakeConfigChangeEvent {
  affectsConfiguration(section: string): boolean;
}

interface TokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

function createToken(): TokenLike {
  return {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose: () => undefined }),
  };
}

interface ProgressCollector {
  readonly parts: unknown[];
  report(part: unknown): void;
}

function createProgress(): ProgressCollector {
  const parts: unknown[] = [];
  return { parts, report: (part: unknown) => parts.push(part) };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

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

interface CapturedChatRequest {
  readonly method?: string;
  readonly url?: string;
  readonly authorization?: string;
  readonly userAgent?: string;
  readonly body: any;
}

const settings = new Map<string, unknown>();
const secrets = new Map<string, string>();
const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
const infoMessages: string[] = [];
const warningMessages: string[] = [];
const errorMessages: string[] = [];
const configChangeEmitter = new MockEventEmitter<FakeConfigChangeEvent>();
const secretChangeEmitter = new MockEventEmitter<{ key: string }>();
const statusBarItems: any[] = [];
const webviewPanels: any[] = [];

let provider: any;

function createConfiguration(section: string) {
  return {
    get<T>(key: string, defaultValue?: T): T | undefined {
      return settings.has(key) ? (settings.get(key) as T) : defaultValue;
    },
    async update(key: string, value: unknown, _target?: unknown): Promise<void> {
      if (value === undefined) {
        settings.delete(key);
      } else {
        settings.set(key, value);
      }
      const full = `${section}.${key}`;
      configChangeEmitter.fire({
        affectsConfiguration: (requested: string) =>
          requested === full || full.startsWith(`${requested}.`) || requested.startsWith(`${full}.`),
      });
    },
  };
}

const secretsApi = {
  async get(key: string): Promise<string | undefined> {
    return secrets.get(key);
  },
  async store(key: string, value: string): Promise<void> {
    secrets.set(key, value);
    secretChangeEmitter.fire({ key });
  },
  async delete(key: string): Promise<void> {
    secrets.delete(key);
    secretChangeEmitter.fire({ key });
  },
  async keys(): Promise<string[]> {
    return [...secrets.keys()];
  },
  onDidChange: secretChangeEmitter.event,
};

const vscodeMock = {
  EventEmitter: MockEventEmitter,
  CancellationError: MockCancellationError,
  LanguageModelTextPart: MockTextPart,
  LanguageModelToolCallPart: MockToolCallPart,
  LanguageModelDataPart: MockDataPart,
  LanguageModelChatToolMode: { Auto: 1, Required: 2 },
  LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1 },
  ThemeColor: MockThemeColor,
  Uri: {
    joinPath(base: { path?: string; fsPath?: string }, ...parts: string[]) {
      return { path: [base.path ?? base.fsPath ?? '', ...parts].join('/') };
    },
  },
  workspace: {
    getConfiguration: (section: string) => createConfiguration(section),
    onDidChangeConfiguration: (listener: Listener<FakeConfigChangeEvent>) => configChangeEmitter.event(listener),
  },
  window: {
    showInformationMessage: async (...args: unknown[]) => {
      infoMessages.push(String(args[0]));
      return undefined;
    },
    showWarningMessage: async (...args: unknown[]) => {
      warningMessages.push(String(args[0]));
      return undefined;
    },
    showErrorMessage: async (...args: unknown[]) => {
      errorMessages.push(String(args[0]));
      return undefined;
    },
    createStatusBarItem: (id: string, alignment?: number, priority?: number) => {
      const item: any = { id, alignment, priority, visible: false, disposed: false };
      item.show = () => {
        item.visible = true;
      };
      item.hide = () => {
        item.visible = false;
      };
      item.dispose = () => {
        item.disposed = true;
      };
      statusBarItems.push(item);
      return item;
    },
    createWebviewPanel: (viewType: string, title: string, showOptions: unknown, options: unknown) => {
      let receiveListener: ((message: unknown) => unknown) | undefined;
      let disposeListener: (() => unknown) | undefined;
      const postedMessages: any[] = [];
      const panel: any = {
        viewType,
        title,
        showOptions,
        options,
        postedMessages,
        revealCount: 0,
        webview: {
          html: '',
          cspSource: 'vscode-webview://test',
          postMessage: async (message: unknown) => {
            postedMessages.push(message);
            return true;
          },
          onDidReceiveMessage: (listener: (message: unknown) => unknown) => {
            receiveListener = listener;
            return {
              dispose: () => {
                receiveListener = undefined;
              },
            };
          },
        },
        reveal: () => {
          panel.revealCount += 1;
        },
        dispose: () => {
          if (disposeListener) {
            disposeListener();
          }
        },
        onDidDispose: (listener: () => unknown) => {
          disposeListener = listener;
          return {
            dispose: () => {
              disposeListener = undefined;
            },
          };
        },
        send: async (message: unknown) => {
          if (!receiveListener) {
            throw new Error('No webview message listener registered');
          }
          return await receiveListener(message);
        },
      };
      webviewPanels.push(panel);
      return panel;
    },
    withProgress: async (
      _options: unknown,
      task: (progress: { report(value: unknown): void }, token: unknown) => Promise<unknown>,
    ) =>
      task(
        { report: () => undefined },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) },
      ),
  },
  commands: {
    registerCommand: (id: string, callback: (...args: unknown[]) => unknown) => {
      registeredCommands.set(id, callback);
      return { dispose: () => registeredCommands.delete(id) };
    },
    async executeCommand(id: string, ...args: unknown[]): Promise<unknown> {
      const callback = registeredCommands.get(id);
      if (!callback) {
        throw new Error(`Command not found: ${id}`);
      }
      return await callback(...args);
    },
    async getCommands(): Promise<string[]> {
      return [...registeredCommands.keys()];
    },
  },
  lm: {
    registerLanguageModelChatProvider: (vendor: string, modelProvider: any) => {
      assert.equal(vendor, 'ocga');
      provider = modelProvider;
      return { dispose: () => undefined };
    },
  },
};

const moduleLoader = Module as unknown as {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
};
const originalLoad = moduleLoader._load;
moduleLoader._load = function loadWithVscodeMock(this: unknown, request: string, parent: unknown, isMain: boolean) {
  if (request === 'vscode') {
    return vscodeMock;
  }
  return originalLoad.call(this, request, parent, isMain);
};

const requireFromPackage = createRequire(path.join(process.cwd(), 'package.json'));
let extensionModule: { activate(context: unknown): void; deactivate(): void };
try {
  extensionModule = requireFromPackage('./dist/extension.js') as {
    activate(context: unknown): void;
    deactivate(): void;
  };
} finally {
  moduleLoader._load = originalLoad;
}

test('extension integrates manage commands, model catalog and chat streaming', async (t) => {
  const globalState = new FakeMemento();
  const subscriptions: Array<{ dispose?(): void }> = [];
  extensionModule.activate({
    subscriptions,
    globalState,
    secrets: secretsApi,
    extensionUri: { path: '/tmp/ocga-extension', fsPath: '/tmp/ocga-extension' },
    extension: { packageJSON: { version: '2026.12.17' } },
  });

  assert.deepEqual([...registeredCommands.keys()].sort(), ['ocga.manage', 'ocga.updateModels']);
  assert.ok(provider, 'language model provider should be registered');

  await flushAsync();
  assert.equal(statusBarItems.length, 1);
  const statusBarItem = statusBarItems[0];
  assert.equal(statusBarItem.id, 'ocga.status');
  assert.equal(statusBarItem.alignment, 1);
  assert.equal(statusBarItem.command, 'ocga.manage');
  assert.equal(statusBarItem.visible, true);
  assert.match(String(statusBarItem.text), /OCGA/);
  assert.match(String(statusBarItem.tooltip), /点击打开配置面板/);
  assert.equal(statusBarItem.backgroundColor?.id, 'statusBarItem.warningBackground');

  let changeEvents = 0;
  provider.onDidChangeLanguageModelChatInformation(() => {
    changeEvents += 1;
  });

  const modelsPayload = {
    object: 'list',
    data: [
      {
        id: 'server-model-a',
        display_name: 'Server Model A',
        description: 'Model served by the integration mock',
        created: 1800000000,
        endpoints: ['/v1/chat/completions'],
        context_window: 1_000_000,
        max_input_tokens: 1_000_000,
        max_output_tokens: 384_000,
        capabilities: { tool_calling: true, vision: true, thinking: true },
        reasoning: {
          default_effort: 'high',
          supported_efforts: ['low', 'high', 'max'],
          chat_supported_efforts: ['none', 'low', 'high', 'max'],
        },
      },
    ],
  };

  const capturedRequests: CapturedChatRequest[] = [];
  let responseKind: 'tool' | 'final' | 'simple' | 'plainReasoning' = 'tool';

  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === 'GET' && request.url === '/v1/models') {
        if (request.headers.authorization !== 'Bearer ocga_manage_key') {
          response.writeHead(401, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Missing API key', code: 'invalid_api_key' } }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(modelsPayload));
        return;
      }

      if (request.method === 'GET' && request.url === '/healthz') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', version: '9.9.9' }));
        return;
      }

      if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        const rawBody = await readBody(request);
        const body = JSON.parse(rawBody) as unknown;
        capturedRequests.push({
          method: request.method,
          url: request.url,
          authorization: request.headers.authorization,
          userAgent: request.headers['user-agent'],
          body,
        });

        if (request.headers.authorization !== 'Bearer ocga_manage_key') {
          response.writeHead(401, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Missing API key', code: 'invalid_api_key' } }));
          return;
        }

        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const send = (payload: unknown) => response.write(`data: ${JSON.stringify(payload)}\n\n`);
        if (responseKind === 'tool') {
          send({ choices: [{ delta: { reasoning_content: 'step by step' } }] });
          send({ choices: [{ delta: { content: 'checking' } }] });
          send({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
                    },
                  ],
                },
              },
            ],
          });
          send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        } else if (responseKind === 'final') {
          send({ choices: [{ delta: { content: 'final answer' }, finish_reason: 'stop' }] });
        } else if (responseKind === 'plainReasoning') {
          send({ choices: [{ delta: { reasoning_content: 'plain thinking' } }] });
          send({ choices: [{ delta: { content: 'plain final answer' }, finish_reason: 'stop' }] });
        } else {
          send({ choices: [{ delta: { content: 'simple answer' }, finish_reason: 'stop' }] });
        }
        response.write('data: [DONE]\n\n');
        response.end();
        return;
      }

      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'not found' } }));
    })().catch((error: unknown) => {
      response.writeHead(500);
      response.end(String(error));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Unexpected server address');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await t.test('unconfigured provider returns no models and updateModels warns', async () => {
      const models = await provider.provideLanguageModelChatInformation({ silent: true }, createToken());
      assert.deepEqual(models, []);

      await vscodeMock.commands.executeCommand('ocga.updateModels');
      assert.match(warningMessages[warningMessages.length - 1] ?? '', /尚未配置服务地址/);

      const prompted = await provider.provideLanguageModelChatInformation({ silent: false }, createToken());
      assert.deepEqual(prompted, []);
      assert.match(infoMessages[infoMessages.length - 1] ?? '', /尚未配置/);
    });

    await t.test('manage command opens config panel and panel saves configuration', async () => {
      await vscodeMock.commands.executeCommand('ocga.manage');
      assert.equal(webviewPanels.length, 1);
      const panel = webviewPanels[0];
      assert.equal(panel.title, 'OCGA 配置');
      assert.equal(panel.viewType, 'ocga.config');
      assert.match(panel.webview.html, /OCGA 配置/);
      assert.match(panel.webview.html, /id="base-url"/);
      assert.match(panel.webview.html, /id="api-key"/);
      assert.doesNotMatch(panel.webview.html, /id="reasoning-effort"/);
      assert.match(panel.webview.html, /Configure Model/);
      assert.equal(panel.iconPath.path, '/tmp/ocga-extension/resources/icon.png');

      const scriptMatch = panel.webview.html.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch, 'panel script tag should exist');
      assert.doesNotThrow(() => new Function(scriptMatch[2]));
      const htmlIds = [...panel.webview.html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
      assert.equal(new Set(htmlIds).size, htmlIds.length, 'panel HTML ids should be unique');
      const referencedIds = [...scriptMatch[2].matchAll(/getElementById\('([^']+)'\)/g)].map(
        (match) => match[1],
      );
      for (const id of referencedIds) {
        assert.ok(htmlIds.includes(id), `panel script references missing id: ${id}`);
      }

      await panel.send({ type: 'ready' });
      const initialState = panel.postedMessages.filter((message: any) => message.type === 'state').at(-1).state;
      assert.equal(initialState.baseUrl, '');
      assert.equal(initialState.hasApiKey, false);
      assert.equal('reasoningEffort' in initialState, false);
      assert.deepEqual(initialState.catalog, { source: 'default', models: [] });

      await panel.send({
        type: 'save',
        form: { baseUrl: `${baseUrl}/v1/`, apiKey: 'ocga_manage_key' },
      });

      assert.equal(settings.get('baseUrl'), baseUrl);
      assert.equal(settings.has('reasoningEffort'), false);
      assert.equal(settings.has('ocga.apiKey'), false);
      assert.equal(secrets.get('ocga.apiKey'), 'ocga_manage_key');

      const saveNotice = panel.postedMessages.filter((message: any) => message.type === 'notice').at(-1);
      assert.equal(saveNotice.level, 'success');
      assert.equal(saveNotice.action, 'save');
      assert.equal(saveNotice.persisted, true);
      assert.equal(saveNotice.message, '配置已保存。');

      const stateAfterSave = panel.postedMessages.filter((message: any) => message.type === 'state').at(-1).state;
      assert.equal(stateAfterSave.baseUrl, baseUrl);
      assert.equal(stateAfterSave.hasApiKey, true);
      assert.equal('reasoningEffort' in stateAfterSave, false);
      assert.equal(stateAfterSave.catalog.source, 'default');

      await panel.send({ type: 'save', form: { baseUrl, apiKey: '' } });
      assert.equal(settings.has('reasoningEffort'), false);
      assert.equal(secrets.get('ocga.apiKey'), 'ocga_manage_key');
      assert.deepEqual(errorMessages, []);
      assert.ok(changeEvents > 0);

      await flushAsync();
      assert.equal(statusBarItem.backgroundColor, undefined);
      assert.match(String(statusBarItem.tooltip), new RegExp(baseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

      await vscodeMock.commands.executeCommand('ocga.manage');
      assert.equal(webviewPanels.length, 1);
      assert.equal(panel.revealCount, 1);

      await panel.send({ type: 'save', form: { baseUrl: 'ftp://bad', apiKey: '' } });
      const invalidNotice = panel.postedMessages.filter((message: any) => message.type === 'notice').at(-1);
      assert.equal(invalidNotice.level, 'error');
      assert.match(invalidNotice.message, /服务地址无效/);
      assert.equal(settings.get('baseUrl'), baseUrl);

      await panel.send({ type: 'test', form: { baseUrl, apiKey: '' } });
      const testNotice = panel.postedMessages.filter((message: any) => message.type === 'notice').at(-1);
      assert.equal(testNotice.level, 'success');
      assert.match(testNotice.message, /连接成功（OCGA 9\.9\.9）：返回 1 个模型/);

      // Testing/updating with an empty base URL input must not clear the saved base URL.
      await panel.send({ type: 'test', form: { baseUrl: '', apiKey: '' } });
      assert.equal(settings.get('baseUrl'), baseUrl);
      const emptyBaseTestNotice = panel.postedMessages.filter((message: any) => message.type === 'notice').at(-1);
      assert.equal(emptyBaseTestNotice.level, 'success');
      assert.match(emptyBaseTestNotice.message, /连接成功/);

      const defaults = await provider.provideLanguageModelChatInformation({ silent: true }, createToken());
      assert.equal(defaults.length, 2);
      assert.equal(defaults[0].id, 'deepseek-v4.1-flash@ocga');
      assert.equal(defaults[1].id, 'deepseek-v4.1-flash-fast@ocga');
      assert.equal(defaults.some((entry: any) => String(entry.id).endsWith('-fast')), false);
      assert.equal(defaults[0].maxInputTokens, 900_000);
      assert.equal(defaults[0].maxOutputTokens, 100_000);
      assert.deepEqual(defaults[0].capabilities, { imageInput: true, toolCalling: true });
      assert.equal(defaults[0].isBYOK, true);
      assert.equal(defaults[0].isUserSelectable, true);
      const defaultSchema = defaults[0].configurationSchema;
      assert.ok(defaultSchema);
      assert.deepEqual(Object.keys(defaultSchema.properties), ['reasoningEffort']);
      assert.deepEqual(defaultSchema.properties.reasoningEffort.enum, ['none', 'low', 'high', 'max']);
      assert.equal(defaultSchema.properties.reasoningEffort.default, 'high');

      await panel.send({ type: 'updateModels', form: { baseUrl: '', apiKey: '' } });
      assert.equal(settings.get('baseUrl'), baseUrl);
      const emptyBaseUpdateNotice = panel.postedMessages
        .filter((message: any) => message.type === 'notice')
        .at(-1);
      assert.equal(emptyBaseUpdateNotice.level, 'success');
      assert.match(emptyBaseUpdateNotice.message, /模型列表已更新/);
    });

    await t.test('updateModels command and panel action manually sync and cache /v1/models', async () => {
      const panel = webviewPanels[0];
      const eventsBefore = changeEvents;
      await vscodeMock.commands.executeCommand('ocga.updateModels');

      assert.ok(changeEvents > eventsBefore);
      assert.match(infoMessages[infoMessages.length - 1] ?? '', /模型列表已更新（1 个）/);
      assert.match(infoMessages[infoMessages.length - 1] ?? '', /Server Model A/);

      const models = await provider.provideLanguageModelChatInformation({ silent: true }, createToken());
      assert.equal(models.length, 1);
      const model = models[0];
      assert.equal(model.id, 'server-model-a@ocga');
      assert.equal(model.name, 'Server Model A');
      assert.equal(model.maxInputTokens, 900_000);
      assert.equal(model.maxOutputTokens, 100_000);
      assert.equal(model.capabilities.imageInput, true);
      assert.equal(model.capabilities.toolCalling, true);
      assert.deepEqual(model.configurationSchema.properties.reasoningEffort.enum, [
        'none',
        'low',
        'high',
        'max',
      ]);
      assert.equal(model.configurationSchema.properties.reasoningEffort.default, 'high');
      assert.equal(model.isBYOK, true);
      assert.match(model.tooltip, new RegExp(baseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

      await flushAsync();
      const cachedState = panel.postedMessages.filter((message: any) => message.type === 'state').at(-1).state;
      assert.equal(cachedState.catalog.source, 'cache');
      assert.equal(cachedState.catalog.models[0].id, 'server-model-a');

      modelsPayload.data[0].display_name = 'Server Model A2';
      await panel.send({ type: 'updateModels', form: { baseUrl, apiKey: '' } });
      const updateNotice = panel.postedMessages.filter((message: any) => message.type === 'notice').at(-1);
      assert.equal(updateNotice.level, 'success');
      assert.match(updateNotice.message, /模型列表已更新（1 个）：Server Model A2/);

      const renamed = await provider.provideLanguageModelChatInformation({ silent: true }, createToken());
      assert.equal(renamed[0].name, 'Server Model A2');
    });

    await t.test('provideLanguageModelChatResponse streams text and tool calls, then replays reasoning', async () => {
      const model = (await provider.provideLanguageModelChatInformation({ silent: true }, createToken()))[0];
      const tool = {
        name: 'read_file',
        description: 'Read a file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      };

      responseKind = 'tool';
      const firstProgress = createProgress();
      await provider.provideLanguageModelChatResponse(
        model,
        [{ role: 1, content: [{ value: 'read a.txt' }] }],
        { tools: [tool], toolMode: 2 },
        firstProgress,
        createToken(),
      );

      assert.equal(firstProgress.parts.length, 2);
      assert.ok(firstProgress.parts[0] instanceof MockTextPart);
      assert.equal((firstProgress.parts[0] as MockTextPart).value, 'checking');
      assert.ok(firstProgress.parts[1] instanceof MockToolCallPart);
      const reportedTool = firstProgress.parts[1] as MockToolCallPart;
      assert.equal(reportedTool.callId, 'call_1');
      assert.equal(reportedTool.name, 'read_file');
      assert.deepEqual(reportedTool.input, { path: 'a.txt' });

      const firstRequest = capturedRequests[capturedRequests.length - 1];
      assert.equal(firstRequest.url, '/v1/chat/completions');
      assert.equal(firstRequest.authorization, 'Bearer ocga_manage_key');
      assert.match(firstRequest.userAgent ?? '', /^ocga-vscode\//);
      assert.equal(firstRequest.body.model, 'server-model-a');
      assert.equal(firstRequest.body.stream, true);
      assert.equal(firstRequest.body.reasoning_effort, 'high');
      assert.equal(firstRequest.body.tool_choice, 'required');
      assert.equal(firstRequest.body.tools[0].function.name, 'read_file');
      assert.deepEqual(firstRequest.body.messages, [{ role: 'user', content: 'read a.txt' }]);

      responseKind = 'final';
      const secondProgress = createProgress();
      await provider.provideLanguageModelChatResponse(
        model,
        [
          { role: 1, content: [{ value: 'read a.txt' }] },
          {
            role: 2,
            content: [
              { value: 'checking' },
              { callId: 'call_1', name: 'read_file', input: { path: 'a.txt' } },
            ],
          },
          { role: 1, content: [{ callId: 'call_1', content: [{ value: 'file content' }] }] },
        ],
        { tools: [tool], toolMode: 1 },
        secondProgress,
        createToken(),
      );

      assert.equal(secondProgress.parts.length, 1);
      assert.ok(secondProgress.parts[0] instanceof MockTextPart);
      assert.equal((secondProgress.parts[0] as MockTextPart).value, 'final answer');

      const secondRequest = capturedRequests[capturedRequests.length - 1];
      assert.equal(secondRequest.body.tool_choice, 'auto');
      assert.deepEqual(secondRequest.body.messages, [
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
          reasoning_content: 'step by step',
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'file content' },
      ]);
    });

    await t.test('plain assistant reasoning is replayed and missing reasoning is backfilled for tools', async () => {
      const model = (await provider.provideLanguageModelChatInformation({ silent: true }, createToken()))[0];
      const tool = {
        name: 'read_file',
        description: 'Read a file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      };

      responseKind = 'plainReasoning';
      const firstProgress = createProgress();
      await provider.provideLanguageModelChatResponse(
        model,
        [{ role: 1, content: [{ value: 'plain question' }] }],
        { toolMode: 1 },
        firstProgress,
        createToken(),
      );
      assert.equal(firstProgress.parts.length, 1);
      assert.equal((firstProgress.parts[0] as MockTextPart).value, 'plain final answer');

      // Next request carries tools and the plain assistant history (no tool_calls).
      responseKind = 'simple';
      const secondProgress = createProgress();
      await provider.provideLanguageModelChatResponse(
        model,
        [
          { role: 1, content: [{ value: 'plain question' }] },
          { role: 2, content: [{ value: 'plain final answer' }] },
          { role: 2, content: [{ value: 'history without cached reasoning' }] },
          { role: 1, content: [{ value: 'follow up' }] },
        ],
        { tools: [tool], toolMode: 1 },
        secondProgress,
        createToken(),
      );
      assert.equal(secondProgress.parts.length, 1);

      const request = capturedRequests[capturedRequests.length - 1];
      assert.deepEqual(request.body.messages, [
        { role: 'user', content: 'plain question' },
        { role: 'assistant', content: 'plain final answer', reasoning_content: 'plain thinking' },
        { role: 'assistant', content: 'history without cached reasoning', reasoning_content: '' },
        { role: 'user', content: 'follow up' },
      ]);
    });

    await t.test('Copilot modelConfiguration controls reasoning effort per request', async () => {
      const model = (await provider.provideLanguageModelChatInformation({ silent: true }, createToken()))[0];
      responseKind = 'simple';

      const lowProgress = createProgress();
      await provider.provideLanguageModelChatResponse(
        model,
        [{ role: 1, content: [{ value: 'hi' }] }],
        { toolMode: 1, modelConfiguration: { reasoningEffort: 'low' } },
        lowProgress,
        createToken(),
      );
      assert.equal(lowProgress.parts.length, 1);
      assert.equal((lowProgress.parts[0] as MockTextPart).value, 'simple answer');
      let request = capturedRequests[capturedRequests.length - 1];
      assert.equal(request.body.reasoning_effort, 'low');
      assert.equal(request.body.thinking, undefined);

      const noneProgress = createProgress();
      await provider.provideLanguageModelChatResponse(
        model,
        [{ role: 1, content: [{ value: 'hi' }] }],
        { toolMode: 1, modelConfiguration: { reasoningEffort: 'none' } },
        noneProgress,
        createToken(),
      );
      request = capturedRequests[capturedRequests.length - 1];
      assert.deepEqual(request.body.thinking, { type: 'disabled' });
      assert.equal(request.body.reasoning_effort, undefined);
      assert.equal(request.body.tools, undefined);

      // serviceTier is not a supported model configuration; it is ignored and
      // the model's declared default effort is used.
      const tierProgress = createProgress();
      await provider.provideLanguageModelChatResponse(
        model,
        [{ role: 1, content: [{ value: 'hi' }] }],
        { toolMode: 1, modelConfiguration: { serviceTier: 'fast' } },
        tierProgress,
        createToken(),
      );
      request = capturedRequests[capturedRequests.length - 1];
      assert.equal(request.body.reasoning_effort, 'high');
      assert.equal(request.body.thinking, undefined);
      assert.equal(request.body.service_tier, undefined);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
