import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { validateAndNormalizeBaseUrl } from './base-url';
import type { ConfigManager } from './config';
import { parseModelsResponse, type ModelCatalog, type StoredModelInfo } from './models';
import type { OcgaClient } from './ocga/client';
import type { OcgaChatModelProvider } from './provider';

const VIEW_TYPE = 'ocga.config';

type FormAction = 'save' | 'test' | 'updateModels';
type NoticeAction = FormAction | 'clearApiKey' | 'clearBaseUrl';
type NoticeLevel = 'info' | 'success' | 'error';

export interface ConfigPanelState {
  readonly baseUrl: string;
  readonly baseUrlError?: string;
  readonly hasApiKey: boolean;
  readonly catalog: {
    readonly source: 'cache' | 'default';
    readonly fetchedAt?: number;
    readonly models: readonly StoredModelInfo[];
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Webview configuration panel for OCGA BYOK settings, opened from the
 * bottom-left status bar entry or the `OCGA: 打开配置面板` command.
 */
export class ConfigPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly config: ConfigManager,
    private readonly catalog: ModelCatalog,
    private readonly client: OcgaClient,
    private readonly provider: OcgaChatModelProvider,
  ) {}

  dispose(): void {
    this.panel?.dispose();
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      void this.refresh();
      return;
    }

    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'OCGA 配置', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'resources', 'icon.png');
    panel.webview.html = renderConfigPanelHtml(panel.webview);

    const messageDisposable = panel.webview.onDidReceiveMessage((message: unknown) => this.handleMessage(message));
    panel.onDidDispose(() => {
      messageDisposable.dispose();
      if (this.panel === panel) {
        this.panel = undefined;
      }
    });

    void this.refresh();
  }

  async refresh(): Promise<void> {
    const panel = this.panel;
    if (!panel) {
      return;
    }
    const state = await this.buildState();
    if (this.panel !== panel) {
      return;
    }
    await this.postMessage({ type: 'state', state });
  }

  private async buildState(): Promise<ConfigPanelState> {
    const settings = this.config.getSettings();
    const hasApiKey = Boolean(await this.config.getApiKey());
    const baseUrl = settings.baseUrl ?? settings.rawBaseUrl;
    const snapshot: {
      readonly source: 'cache' | 'default';
      readonly fetchedAt?: number;
      readonly models: readonly StoredModelInfo[];
    } = settings.baseUrl ? this.catalog.getSnapshot(settings.baseUrl) : { source: 'default', models: [] };

    return {
      baseUrl,
      ...(settings.baseUrlError ? { baseUrlError: settings.baseUrlError } : {}),
      hasApiKey,
      catalog: {
        source: snapshot.source,
        ...(snapshot.fetchedAt !== undefined ? { fetchedAt: snapshot.fetchedAt } : {}),
        models: snapshot.models,
      },
    };
  }

  private async handleMessage(message: unknown): Promise<void> {
    if (!isRecord(message) || typeof message.type !== 'string') {
      return;
    }

    try {
      switch (message.type) {
        case 'ready':
          await this.refresh();
          break;
        case 'save':
          await this.handleFormAction('save', message.form);
          break;
        case 'test':
          await this.handleFormAction('test', message.form);
          break;
        case 'updateModels':
          await this.handleFormAction('updateModels', message.form);
          break;
        case 'clearApiKey':
          await this.clearApiKey();
          break;
        case 'clearBaseUrl':
          await this.clearBaseUrl();
          break;
        default:
          break;
      }
    } catch (error) {
      await this.sendNotice('error', `操作失败：${messageOf(error)}`);
    }
  }

  private async handleFormAction(action: FormAction, rawForm: unknown): Promise<void> {
    const persisted = await this.persistForm(action, rawForm);
    if (!persisted.ok) {
      await this.sendNotice('error', persisted.message, action, false);
      return;
    }

    await this.refresh();

    const settings = this.config.getSettings();
    const apiKey = await this.config.getApiKey();
    const baseUrl = settings.baseUrl;

    if (!baseUrl) {
      const detail = settings.baseUrlError ? `服务地址无效：${settings.baseUrlError}` : '请填写 OCGA 服务地址。';
      await this.sendNotice(
        action === 'save' ? 'info' : 'error',
        action === 'save' ? `配置已保存，但${detail}` : detail,
        action,
        true,
      );
      return;
    }
    if (!apiKey) {
      await this.sendNotice(
        action === 'save' ? 'info' : 'error',
        action === 'save' ? '配置已保存，但请填写 API Key。' : '请填写 API Key。',
        action,
        true,
      );
      return;
    }

    if (action === 'save') {
      await this.sendNotice('success', '配置已保存。', 'save', true);
      return;
    }

    if (action === 'test') {
      try {
        const raw = await this.client.fetchModelsJson(baseUrl, apiKey);
        const models = parseModelsResponse(raw);
        const version = await this.client.fetchHealthVersion(baseUrl);
        const versionText = version ? `（OCGA ${version}）` : '';
        await this.sendNotice('success', `连接成功${versionText}：返回 ${models.length} 个模型。`, 'test', true);
      } catch (error) {
        await this.sendNotice('error', `连接失败：${messageOf(error)}`, 'test', true);
      }
      return;
    }

    try {
      const raw = await this.client.fetchModelsJson(baseUrl, apiKey);
      const models = parseModelsResponse(raw);
      await this.catalog.save(baseUrl, models);
      this.provider.notifyChanged();
      await this.refresh();
      const names = models.map((model) => model.name).join('、');
      await this.sendNotice('success', `模型列表已更新（${models.length} 个）：${names}`, 'updateModels', true);
    } catch (error) {
      await this.sendNotice('error', `更新模型列表失败：${messageOf(error)}`, 'updateModels', true);
    }
  }

  private async persistForm(
    action: FormAction,
    rawForm: unknown,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
    if (!isRecord(rawForm)) {
      return { ok: false, message: '配置表单无效。' };
    }

    const baseInput = typeof rawForm.baseUrl === 'string' ? rawForm.baseUrl.trim() : '';
    const keyInput = typeof rawForm.apiKey === 'string' ? rawForm.apiKey.trim() : '';

    let normalizedBase: string | undefined;
    if (baseInput) {
      const validation = validateAndNormalizeBaseUrl(baseInput);
      if (!validation.ok) {
        return { ok: false, message: `服务地址无效：${validation.error}` };
      }
      normalizedBase = validation.normalized;
    }

    const current = this.config.getSettings();
    let changed = false;

    if (normalizedBase) {
      if (current.rawBaseUrl !== normalizedBase) {
        await this.config.setBaseUrl(normalizedBase);
        changed = true;
      }
    } else if (action === 'save' && current.rawBaseUrl) {
      await this.config.clearBaseUrl();
      changed = true;
    }

    if (keyInput) {
      await this.config.setApiKey(keyInput);
      changed = true;
    }

    if (changed) {
      this.provider.notifyChanged();
    }
    return { ok: true };
  }

  private async clearApiKey(): Promise<void> {
    const existing = await this.config.getApiKey();
    if (!existing) {
      await this.sendNotice('info', 'API Key 当前未设置。', 'clearApiKey');
      return;
    }
    const choice = await vscode.window.showWarningMessage('确定清除已保存的 OCGA API Key 吗？', { modal: true }, '清除');
    if (choice !== '清除') {
      await this.sendNotice('info', '已取消清除。', 'clearApiKey');
      return;
    }
    await this.config.clearApiKey();
    this.provider.notifyChanged();
    await this.refresh();
    await this.sendNotice('success', 'API Key 已清除。', 'clearApiKey');
  }

  private async clearBaseUrl(): Promise<void> {
    const current = this.config.getSettings();
    if (!current.rawBaseUrl) {
      await this.sendNotice('info', '服务地址当前未设置。', 'clearBaseUrl');
      return;
    }
    const choice = await vscode.window.showWarningMessage('确定清除 OCGA 服务地址设置吗？', { modal: true }, '清除');
    if (choice !== '清除') {
      await this.sendNotice('info', '已取消清除。', 'clearBaseUrl');
      return;
    }
    await this.config.clearBaseUrl();
    this.provider.notifyChanged();
    await this.refresh();
    await this.sendNotice('success', '服务地址已清除。', 'clearBaseUrl');
  }

  private async sendNotice(
    level: NoticeLevel,
    message: string,
    action?: NoticeAction,
    persisted?: boolean,
  ): Promise<void> {
    await this.postMessage({
      type: 'notice',
      level,
      message,
      ...(action ? { action } : {}),
      ...(persisted ? { persisted: true } : {}),
    });
  }

  private async postMessage(message: unknown): Promise<void> {
    const panel = this.panel;
    if (!panel) {
      return;
    }
    try {
      await panel.webview.postMessage(message);
    } catch {
      // The panel was disposed while a message was in flight.
    }
  }
}

