import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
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

class MockThinkingPart {
  constructor(
    readonly value: string | string[],
    readonly id?: string,
    readonly metadata?: { readonly [key: string]: unknown },
  ) {}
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

async function waitFor(
  predicate: () => boolean,
  description: string,
  timeoutMs = 2000,
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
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
const addedLanguageModelGroups: any[] = [];
const existingLanguageModelGroups = new Set<string>();
const externalCommands: Array<{ id: string; args: unknown[] }> = [];
let clipboardText = '';
let addLanguageModelGroupError: Error | undefined;
let errorMessageChoice: string | undefined;
let warningMessageChoice: string | undefined;
let warningMessageHook: (() => void) | undefined;
let infoMessageChoice: string | undefined;
const infoMessages: string[] = [];
const infoMessageActions: string[][] = [];
const warningMessages: string[] = [];
const errorMessages: string[] = [];
const configChangeEmitter = new MockEventEmitter<FakeConfigChangeEvent>();
const secretChangeEmitter = new MockEventEmitter<{ key: string }>();
const statusBarItems: any[] = [];
const webviewPanels: any[] = [];

let provider: any;

function createConfiguration(section = '') {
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
      const full = section ? `${section}.${key}` : key;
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
  LanguageModelThinkingPart: MockThinkingPart,
  LanguageModelToolCallPart: MockToolCallPart,
  LanguageModelDataPart: MockDataPart,
  LanguageModelChatToolMode: { Auto: 1, Required: 2 },
  LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1 },
  ThemeColor: MockThemeColor,
  env: {
    remoteName: undefined as string | undefined,
    clipboard: {
      writeText: async (value: string) => {
        clipboardText = value;
      },
    },
  },
  Uri: {
    joinPath(base: { path?: string; fsPath?: string }, ...parts: string[]) {
      return { path: [base.path ?? base.fsPath ?? '', ...parts].join('/') };
    },
  },
  workspace: {
    isAgentManaged: false as boolean,
    workspaceFolders: undefined as Array<{ uri: { scheme: string; authority: string } }> | undefined,
    getConfiguration: (section?: string) => createConfiguration(section),
    onDidChangeConfiguration: (listener: Listener<FakeConfigChangeEvent>) => configChangeEmitter.event(listener),
  },
  window: {
    showInformationMessage: async (...args: unknown[]) => {
      infoMessages.push(String(args[0]));
      infoMessageActions.push(args.slice(1).map(String));
      return infoMessageChoice;
    },
    showWarningMessage: async (...args: unknown[]) => {
      warningMessages.push(String(args[0]));
      warningMessageHook?.();
      return warningMessageChoice;
    },
    showErrorMessage: async (...args: unknown[]) => {
      errorMessages.push(String(args[0]));
      return errorMessageChoice;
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
      if (id === 'lm.addLanguageModelsProviderGroup') {
        if (addLanguageModelGroupError) {
          throw addLanguageModelGroupError;
        }
        const group = args[0] as { name?: string; vendor?: string };
        const key = `${group?.vendor}:${group?.name}`;
        if (existingLanguageModelGroups.has(key)) {
          throw new Error(
            `Language model group with name ${group?.name} already exists for vendor ${group?.vendor}`,
          );
        }
        existingLanguageModelGroups.add(key);
        addedLanguageModelGroups.push(group);
        return group;
      }
      if (
        id === 'workbench.action.openSettings' ||
        id === 'workbench.action.chat.manage' ||
        id === 'workbench.action.openLanguageModelsJson' ||
        id === 'workbench.action.reloadWindow'
      ) {
        externalCommands.push({ id, args });
        return undefined;
      }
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
    selectChatModels: async () => [],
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
  const profileDir = mkdtempSync(path.join(tmpdir(), 'ocga-profile-'));
  const storageDir = path.join(profileDir, 'globalStorage', 'wispw.ocga');
  mkdirSync(storageDir, { recursive: true });
  const pad2 = (value: number) => String(value).padStart(2, '0');
  const formatLocalDate = (date: Date) =>
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const now = new Date();
  const todayDate = formatLocalDate(now);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12, 0, 0);
  const yesterdayDate = formatLocalDate(yesterday);
  const yesterdayStartedAt = yesterday.getTime();
  await globalState.update('ocga.usages.history.v1', {
    days: {
      [yesterdayDate]: {
        summary: {
          date: yesterdayDate,
          promptTokens: 30,
          completionTokens: 6,
          cacheHitTokens: 10,
          reasoningTokens: 2,
          totalTokens: 36,
          requests: 2,
          estimatedRequests: 0,
          models: [
            {
              model: 'yesterday-model',
              requests: 2,
              promptTokens: 30,
              completionTokens: 6,
              cacheHitTokens: 10,
              reasoningTokens: 2,
              totalTokens: 36,
              estimatedRequests: 0,
            },
          ],
        },
        records: [
          {
            id: 'req_yesterday_2',
            model: 'yesterday-model',
            startedAt: yesterdayStartedAt + 10_000,
            firstChunkAt: yesterdayStartedAt + 10_080,
            finishedAt: yesterdayStartedAt + 10_500,
            status: 'completed',
            promptTokens: 20,
            completionTokens: 4,
            cacheHitTokens: 10,
            reasoningTokens: 2,
            totalTokens: 24,
            estimated: false,
            ttftMs: 80,
            durationMs: 420,
            outputSpeed: 4 / 0.42,
          },
          {
            id: 'req_yesterday_1',
            model: 'yesterday-model',
            startedAt: yesterdayStartedAt,
            firstChunkAt: yesterdayStartedAt + 120,
            finishedAt: yesterdayStartedAt + 620,
            status: 'completed',
            promptTokens: 10,
            completionTokens: 2,
            cacheHitTokens: 0,
            reasoningTokens: 0,
            totalTokens: 12,
            estimated: true,
            ttftMs: 120,
            durationMs: 500,
            outputSpeed: 4,
          },
        ],
      },
    },
  });
  const subscriptions: Array<{ dispose?(): void }> = [];
  extensionModule.activate({
    subscriptions,
    globalState,
    globalStorageUri: { path: storageDir, fsPath: storageDir },
    secrets: secretsApi,
    extensionUri: { path: '/tmp/ocga-extension', fsPath: '/tmp/ocga-extension' },
    extension: { packageJSON: { version: '2026.12.17' } },
  });

  assert.deepEqual([...registeredCommands.keys()].sort(), [
    'ocga.configureCopilotHarness',
    'ocga.manage',
    'ocga.stats',
    'ocga.updateModels',
  ]);
  assert.ok(provider, 'language model provider should be registered');

  await flushAsync();
  assert.equal(statusBarItems.length, 1);
  const statusBarItem = statusBarItems[0];
  assert.equal(statusBarItem.id, 'ocga.status');
  assert.equal(statusBarItem.alignment, 2);
  assert.equal(statusBarItem.command, 'ocga.stats');
  assert.equal(statusBarItem.visible, true);
  assert.match(String(statusBarItem.text), /OCGA/);
  assert.match(String(statusBarItem.tooltip), /点击打开统计面板/);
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
  let responseKind: 'tool' | 'final' | 'simple' | 'plainReasoning' | 'slow' = 'tool';
  let releaseSlowStream: (() => void) | undefined;
  const releaseSlow = (): void => {
    const resolve = releaseSlowStream;
    releaseSlowStream = undefined;
    if (resolve) {
      resolve();
    }
  };
  let quotaMode: 'limited' | 'unlimited' = 'limited';
  const limitedQuota = {
    object: 'usage',
    key: { id: 'key_test_limited', name: '测试 Key（限额）' },
    daily: {
      usedTokens: 15760,
      limitTokens: 100000000,
      remainingTokens: 99984240,
      remainingPercent: 99.98,
      unlimited: false,
      windowStart: 1797436800000,
      resetsAt: 1797523200000,
      secondsUntilReset: 5677,
    },
    sampledAt: 1797517523571,
  };
  const unlimitedQuota = {
    object: 'usage',
    key: { id: 'key_test_unlimited', name: '测试 Key（无限制）' },
    daily: {
      usedTokens: 387366173,
      limitTokens: null,
      remainingTokens: null,
      remainingPercent: 100,
      unlimited: true,
      windowStart: 1797436800000,
      resetsAt: 1797523200000,
      secondsUntilReset: 5653,
    },
    sampledAt: 1797517547322,
  };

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

      if (request.method === 'GET' && request.url === '/v1/usage') {
        if (request.headers.authorization !== 'Bearer ocga_manage_key') {
          response.writeHead(401, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Missing API key', code: 'invalid_api_key' } }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(quotaMode === 'limited' ? limitedQuota : unlimitedQuota));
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
          send({ choices: [{ delta: { reasoning_content: 'plain ' } }] });
          send({ choices: [{ delta: { reasoning_content: 'thinking' } }] });
          send({ choices: [{ delta: { content: 'plain final answer' }, finish_reason: 'stop' }] });
        } else if (responseKind === 'slow') {
          send({ choices: [{ delta: { content: 'live ' } }] });
          await new Promise<void>((resolve) => {
            releaseSlowStream = resolve;
          });
          send({ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] });
        } else {
          send({ choices: [{ delta: { content: 'simple answer' }, finish_reason: 'stop' }] });
        }
        send({ choices: [], usage: { prompt_tokens: 100 } });
        send({
          choices: [],
          usage: {
            completion_tokens: 20,
            prompt_cache_hit_tokens: 40,
            completion_tokens_details: { reasoning_tokens: 5 },
          },
        });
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
      assert.equal(panel.title, 'OCGA');
      assert.equal(panel.viewType, 'ocga.panel');
      assert.match(panel.webview.html, /OCGA 配置/);
      assert.match(panel.webview.html, /今日用量/);
      assert.match(panel.webview.html, /请求记录/);
      assert.match(panel.webview.html, /id="view-stats"/);
      assert.match(panel.webview.html, /id="view-settings"/);
      assert.match(panel.webview.html, /id="btn-open-settings"/);
      assert.match(panel.webview.html, /id="btn-back-stats"/);
      assert.match(panel.webview.html, /id="records-body"/);
      assert.match(panel.webview.html, /id="records-summary"/);
      assert.match(panel.webview.html, /id="records-pager"/);
      assert.match(panel.webview.html, /id="records-page-info"/);
      assert.match(panel.webview.html, /id="btn-records-prev"/);
      assert.match(panel.webview.html, /id="btn-records-next"/);
      assert.match(panel.webview.html, /id="day-bar"/);
      assert.match(panel.webview.html, /id="today-total-label"/);
      assert.match(
        panel.webview.html,
        /<th>时间<\/th>\s*<th>状态<\/th>\s*<th>思考等级<\/th>\s*<th class="num">输入<\/th>\s*<th class="num">输出<\/th>\s*<th class="num">缓存率<\/th>\s*<th class="num">耗时<\/th>\s*<th class="num">首字<\/th>\s*<th class="num">速度<\/th>/,
      );
      assert.match(panel.webview.html, /id="base-url"/);
      assert.match(panel.webview.html, /id="api-key"/);
      assert.match(panel.webview.html, /id="btn-configure-harness"/);
      assert.match(panel.webview.html, /id="harness-remote"/);
      assert.match(panel.webview.html, /id="harness-local"/);
      assert.match(panel.webview.html, /远端 Copilot Harness/);
      assert.doesNotMatch(panel.webview.html, /id="reasoning-effort"/);
      assert.match(panel.webview.html, /Configure Model/);
      assert.equal(panel.iconPath.path, '/tmp/ocga-extension/resources/icon.png');

      const scriptMatch = panel.webview.html.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch, 'panel script tag should exist');
      assert.doesNotThrow(() => new Function(scriptMatch[2]));
      assert.match(scriptMatch[2], /等待响应/);
      assert.match(scriptMatch[2], /输出中/);
      assert.match(scriptMatch[2], /type: 'setDate'/);
      assert.match(scriptMatch[2], /type: 'configureCopilotHarness'/);
      assert.match(scriptMatch[2], /RECORDS_PAGE_SIZE = 10/);
      assert.match(scriptMatch[2], /第 ' \+ recordsPage \+ ' \/ ' \+ recordsTotalPages \+ ' 页/);
      assert.match(panel.webview.html, /上一页/);
      assert.match(panel.webview.html, /下一页/);
      assert.match(panel.webview.html, /min-height: 100vh/);
      assert.match(panel.webview.html, /\.container \{ width: 100%; max-width: 1200px; margin: auto; \}/);
      assert.doesNotMatch(panel.webview.html, /records-card/);
      assert.doesNotMatch(panel.webview.html, /records-live/);
      assert.match(panel.webview.html, /table-layout: fixed/);
      const tableMatch = panel.webview.html.match(
        /<table class="stats-table records-table">([\s\S]*?)<\/table>/,
      );
      assert.ok(tableMatch, 'records table should exist');
      assert.match(
        tableMatch[1],
        /<colgroup>[\s\S]*?<\/colgroup>\s*<thead>[\s\S]*?<\/thead>\s*<tbody id="records-body"><\/tbody>/,
      );
      assert.equal((tableMatch[1].match(/<col style="width: \d+%" \/>/g) ?? []).length, 9);
      assert.equal((tableMatch[1].match(/<th[ >]/g) ?? []).length, 9);
      assert.match(panel.webview.html, /\.hero \{ align-items: flex-start; flex-wrap: wrap; \}/);
      assert.match(
        panel.webview.html,
        /\.hero-actions \{ margin-left: 0; width: 100%; justify-content: flex-start; \}/,
      );
      assert.doesNotMatch(panel.webview.html, /flex-wn/);
      assert.match(panel.webview.html, /\.stats-table \.num \{ text-align: center;/);
      assert.match(
        panel.webview.html,
        /\.records-table th, \.records-table td \{\s*text-align: center;\s*vertical-align: middle;\s*overflow: hidden;/,
      );
      assert.match(scriptMatch[2], /requestAnimationFrame/);
      assert.match(scriptMatch[2], /resolveLiveTiming/);
      assert.match(scriptMatch[2], /applyRecordToRow/);
      assert.match(scriptMatch[2], /function effortLabel/);
      assert.match(scriptMatch[2], /getElementById\('today-output'\)/);
      for (const id of [
        'today-total',
        'today-requests',
        'today-input',
        'today-output',
        'records-body',
        'records-summary',
        'records-pager',
        'records-page-info',
        'btn-records-prev',
        'btn-records-next',
        'day-bar',
        'quota-key',
        'quota-percent',
        'quota-progress-fill',
        'quota-details',
        'quota-reset',
        'quota-error',
        'btn-refresh-quota',
        'btn-configure-harness',
      ]) {
        assert.ok(
          scriptMatch[2].includes(`getElementById('${id}')`),
          `panel script should bind element: ${id}`,
        );
      }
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
      assert.equal(initialState.view, 'settings');
      assert.equal(initialState.baseUrl, '');
      assert.equal(initialState.hasApiKey, false);
      assert.equal(initialState.isRemote, false);
      assert.equal('reasoningEffort' in initialState, false);
      assert.deepEqual(initialState.catalog, { source: 'default', models: [] });
      assert.equal(initialState.usage.today.requests, 0);
      assert.equal(initialState.usage.today.totalTokens, 0);
      assert.equal(initialState.usage.quota.status, 'idle');
      assert.deepEqual(initialState.usage.records, []);
      assert.equal(initialState.usage.selectedDate, todayDate);
      assert.equal(initialState.usage.day.date, todayDate);
      assert.equal(initialState.usage.day.requests, 0);
      assert.deepEqual(initialState.usage.days, [
        { date: todayDate, requests: 0, totalTokens: 0 },
        { date: yesterdayDate, requests: 2, totalTokens: 36 },
      ]);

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

    await t.test('stats panel and status bar show quota and local usage', async () => {
      const panel = webviewPanels[0];

      await waitFor(() => String(statusBarItem.text).startsWith('$(graph) 99.98%'), 'limited quota status bar');
      assert.equal(statusBarItem.text, '$(graph) 99.98% · 15.8K');
      assert.match(String(statusBarItem.tooltip), /剩余额度：99\.98%/);
      assert.match(String(statusBarItem.tooltip), /已用 Token：15,760 \/ 100,000,000/);
      assert.match(String(statusBarItem.tooltip), /本机今日：0 tokens/);
      assert.equal(statusBarItem.backgroundColor, undefined);

      await panel.send({ type: 'setView', view: 'stats' });
      const stateAfterSetView = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      assert.equal(stateAfterSetView.view, 'stats');
      assert.equal(stateAfterSetView.usage.quota.status, 'ready');
      assert.equal(stateAfterSetView.usage.quota.quota.unlimited, false);
      assert.equal(stateAfterSetView.usage.quota.quota.remainingPercent, 99.98);
      assert.equal(stateAfterSetView.usage.quota.quota.usedTokens, 15760);

      quotaMode = 'unlimited';
      await panel.send({ type: 'refreshQuota' });
      await waitFor(() => statusBarItem.text === '$(graph) 387.4M', 'unlimited quota status bar');
      const unlimitedState = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      assert.equal(unlimitedState.usage.quota.status, 'ready');
      assert.equal(unlimitedState.usage.quota.quota.unlimited, true);
      assert.equal(unlimitedState.usage.quota.quota.limitTokens, null);
      assert.equal(unlimitedState.usage.quota.quota.usedTokens, 387366173);
      assert.match(String(statusBarItem.tooltip), /当前 Key 无每日额度限制/);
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

      assert.equal(firstProgress.parts.length, 3);
      assert.ok(firstProgress.parts[0] instanceof MockThinkingPart);
      assert.equal((firstProgress.parts[0] as MockThinkingPart).value, 'step by step');
      assert.ok(firstProgress.parts[1] instanceof MockTextPart);
      assert.equal((firstProgress.parts[1] as MockTextPart).value, 'checking');
      assert.ok(firstProgress.parts[2] instanceof MockToolCallPart);
      const reportedTool = firstProgress.parts[2] as MockToolCallPart;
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
      assert.equal(firstProgress.parts.length, 3);
      assert.ok(firstProgress.parts[0] instanceof MockThinkingPart);
      assert.equal((firstProgress.parts[0] as MockThinkingPart).value, 'plain ');
      assert.ok(firstProgress.parts[1] instanceof MockThinkingPart);
      assert.equal((firstProgress.parts[1] as MockThinkingPart).value, 'thinking');
      assert.ok(firstProgress.parts[2] instanceof MockTextPart);
      assert.equal((firstProgress.parts[2] as MockTextPart).value, 'plain final answer');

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

      // Even if the upstream response carries reasoning_content, disabling
      // thinking must not report thinking parts to VS Code.
      responseKind = 'plainReasoning';
      const disabledThinkingProgress = createProgress();
      await provider.provideLanguageModelChatResponse(
        model,
        [{ role: 1, content: [{ value: 'hi' }] }],
        { toolMode: 1, modelConfiguration: { reasoningEffort: 'none' } },
        disabledThinkingProgress,
        createToken(),
      );
      assert.equal(disabledThinkingProgress.parts.length, 1);
      assert.ok(disabledThinkingProgress.parts[0] instanceof MockTextPart);
      assert.equal((disabledThinkingProgress.parts[0] as MockTextPart).value, 'plain final answer');
      responseKind = 'simple';
    });

    await t.test('today usage stats aggregate successful response usage', async () => {
      const panel = webviewPanels[0];
      await panel.send({ type: 'refresh' });
      const state = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      const today = state.usage.today;
      assert.equal(today.date.length, 10);
      assert.equal(today.requests, 8);
      assert.equal(today.estimatedRequests, 0);
      assert.equal(today.promptTokens, 800);
      assert.equal(today.completionTokens, 160);
      assert.equal(today.cacheHitTokens, 320);
      assert.equal(today.reasoningTokens, 40);
      assert.equal(today.totalTokens, 960);
      assert.equal(today.models.length, 1);
      assert.deepEqual(today.models[0], {
        model: 'server-model-a',
        requests: 8,
        promptTokens: 800,
        completionTokens: 160,
        cacheHitTokens: 320,
        reasoningTokens: 40,
        totalTokens: 960,
        estimatedRequests: 0,
      });
      assert.match(String(statusBarItem.tooltip), /本机今日：960 tokens/);

      const records = state.usage.records as any[];
      assert.equal(records.length, 8);
      const efforts: string[] = [];
      for (const record of records) {
        assert.equal(record.model, 'server-model-a');
        assert.equal(record.status, 'completed');
        assert.equal(record.estimated, false);
        assert.equal(record.promptTokens, 100);
        assert.equal(record.completionTokens, 20);
        assert.equal(record.cacheHitTokens, 40);
        assert.ok(['none', 'low', 'high', 'max'].includes(record.effort));
        efforts.push(record.effort);
        assert.equal(record.reasoningTokens, 5);
        assert.equal(record.totalTokens, 120);
        assert.equal(typeof record.startedAt, 'number');
        assert.equal(typeof record.finishedAt, 'number');
        assert.equal(typeof record.ttftMs, 'number');
        assert.equal(typeof record.durationMs, 'number');
      }
      assert.ok(efforts.includes('high'));
      assert.ok(efforts.includes('none'));

      // The stats view action switches back to settings within the same panel.
      await panel.send({ type: 'setView', view: 'settings' });
      const settingsState = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      assert.equal(settingsState.view, 'settings');
      await vscodeMock.commands.executeCommand('ocga.stats');
      await waitFor(
        () =>
          panel.postedMessages
            .filter((message: any) => message.type === 'state')
            .at(-1)?.state?.view === 'stats',
        'stats command switches view',
      );
      const statsState = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      assert.equal(statsState.view, 'stats');
    });

    await t.test('panel switches between daily request records', async () => {
      const panel = webviewPanels[0];
      assert.equal(panel.viewType, 'ocga.panel');

      await panel.send({ type: 'setDate', date: yesterdayDate });
      const yesterdayState = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      assert.equal(yesterdayState.usage.selectedDate, yesterdayDate);
      assert.equal(yesterdayState.usage.day.date, yesterdayDate);
      assert.equal(yesterdayState.usage.day.requests, 2);
      assert.equal(yesterdayState.usage.day.totalTokens, 36);
      assert.equal(yesterdayState.usage.records.length, 2);
      assert.deepEqual(
        yesterdayState.usage.records.map((record: any) => record.id),
        ['req_yesterday_2', 'req_yesterday_1'],
      );
      assert.equal(yesterdayState.usage.records[0].ttftMs, 80);
      assert.equal(yesterdayState.usage.records[0].durationMs, 420);
      assert.equal(yesterdayState.usage.today.requests, 8);

      await panel.send({ type: 'setDate', date: todayDate });
      const todayState = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      assert.equal(todayState.usage.selectedDate, todayDate);
      assert.equal(todayState.usage.day.date, todayDate);
      assert.equal(todayState.usage.day.requests, 8);
      assert.equal(todayState.usage.records.length, 8);

      // An invalid date message is ignored.
      await panel.send({ type: 'setDate', date: 'not-a-date' });
      const ignoredState = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      assert.equal(ignoredState.usage.selectedDate, todayDate);
    });

    await t.test('streaming requests appear live in records and settle with real usage', async () => {
      const panel = webviewPanels[0];
      await panel.send({ type: 'setView', view: 'stats' });
      const model = (await provider.provideLanguageModelChatInformation({ silent: true }, createToken()))[0];

      responseKind = 'slow';
      releaseSlowStream = undefined;
      const progress = createProgress();
      const pending = provider.provideLanguageModelChatResponse(
        model,
        [{ role: 1, content: [{ value: 'record this stream live' }] }],
        { toolMode: 1 },
        progress,
        createToken(),
      );

      await waitFor(() => typeof releaseSlowStream === 'function', 'slow response to start streaming');
      await waitFor(() => {
        const lastState = panel.postedMessages
          .filter((message: any) => message.type === 'state')
          .at(-1)?.state;
        const record = lastState?.usage?.records?.[0];
        return Boolean(record && record.status === 'streaming' && record.completionTokens > 0);
      }, 'live streaming record in panel state');

      const liveState = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      const liveRecord = liveState.usage.records[0];
      assert.equal(liveRecord.status, 'streaming');
      assert.equal(liveRecord.model, 'server-model-a');
      assert.equal(liveRecord.estimated, true);
      assert.ok(liveRecord.promptTokens > 0);
      assert.ok(liveRecord.completionTokens > 0);
      assert.equal(liveRecord.totalTokens, liveRecord.promptTokens + liveRecord.completionTokens);
      assert.equal(typeof liveRecord.ttftMs, 'number');
      assert.equal(typeof liveRecord.durationMs, 'number');
      assert.equal(liveState.usage.today.requests, 8);
      assert.equal(liveState.usage.records.length, 9);

      releaseSlow();
      await pending;
      await waitFor(() => {
        const lastState = panel.postedMessages
          .filter((message: any) => message.type === 'state')
          .at(-1)?.state;
        const record = lastState?.usage?.records?.[0];
        return Boolean(record && record.status === 'completed');
      }, 'completed streaming record in panel state');

      const finalState = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      const finalRecord = finalState.usage.records[0];
      assert.equal(finalRecord.status, 'completed');
      assert.equal(finalRecord.estimated, false);
      assert.equal(finalRecord.promptTokens, 100);
      assert.equal(finalRecord.completionTokens, 20);
      assert.equal(finalRecord.cacheHitTokens, 40);
      assert.equal(finalRecord.reasoningTokens, 5);
      assert.equal(finalRecord.totalTokens, 120);
      assert.equal(typeof finalRecord.ttftMs, 'number');
      assert.ok(finalRecord.ttftMs >= 0);
      assert.equal(typeof finalRecord.durationMs, 'number');
      assert.ok(finalRecord.durationMs >= 0);
      assert.equal(typeof finalRecord.outputSpeed, 'number');
      assert.ok(finalRecord.outputSpeed > 0);
      assert.equal(finalState.usage.today.requests, 9);
      assert.equal(finalState.usage.today.totalTokens, 1080);
      assert.equal(finalState.usage.records.length, 9);
      assert.equal(progress.parts.length, 2);
      responseKind = 'simple';
    });

    await t.test('live prompt estimate reuses previous actual prompt tokens as baseline', async () => {
      const panel = webviewPanels[0];
      const model = (await provider.provideLanguageModelChatInformation({ silent: true }, createToken()))[0];
      const tool = {
        name: 'read_file',
        description: 'Read a file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      };
      const messages = [{ role: 1, content: [{ value: 'baseline seed question' }] }];

      responseKind = 'tool';
      await provider.provideLanguageModelChatResponse(
        model,
        messages,
        { tools: [tool], toolMode: 1 },
        createProgress(),
        createToken(),
      );

      responseKind = 'slow';
      releaseSlowStream = undefined;
      const pending = provider.provideLanguageModelChatResponse(
        model,
        messages,
        { tools: [tool], toolMode: 1 },
        createProgress(),
        createToken(),
      );
      await waitFor(() => typeof releaseSlowStream === 'function', 'baseline response to start streaming');
      await panel.send({ type: 'refresh' });
      const state = panel.postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      const liveRecord = state.usage.records[0];
      assert.equal(liveRecord.status, 'streaming');
      assert.equal(liveRecord.promptTokens, 100);

      releaseSlow();
      await pending;
      responseKind = 'simple';
    });

    await t.test('configureCopilotHarness registers the OCGA custom endpoint group', async () => {
      addedLanguageModelGroups.length = 0;
      existingLanguageModelGroups.clear();
      externalCommands.length = 0;
      infoMessageActions.length = 0;
      infoMessageChoice = undefined;
      warningMessageChoice = undefined;
      settings.delete('chat.agentHost.byokModels.enabled');
      settings.delete('chat.agentHost.byokModels.directEndpoints.enabled');
      vscodeMock.env.remoteName = 'ssh-remote';
      await webviewPanels[0].send({ type: 'refresh' });
      const remoteState = webviewPanels[0].postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      assert.equal(remoteState.isRemote, true);

      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');

      assert.equal(addedLanguageModelGroups.length, 1);
      const group = addedLanguageModelGroups[0];
      assert.equal(group.name, 'OCGA');
      assert.equal(group.vendor, 'customendpoint');
      assert.equal(group.apiType, 'chat-completions');
      assert.equal(group.apiKey, 'ocga_manage_key');
      assert.deepEqual(group.models.map((model: any) => model.id), ['server-model-a']);
      const endpoint = group.models[0];
      assert.equal(endpoint.name, 'Server Model A2');
      assert.equal(endpoint.url, `${baseUrl}/v1/chat/completions`);
      assert.equal(endpoint.toolCalling, true);
      assert.equal(endpoint.vision, true);
      assert.equal(endpoint.thinking, true);
      assert.equal(endpoint.maxInputTokens, 900_000);
      assert.equal(endpoint.maxOutputTokens, 100_000);
      assert.deepEqual(endpoint.supportsReasoningEffort, ['low', 'high', 'max']);
      assert.equal(endpoint.reasoningEffortFormat, 'chat-completions');
      assert.equal(settings.get('chat.agentHost.byokModels.enabled'), true);
      assert.equal(settings.get('chat.agentHost.byokModels.directEndpoints.enabled'), true);
      const firstMessage = infoMessages[infoMessages.length - 1] ?? '';
      assert.match(firstMessage, /已添加 1 个 OCGA 模型/);
      assert.match(
        firstMessage,
        /已启用 chat\.agentHost\.byokModels\.enabled、chat\.agentHost\.byokModels\.directEndpoints\.enabled/,
      );
      assert.match(firstMessage, /请重新加载窗口/);
      assert.ok(infoMessageActions[infoMessageActions.length - 1]?.includes('重新加载窗口'));

      infoMessageChoice = '重新加载窗口';
      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');
      infoMessageChoice = undefined;
      assert.equal(addedLanguageModelGroups.length, 1);
      const duplicateMessage = infoMessages[infoMessages.length - 1] ?? '';
      assert.match(duplicateMessage, /已存在 1 个“OCGA”分组并跳过/);
      assert.doesNotMatch(duplicateMessage, /已启用/);
      assert.match(duplicateMessage, /请重新加载窗口/);
      assert.ok(externalCommands.some((command) => command.id === 'workbench.action.reloadWindow'));

      const beforePanelTrigger = infoMessages.length;
      await webviewPanels[0].send({ type: 'configureCopilotHarness' });
      assert.equal(infoMessages.length, beforePanelTrigger + 1);
      assert.match(infoMessages[infoMessages.length - 1] ?? '', /已存在 1 个“OCGA”分组并跳过/);

      addLanguageModelGroupError = new Error('Vendor customendpoint not found');
      errorMessageChoice = '复制配置';
      clipboardText = '';
      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');
      addLanguageModelGroupError = undefined;
      errorMessageChoice = undefined;
      assert.match(errorMessages[errorMessages.length - 1] ?? '', /Vendor customendpoint not found/);
      assert.match(clipboardText, /"\$\{input:ocgaApiKey\}"/);
      assert.doesNotMatch(clipboardText, /ocga_manage_key/);
      assert.ok(clipboardText.includes(`${baseUrl}/v1/chat/completions`));
      vscodeMock.env.remoteName = undefined;
    });

    await t.test('configureCopilotHarness only cleans up duplicate custom endpoint config locally', async () => {
      addedLanguageModelGroups.length = 0;
      existingLanguageModelGroups.clear();
      externalCommands.length = 0;
      warningMessageChoice = undefined;
      infoMessageChoice = undefined;
      vscodeMock.env.remoteName = undefined;
      const modelsPath = path.join(profileDir, 'chatLanguageModels.json');
      const group = {
        name: 'OCGA',
        vendor: 'customendpoint',
        apiKey: '${input:chat.lm.secret.test}',
        models: [],
      };
      const otherGroup = { name: 'Other', vendor: 'openai', apiKey: 'other-key', models: [] };
      writeFileSync(modelsPath, JSON.stringify([group, otherGroup], undefined, '\t'), 'utf8');

      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');
      assert.equal(addedLanguageModelGroups.length, 0);
      assert.match(warningMessages[warningMessages.length - 1] ?? '', /当前为本地环境/);
      assert.match(warningMessages[warningMessages.length - 1] ?? '', /重复的 OCGA 模型/);
      assert.deepEqual(JSON.parse(readFileSync(modelsPath, 'utf8')), [group, otherGroup]);

      warningMessageChoice = '移除重复配置';
      infoMessageChoice = '重新加载窗口';
      const concurrentGroup = { name: 'Concurrent', vendor: 'openai', apiKey: 'concurrent-key', models: [] };
      warningMessageHook = () => {
        writeFileSync(modelsPath, JSON.stringify([group, otherGroup, concurrentGroup], undefined, '\t'), 'utf8');
      };
      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');
      warningMessageChoice = undefined;
      warningMessageHook = undefined;
      infoMessageChoice = undefined;
      assert.equal(addedLanguageModelGroups.length, 0);
      assert.deepEqual(JSON.parse(readFileSync(modelsPath, 'utf8')), [otherGroup, concurrentGroup]);
      assert.match(infoMessages[infoMessages.length - 1] ?? '', /已移除重复的 Custom Endpoint/);
      assert.ok(externalCommands.some((command) => command.id === 'workbench.action.reloadWindow'));

      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');
      assert.match(infoMessages[infoMessages.length - 1] ?? '', /无需配置远端 Copilot Harness/);
      assert.equal(addedLanguageModelGroups.length, 0);
    });

    await t.test('configureCopilotHarness configures Custom Endpoint in the Agents window', async () => {
      addedLanguageModelGroups.length = 0;
      existingLanguageModelGroups.clear();
      externalCommands.length = 0;
      infoMessageActions.length = 0;
      infoMessageChoice = undefined;
      warningMessageChoice = undefined;
      vscodeMock.env.remoteName = undefined;
      vscodeMock.workspace.isAgentManaged = true;
      settings.delete('chat.agentHost.byokModels.enabled');
      settings.delete('chat.agentHost.byokModels.directEndpoints.enabled');
      const modelsPath = path.join(profileDir, 'chatLanguageModels.json');
      const existingGroup = {
        name: 'OCGA',
        vendor: 'customendpoint',
        apiKey: '${input:chat.lm.secret.test}',
        models: [],
      };
      writeFileSync(modelsPath, JSON.stringify([existingGroup], undefined, '\t'), 'utf8');

      await webviewPanels[0].send({ type: 'refresh' });
      const agentsState = webviewPanels[0].postedMessages
        .filter((message: any) => message.type === 'state')
        .at(-1).state;
      assert.equal(agentsState.isRemote, true);

      const warningsBefore = warningMessages.length;
      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');
      assert.equal(warningMessages.length, warningsBefore);
      assert.equal(addedLanguageModelGroups.length, 1);
      assert.equal(addedLanguageModelGroups[0].name, 'OCGA');
      assert.equal(addedLanguageModelGroups[0].vendor, 'customendpoint');
      assert.equal(settings.get('chat.agentHost.byokModels.enabled'), true);
      assert.equal(settings.get('chat.agentHost.byokModels.directEndpoints.enabled'), true);
      assert.match(infoMessages[infoMessages.length - 1] ?? '', /已添加 1 个 OCGA 模型/);
      assert.deepEqual(JSON.parse(readFileSync(modelsPath, 'utf8')), [existingGroup]);
      vscodeMock.workspace.isAgentManaged = false;
    });

    await t.test('configureCopilotHarness offers to disable host proxy forwarding for WSL remotes', async () => {
      addedLanguageModelGroups.length = 0;
      existingLanguageModelGroups.clear();
      externalCommands.length = 0;
      infoMessageChoice = undefined;
      warningMessageChoice = undefined;
      vscodeMock.env.remoteName = undefined;
      vscodeMock.workspace.isAgentManaged = true;
      vscodeMock.workspace.workspaceFolders = [
        { uri: { scheme: 'vscode-remote', authority: 'wsl+Ubuntu-26.04' } },
      ];
      settings.delete('http.useLocalProxyConfiguration');

      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');
      const firstMessage = infoMessages[infoMessages.length - 1] ?? '';
      assert.match(firstMessage, /当前 WSL \/ 容器会话会经本机代理转发连接/);
      assert.ok(infoMessageActions[infoMessageActions.length - 1]?.includes('关闭本机代理转发'));

      infoMessageChoice = '关闭本机代理转发';
      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');
      infoMessageChoice = undefined;
      assert.equal(settings.get('http.useLocalProxyConfiguration'), false);
      assert.match(infoMessages[infoMessages.length - 1] ?? '', /已关闭本机代理转发/);

      await vscodeMock.commands.executeCommand('ocga.configureCopilotHarness');
      assert.match(infoMessages[infoMessages.length - 1] ?? '', /已存在 1 个“OCGA”分组并跳过/);
      assert.doesNotMatch(infoMessages[infoMessages.length - 1] ?? '', /本机代理转发/);
      assert.ok(!infoMessageActions[infoMessageActions.length - 1]?.includes('关闭本机代理转发'));

      vscodeMock.workspace.workspaceFolders = undefined;
      vscodeMock.workspace.isAgentManaged = false;
      settings.delete('http.useLocalProxyConfiguration');
    });
  } finally {
    for (const subscription of subscriptions) {
      subscription.dispose?.();
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(profileDir, { recursive: true, force: true });
  }
});