function renderConfigPanelHtml(webview: vscode.Webview): string {
  const nonce = randomBytes(16).toString('hex');
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource} data:`,
    `font-src ${webview.cspSource}`,
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <title>OCGA 配置</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 28px 44px;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      line-height: 1.5;
      background: transparent;
    }
    .container { max-width: 860px; margin: 0 auto; }
    .hero { display: flex; align-items: center; gap: 14px; margin-bottom: 20px; }
    .hero-icon {
      width: 46px;
      height: 46px;
      flex: 0 0 46px;
      border-radius: 12px;
      overflow: hidden;
      border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.28)));
      background: #080b10;
    }
    .hero-icon svg { display: block; width: 100%; height: 100%; }
    .hero h1 { margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -0.01em; }
    .subtitle { margin: 3px 0 0; color: var(--vscode-descriptionForeground); font-size: 12.5px; }
    .pill {
      margin-left: auto;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      border: 1px solid transparent;
    }
    .pill-idle {
      color: var(--vscode-descriptionForeground);
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .pill-ok {
      color: var(--vscode-testing-iconPassed, #73c991);
      border-color: var(--vscode-testing-iconPassed, #73c991);
      background: transparent;
    }
    .pill-warn {
      color: var(--vscode-editorWarning-foreground, #cca700);
      border-color: var(--vscode-editorWarning-foreground, #cca700);
      background: transparent;
    }
    .notice {
      margin: 0 0 16px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25)));
      border-left-width: 3px;
      background: var(--vscode-editorWidget-background, transparent);
      font-size: 13px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .notice-info { border-left-color: var(--vscode-editorInfo-foreground, #3794ff); }
    .notice-success { border-left-color: var(--vscode-testing-iconPassed, #73c991); }
    .notice-error { border-left-color: var(--vscode-errorForeground, #f48771); }
    .card {
      margin-bottom: 16px;
      padding: 18px 20px;
      border-radius: 12px;
      border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25)));
      background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.06));
    }
    .card-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
    }
    .card-head h2 { margin: 0; font-size: 15px; font-weight: 600; }
    .muted { margin: 2px 0 0; color: var(--vscode-descriptionForeground); font-size: 12px; }
    .field { margin-bottom: 15px; }
    .field:last-of-type { margin-bottom: 0; }
    label { display: block; margin-bottom: 6px; font-size: 13px; font-weight: 600; }
    input[type="text"], input[type="url"], input[type="password"] {
      width: 100%;
      padding: 8px 10px;
      border-radius: 6px;
      border: 1px solid var(--vscode-input-border, transparent);
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font: inherit;
      outline: none;
    }
    input:focus { border-color: var(--vscode-focusBorder); }
    input::placeholder { color: var(--vscode-input-placeholderForeground); }
    .hint { margin: 6px 0 0; color: var(--vscode-descriptionForeground); font-size: 12px; }
    .hint.section-note { margin: 0 0 12px; }
    .hint code, code {
      padding: 1px 4px;
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11.5px;
    }
    .field-error { margin: 6px 0 0; color: var(--vscode-errorForeground, #f48771); font-size: 12px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 18px; }
    .inline-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
    .btn {
      padding: 7px 14px;
      border-radius: 6px;
      border: 1px solid transparent;
      font: inherit;
      font-size: 13px;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn:disabled { opacity: 0.5; cursor: default; }
    .btn.primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .btn.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
    .btn.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      border-color: var(--vscode-button-border, transparent);
    }
    .btn.secondary:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
    .btn.subtle {
      background: transparent;
      color: var(--vscode-foreground);
      border-color: var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
    }
    .btn.subtle:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
    .btn.danger { color: var(--vscode-errorForeground, #f48771); }
    .models { display: flex; flex-direction: column; gap: 10px; }
    .model {
      padding: 12px 14px;
      border-radius: 8px;
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
      background: var(--vscode-editor-background, transparent);
    }
    .model-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
    .model-head strong { font-size: 13.5px; }
    .model-head code { color: var(--vscode-descriptionForeground); background: transparent; padding: 0; }
    .model-desc { margin: 6px 0 0; font-size: 13px; color: var(--vscode-foreground); opacity: 0.9; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 9px; }
    .chip {
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .chip-off {
      background: transparent;
      color: var(--vscode-descriptionForeground);
      border: 1px dashed var(--vscode-panel-border, rgba(128, 128, 128, 0.4));
    }
    .empty { margin: 0; padding: 18px 0 8px; text-align: center; color: var(--vscode-descriptionForeground); font-size: 13px; }
    @media (max-width: 560px) {
      body { padding: 18px 16px 32px; }
      .hero { align-items: flex-start; flex-wrap: wrap; }
      .pill { margin-left: 0; }
      .card-head { flex-direction: column; }
      .inline-actions { justify-content: flex-start; }
    }
  </style>
</head>
<body>
  <main class="container">
    <header class="hero">
      <div class="hero-icon" aria-hidden="true">
        <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="ocga-panel-gradient" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stop-color="#c4f36a" />
              <stop offset="1" stop-color="#5de4c7" />
            </linearGradient>
          </defs>
          <rect width="64" height="64" fill="#080b10" />
          <rect x="5" y="5" width="54" height="54" rx="12" fill="url(#ocga-panel-gradient)" />
          <text x="32" y="41" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="23" font-weight="700" letter-spacing="-1" fill="#07100b">OC</text>
        </svg>
      </div>
      <div>
        <h1>OCGA 配置</h1>
        <p class="subtitle">连接你自己的 OCGA 服务（BYOK）。API Key 仅保存到 VS Code 安全存储。</p>
      </div>
      <span id="status-pill" class="pill pill-idle">读取中…</span>
    </header>

    <div id="notice" class="notice" role="status" aria-live="polite" hidden></div>

    <section class="card">
      <div class="card-head">
        <h2>连接设置</h2>
        <span class="muted">仅用户级配置</span>
      </div>
      <form id="config-form" novalidate autocomplete="off">
        <div class="field">
          <label for="base-url">服务地址</label>
          <input id="base-url" type="url" spellcheck="false" placeholder="http://127.0.0.1:8787 或 https://ocga.example.com" />
          <p class="hint">支持直接粘贴带 <code>/v1</code> 或 <code>/v1/chat/completions</code> 的地址，保存时会自动归一化。</p>
          <p id="base-url-error" class="field-error" hidden></p>
        </div>
        <div class="field">
          <label for="api-key">API Key</label>
          <input id="api-key" type="password" spellcheck="false" autocomplete="new-password" placeholder="ocga_..." />
          <p id="api-key-hint" class="hint">尚未保存 API Key。</p>
        </div>
        <div class="actions">
          <button id="btn-save" type="submit" class="btn primary">保存配置</button>
          <button id="btn-test" type="button" class="btn secondary">测试连接</button>
          <button id="btn-update" type="button" class="btn secondary">更新模型列表</button>
        </div>
      </form>
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h2>模型列表</h2>
          <p id="catalog-meta" class="muted">读取中…</p>
        </div>
        <div class="inline-actions">
          <button id="btn-clear-key" type="button" class="btn subtle danger">清除 API Key</button>
          <button id="btn-clear-url" type="button" class="btn subtle">清除服务地址</button>
        </div>
      </div>
      <p class="hint section-note">思考强度在 Copilot 模型选择器的模型配置（Configure Model）中按模型调整；这里的模型 ID 相互独立，不作为服务等级。</p>
      <div id="models" class="models"></div>
      <p id="models-empty" class="empty" hidden>配置服务地址与 API Key 后，更新模型列表会显示可用模型。</p>
    </section>
  </main>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const baseInput = document.getElementById('base-url');
      const keyInput = document.getElementById('api-key');
      const form = document.getElementById('config-form');
      const noticeEl = document.getElementById('notice');
      const pill = document.getElementById('status-pill');
      const baseError = document.getElementById('base-url-error');
      const keyHint = document.getElementById('api-key-hint');
      const catalogMeta = document.getElementById('catalog-meta');
      const modelsEl = document.getElementById('models');
      const emptyEl = document.getElementById('models-empty');
      const saveBtn = document.getElementById('btn-save');
      const testBtn = document.getElementById('btn-test');
      const updateBtn = document.getElementById('btn-update');
      const clearKeyBtn = document.getElementById('btn-clear-key');
      const clearUrlBtn = document.getElementById('btn-clear-url');
      const actionButtons = [saveBtn, testBtn, updateBtn, clearKeyBtn, clearUrlBtn];
      let baseDirty = false;
      let actionInFlight = '';
      let lastState = null;

      baseInput.addEventListener('input', function () { baseDirty = true; });
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        submitForm('save');
      });
      testBtn.addEventListener('click', function () { submitForm('test'); });
      updateBtn.addEventListener('click', function () { submitForm('updateModels'); });
      clearKeyBtn.addEventListener('click', function () { startClear('clearApiKey'); });
      clearUrlBtn.addEventListener('click', function () { startClear('clearBaseUrl'); });

      function submitForm(action) {
        if (actionInFlight) return;
        actionInFlight = action;
        setBusy(true);
        vscode.postMessage({
          type: action,
          form: {
            baseUrl: baseInput.value,
            apiKey: keyInput.value
          }
        });
      }

      function startClear(action) {
        if (actionInFlight) return;
        actionInFlight = action;
        setBusy(true);
        vscode.postMessage({ type: action });
      }

      function setBusy(busy) {
        if (busy) {
          for (let i = 0; i < actionButtons.length; i++) {
            actionButtons[i].disabled = true;
          }
        } else {
          applyAvailability(lastState);
        }
      }

      function applyAvailability(state) {
        saveBtn.disabled = false;
        testBtn.disabled = false;
        updateBtn.disabled = false;
        clearKeyBtn.disabled = !(state && state.hasApiKey);
        clearUrlBtn.disabled = !(state && state.baseUrl);
      }

      function showNotice(level, message) {
        noticeEl.hidden = false;
        noticeEl.className = 'notice notice-' + level;
        noticeEl.textContent = message;
      }

      function addChip(parent, label, enabled) {
        const chip = document.createElement('span');
        chip.className = 'chip ' + (enabled ? 'chip-on' : 'chip-off');
        chip.textContent = enabled ? label : label + '：不支持';
        parent.appendChild(chip);
      }

      function formatNumber(value) {
        return typeof value === 'number' ? value.toLocaleString('en-US') : '—';
      }

      function renderModels(state) {
        while (modelsEl.firstChild) modelsEl.removeChild(modelsEl.firstChild);
        const models = state.catalog && Array.isArray(state.catalog.models) ? state.catalog.models : [];
        if (!models.length) {
          emptyEl.hidden = false;
          if (state.baseUrlError) emptyEl.textContent = '请先修正服务地址。';
          else if (!state.baseUrl) emptyEl.textContent = '请先配置服务地址与 API Key。';
          else emptyEl.textContent = '当前没有可显示的模型；可点击“更新模型列表”手动同步。';
          return;
        }
        emptyEl.hidden = true;
        models.forEach(function (model) {
          const row = document.createElement('article');
          row.className = 'model';
          const head = document.createElement('div');
          head.className = 'model-head';
          const name = document.createElement('strong');
          name.textContent = model.name || model.id;
          const id = document.createElement('code');
          id.textContent = model.id;
          head.appendChild(name);
          head.appendChild(id);
          row.appendChild(head);
          if (model.description) {
            const desc = document.createElement('p');
            desc.className = 'model-desc';
            desc.textContent = model.description;
            row.appendChild(desc);
          }
          const meta = document.createElement('div');
          meta.className = 'chips';
          const caps = model.capabilities || {};
          addChip(meta, '工具调用', Boolean(caps.toolCalling));
          addChip(meta, '图片输入', Boolean(caps.imageInput));
          addChip(meta, '思考', Boolean(caps.thinking));
          const limits = document.createElement('span');
          limits.className = 'chip';
          limits.textContent = '输入 ' + formatNumber(model.maxInputTokens) + ' / 输出 ' + formatNumber(model.maxOutputTokens);
          meta.appendChild(limits);
          if (caps.thinking && model.effort) {
            let levels = Array.isArray(model.effort.chatSupportedLevels) ? model.effort.chatSupportedLevels.slice() : [];
            if (!levels.length && Array.isArray(model.effort.supportedLevels)) {
              levels = model.effort.supportedLevels.slice();
              if (levels.length > 0 && levels.indexOf('none') === -1) {
                levels.unshift('none');
              }
            }
            if (levels.length > 0) {
              const effort = document.createElement('span');
              effort.className = 'chip';
              effort.textContent = 'Copilot 可调思考强度 ' + levels.join(' / ') + (model.effort.defaultLevel ? '（默认 ' + model.effort.defaultLevel + '）' : '');
              meta.appendChild(effort);
            }
          }
          row.appendChild(meta);
          modelsEl.appendChild(row);
        });
      }

      function renderState(state) {
        lastState = state;
        if (!baseDirty || actionInFlight) {
          baseInput.value = state.baseUrl || '';
        }
        if (state.baseUrlError) {
          baseError.hidden = false;
          baseError.textContent = state.baseUrlError;
        } else {
          baseError.hidden = true;
          baseError.textContent = '';
        }
        if (state.hasApiKey) {
          keyInput.placeholder = '已保存；输入新值可替换，留空保持不变';
          keyHint.textContent = 'API Key 已保存到 VS Code 安全存储。';
        } else {
          keyInput.placeholder = 'ocga_...';
          keyHint.textContent = '尚未保存 API Key。';
        }
        const configured = Boolean(state.baseUrl) && !state.baseUrlError && state.hasApiKey;
        if (state.baseUrlError) {
          pill.textContent = '配置有误';
          pill.className = 'pill pill-warn';
        } else if (configured) {
          pill.textContent = '已配置';
          pill.className = 'pill pill-ok';
        } else if (state.baseUrl || state.hasApiKey) {
          pill.textContent = '待完成配置';
          pill.className = 'pill pill-warn';
        } else {
          pill.textContent = '未配置';
          pill.className = 'pill pill-idle';
        }
        const catalog = state.catalog || { source: 'default', models: [] };
        if (!state.baseUrl) {
          catalogMeta.textContent = '尚未配置服务地址';
        } else if (catalog.source === 'cache' && catalog.fetchedAt) {
          catalogMeta.textContent = '来源：已手动更新（' + new Date(catalog.fetchedAt).toLocaleString() + '），共 ' + (catalog.models ? catalog.models.length : 0) + ' 个模型';
        } else if (catalog.source === 'cache') {
          catalogMeta.textContent = '来源：已手动更新，共 ' + (catalog.models ? catalog.models.length : 0) + ' 个模型';
        } else {
          catalogMeta.textContent = '来源：内置默认列表（尚未手动更新）';
        }
        renderModels(state);
        if (!actionInFlight) {
          applyAvailability(state);
        }
      }

      function handleNotice(message) {
        const level = message.level === 'success' || message.level === 'error' ? message.level : 'info';
        showNotice(level, String(message.message || ''));
        if (message.persisted) {
          keyInput.value = '';
          baseDirty = false;
        }
        if (actionInFlight === 'clearApiKey' && message.level === 'success') {
          keyInput.value = '';
        }
        actionInFlight = '';
        setBusy(false);
      }

      window.addEventListener('message', function (event) {
        const message = event.data || {};
        if (message.type === 'state') {
          renderState(message.state || {});
        } else if (message.type === 'notice') {
          handleNotice(message);
        }
      });

      vscode.postMessage({ type: 'ready' });
    })();
  </script>
</body>
</html>`;
}
