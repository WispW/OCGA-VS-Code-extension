import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { validateAndNormalizeBaseUrl } from './base-url';
import { requiresCopilotHarnessConfig, type ConfigManager } from './config';
import { parseModelsResponse, type ModelCatalog, type StoredModelInfo } from './models';
import type { OcgaClient } from './ocga/client';
import type { OcgaChatModelProvider } from './provider';
import type { QuotaState, UsageService } from './usage-service';
import { cloneTodayUsage, type TodayUsage, type UsageRequestRecord } from './usages';

const VIEW_TYPE = 'ocga.panel';

export type PanelView = 'stats' | 'settings';

type FormAction = 'save' | 'test' | 'updateModels';
type NoticeAction = FormAction | 'clearApiKey' | 'clearBaseUrl' | 'refreshQuota';
type NoticeLevel = 'info' | 'success' | 'error';

export interface UsageDaySummary {
  readonly date: string;
  readonly requests: number;
  readonly totalTokens: number;
}

export interface ConfigPanelState {
  readonly view: PanelView;
  readonly baseUrl: string;
  readonly baseUrlError?: string;
  readonly hasApiKey: boolean;
  /** Whether the window needs the Copilot Harness configuration (Remote-SSH / WSL / Dev Containers or the Agents window). */
  readonly isRemote: boolean;
  readonly catalog: {
    readonly source: 'cache' | 'default';
    readonly fetchedAt?: number;
    readonly models: readonly StoredModelInfo[];
  };
  readonly usage: {
    readonly today: TodayUsage;
    readonly quota: QuotaState;
    readonly selectedDate: string;
    readonly day: TodayUsage;
    readonly days: readonly UsageDaySummary[];
    readonly records: readonly UsageRequestRecord[];
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Combined statistics & BYOK configuration panel. The stats view is the
 * default; its top-right action switches to the settings view in the same
 * Webview, and settings can navigate back to stats.
 */
export class ConfigPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private view: PanelView = 'stats';
  private selectedDate?: string;
  private refreshPromise?: Promise<void>;
  private refreshQueued = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly config: ConfigManager,
    private readonly catalog: ModelCatalog,
    private readonly client: OcgaClient,
    private readonly provider: OcgaChatModelProvider,
    private readonly usage: UsageService,
  ) {}

  dispose(): void {
    this.panel?.dispose();
  }

  show(view: PanelView = 'stats'): void {
    this.view = view;
    if (this.panel) {
      this.panel.reveal();
      void this.refresh();
      void this.usage.refreshQuota();
      return;
    }

    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'OCGA', vscode.ViewColumn.Active, {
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
    void this.usage.refreshQuota();
  }

  refresh(): Promise<void> {
    if (!this.panel) {
      return Promise.resolve();
    }
    if (this.refreshPromise) {
      // Coalesce high-frequency live updates into a single trailing refresh so
      // panel state stays fresh without piling up overlapping builds.
      this.refreshQueued = true;
      return this.refreshPromise;
    }
    const run = (async () => {
      try {
        do {
          this.refreshQueued = false;
          const panel = this.panel;
          if (!panel) {
            return;
          }
          const state = await this.buildState();
          if (this.panel !== panel) {
            return;
          }
          await this.postMessage({ type: 'state', state });
        } while (this.refreshQueued && this.panel);
      } finally {
        this.refreshPromise = undefined;
      }
    })();
    this.refreshPromise = run;
    return run;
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

    const overview = this.usage.getOverview(this.selectedDate);
    const today = overview.today;
    const selectedDate = overview.selectedDate;
    this.selectedDate = selectedDate;
    const day = overview.day;
    const records = overview.records;
    const days: UsageDaySummary[] = overview.days.map((entry) => ({
      date: entry.date,
      requests: entry.requests,
      totalTokens: entry.totalTokens,
    }));

    return {
      view: this.view,
      baseUrl,
      ...(settings.baseUrlError ? { baseUrlError: settings.baseUrlError } : {}),
      hasApiKey,
      isRemote: requiresCopilotHarnessConfig(),
      catalog: {
        source: snapshot.source,
        ...(snapshot.fetchedAt !== undefined ? { fetchedAt: snapshot.fetchedAt } : {}),
        models: snapshot.models,
      },
      usage: {
        today: cloneTodayUsage(today),
        quota: this.usage.getQuotaState(),
        selectedDate,
        day: cloneTodayUsage(day),
        days,
        records,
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
        case 'refresh':
          await this.refresh();
          break;
        case 'setView':
          if (message.view === 'settings' || message.view === 'stats') {
            this.view = message.view;
            await this.refresh();
          }
          break;
        case 'setDate':
          if (typeof message.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(message.date)) {
            this.selectedDate = message.date;
            await this.refresh();
          }
          break;
        case 'refreshQuota':
          await this.handleRefreshQuota();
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
        case 'configureCopilotHarness':
          await vscode.commands.executeCommand('ocga.configureCopilotHarness');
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

  private async handleRefreshQuota(): Promise<void> {
    await this.usage.refreshQuota({ force: true });
    await this.refresh();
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
  <title>OCGA</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 28px;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      line-height: 1.5;
      background: transparent;
    }
    .container { width: 100%; max-width: 1200px; margin: auto; }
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
    [hidden] { display: none !important; }
    .hero-main { min-width: 0; }
    .hero-actions {
      margin-left: auto;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      flex-wrap: wrap;
      gap: 8px;
    }
    .hero-actions .pill { margin-left: 0; }
    .icon-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 11px;
      border-radius: 8px;
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
      background: transparent;
      color: var(--vscode-foreground);
      font: inherit;
      font-size: 12.5px;
      line-height: 1.2;
      cursor: pointer;
      white-space: nowrap;
    }
    .icon-btn:hover { background: var(--vscode-toolbar-hoverBackground); }
    .icon-btn:focus-visible, .btn:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 2px;
    }
    .icon-btn svg { width: 14px; height: 14px; display: block; flex: 0 0 14px; }
    .view { animation: view-in 0.18s ease-out; }
    @keyframes view-in {
      from { opacity: 0; transform: translateY(3px); }
      to { opacity: 1; transform: none; }
    }
    @media (prefers-reduced-motion: reduce) {
      .view { animation: none; }
      .quota-progress-fill { transition: none; }
    }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .stat-card {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
      padding: 15px 16px;
      border-radius: 12px;
      border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25)));
      background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.06));
    }
    .stat-card.accent {
      border-color: rgba(93, 228, 199, 0.45);
      background: linear-gradient(135deg, rgba(196, 243, 106, 0.08), rgba(93, 228, 199, 0.06));
    }
    .stat-label { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .stat-value {
      font-size: 23px;
      line-height: 1.15;
      font-weight: 650;
      letter-spacing: -0.02em;
      font-variant-numeric: tabular-nums;
      overflow-wrap: anywhere;
    }
    .stat-hint { color: var(--vscode-descriptionForeground); font-size: 11.5px; min-height: 17px; }
    .quota-card .quota-main { display: flex; align-items: center; gap: 22px; }
    .quota-figure { min-width: 158px; display: flex; flex-direction: column; gap: 2px; }
    .quota-figure strong {
      font-size: 32px;
      line-height: 1.05;
      font-weight: 700;
      letter-spacing: -0.03em;
      font-variant-numeric: tabular-nums;
    }
    .quota-track-wrap { flex: 1; min-width: 0; }
    .quota-track {
      height: 10px;
      border-radius: 999px;
      background: var(--vscode-input-background, rgba(128, 128, 128, 0.2));
      overflow: hidden;
    }
    .quota-progress-fill {
      height: 100%;
      width: 0%;
      border-radius: inherit;
      background: linear-gradient(90deg, #c4f36a, #5de4c7);
      transition: width 0.35s ease;
    }
    .quota-progress-fill.low { background: linear-gradient(90deg, #f0a65a, #f48771); }
    .quota-progress-fill.unlimited {
      background: repeating-linear-gradient(
        135deg,
        rgba(93, 228, 199, 0.78) 0 8px,
        rgba(93, 228, 199, 0.3) 8px 16px
      );
    }
    .quota-details { margin: 10px 0 0; font-size: 12.5px; }
    .btn.small { padding: 4px 10px; font-size: 12px; }
    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
      border-radius: 10px;
    }
    .stats-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    .stats-table th, .stats-table td {
      padding: 4px 12px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.18));
      text-align: center;
      vertical-align: middle;
      white-space: nowrap;
    }
    .stats-table th {
      padding: 7px 12px;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.03em;
      background: rgba(128, 128, 128, 0.05);
      text-align: center;
      vertical-align: middle;
    }
    .stats-table tbody tr:last-child td { border-bottom: none; }
    .stats-table .num { text-align: center; font-variant-numeric: tabular-nums; }
    .stats-table td.mono {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
    }
    .records-table { min-width: 960px; table-layout: fixed; }
    .records-table th, .records-table td {
      text-align: center;
      vertical-align: middle;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .record-time {
      color: var(--vscode-descriptionForeground);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .day-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 14px;
      align-items: center;
    }
    .day-btn {
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
      background: transparent;
      color: var(--vscode-foreground);
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    .day-btn:hover { background: var(--vscode-toolbar-hoverBackground); }
    .day-btn.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: transparent;
    }
    .day-label {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      margin-right: 4px;
    }
    .record-main { font-variant-numeric: tabular-nums; white-space: nowrap; line-height: 1.3; }
    .record-detail {
      margin-top: 1px;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      line-height: 1.2;
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .record-status {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 0 7px;
      border-radius: 999px;
      border: 1px solid transparent;
      font-size: 10.5px;
      font-weight: 600;
      line-height: 1.4;
      white-space: nowrap;
    }
    .record-status.status-waiting { color: var(--vscode-editorWarning-foreground, #cca700); border-color: currentColor; }
    .record-status.status-streaming { color: var(--vscode-charts-blue, #3794ff); border-color: currentColor; }
    .record-status.status-waiting::before,
    .record-status.status-streaming::before {
      content: '';
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: currentColor;
      animation: record-pulse 1s ease-in-out infinite;
    }
    .record-status.status-completed { color: var(--vscode-testing-iconPassed, #73c991); border-color: currentColor; }
    .record-status.status-estimated { color: var(--vscode-editorWarning-foreground, #cca700); border-color: currentColor; }
    .record-status.status-failed { color: var(--vscode-errorForeground, #f48771); border-color: currentColor; }
    .record-status.status-cancelled {
      color: var(--vscode-descriptionForeground);
      border-color: var(--vscode-panel-border, rgba(128, 128, 128, 0.4));
    }
    .record-row-streaming { background: rgba(55, 148, 255, 0.06); }
    .records-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-top: 10px;
      flex-wrap: wrap;
    }
    .records-pager {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .records-page-info {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    @keyframes record-pulse {
      0%, 100% { opacity: 0.35; transform: scale(0.8); }
      50% { opacity: 1; transform: scale(1); }
    }
    @media (prefers-reduced-motion: reduce) {
      .record-status.status-waiting::before,
      .record-status.status-streaming::before { animation: none; }
    }
    .empty-card {
      max-width: 520px;
      margin: 56px auto;
      padding: 30px 28px;
      text-align: center;
      border-radius: 14px;
      border: 1px dashed var(--vscode-panel-border, rgba(128, 128, 128, 0.4));
      background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.05));
    }
    .empty-card h2 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
    .empty-card p { margin: 0 0 18px; color: var(--vscode-descriptionForeground); font-size: 13px; }
    .settings-title { margin: 0 0 16px; font-size: 16px; font-weight: 600; }
    @media (max-width: 720px) {
      .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 560px) {
      body { padding: 18px 16px 32px; }
      .hero { align-items: flex-start; flex-wrap: wrap; }
      .hero-actions { margin-left: 0; width: 100%; justify-content: flex-start; }
      .pill { margin-left: 0; }
      .card-head { flex-direction: column; }
      .inline-actions { justify-content: flex-start; }
      .stats-grid { grid-template-columns: 1fr; }
      .quota-card .quota-main { flex-direction: column; align-items: stretch; gap: 14px; }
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
      <div class="hero-main">
        <h1>OCGA</h1>
        <p id="panel-subtitle" class="subtitle">查看今日用量与账户额度</p>
      </div>
      <div class="hero-actions">
        <span id="status-pill" class="pill pill-idle">读取中…</span>
        <button id="btn-open-settings" type="button" class="icon-btn" title="进入配置">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82A1.65 1.65 0 0 0 3.17 14H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6h.09A1.65 1.65 0 0 0 10 3.09V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.14.38.44.7.82.9.23.12.49.18.75.18H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"></path>
          </svg>
          <span>配置</span>
        </button>
        <button id="btn-back-stats" type="button" class="icon-btn" title="返回统计" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M19 12H5"></path>
            <path d="M12 19l-7-7 7-7"></path>
          </svg>
          <span>返回统计</span>
        </button>
      </div>
    </header>

    <div id="notice" class="notice" role="status" aria-live="polite" hidden></div>

    <section id="view-stats" class="view">
      <div id="stats-unconfigured" class="empty-card" hidden>
        <h2>尚未配置 OCGA 服务</h2>
        <p>填写服务地址与 API Key 后，即可查看今日 token 统计与 Key 剩余额度。</p>
        <button id="btn-go-config" type="button" class="btn primary">前往配置</button>
      </div>

      <div id="stats-content">
        <section class="stats-grid">
          <article class="stat-card accent">
            <span id="today-total-label" class="stat-label">今日已用 Token</span>
            <strong id="today-total" class="stat-value">0</strong>
            <span id="today-total-hint" class="stat-hint">本机成功响应</span>
          </article>
          <article class="stat-card">
            <span id="today-requests-label" class="stat-label">成功请求</span>
            <strong id="today-requests" class="stat-value">0</strong>
            <span id="today-requests-hint" class="stat-hint">今日累计</span>
          </article>
          <article class="stat-card">
            <span id="today-input-label" class="stat-label">输入 Token</span>
            <strong id="today-input" class="stat-value">0</strong>
            <span id="today-input-hint" class="stat-hint">缓存命中 0</span>
          </article>
          <article class="stat-card">
            <span id="today-output-label" class="stat-label">输出 Token</span>
            <strong id="today-output" class="stat-value">0</strong>
            <span id="today-output-hint" class="stat-hint">含思考 0</span>
          </article>
        </section>

        <section class="card quota-card">
          <div class="card-head">
            <div>
              <h2>Key 今日余量</h2>
              <p id="quota-key" class="muted">当前 API Key</p>
            </div>
            <button id="btn-refresh-quota" type="button" class="btn subtle small">刷新余量</button>
          </div>
          <div class="quota-main">
            <div class="quota-figure">
              <strong id="quota-percent">—</strong>
              <span id="quota-label" class="muted">今日额度</span>
            </div>
            <div class="quota-track-wrap">
              <div class="quota-track">
                <div id="quota-progress-fill" class="quota-progress-fill"></div>
              </div>
              <p id="quota-details" class="quota-details">等待余量数据…</p>
              <p id="quota-reset" class="hint"></p>
            </div>
          </div>
          <p id="quota-error" class="field-error" hidden></p>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>请求记录</h2>
              <p class="muted">逐条记录本机请求（流式进行中实时更新）；今日汇总仅计入成功响应，~ 表示本地估算。远端 Copilot Harness（Custom Endpoint）的调用由 VS Code 直连 OCGA，不计入本机记录；其用量可在“刷新余量”后反映在 Key 已用 Token 中。</p>
            </div>
          </div>
          <div id="day-bar" class="day-bar"></div>
          <div class="table-wrap">
            <table class="stats-table records-table">
              <colgroup>
                <col style="width: 15%" />
                <col style="width: 12%" />
                <col style="width: 10%" />
                <col style="width: 11%" />
                <col style="width: 10%" />
                <col style="width: 10%" />
                <col style="width: 11%" />
                <col style="width: 10%" />
                <col style="width: 11%" />
              </colgroup>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>状态</th>
                  <th>思考等级</th>
                  <th class="num">输入</th>
                  <th class="num">输出</th>
                  <th class="num">缓存率</th>
                  <th class="num">耗时</th>
                  <th class="num">首字</th>
                  <th class="num">速度</th>
                </tr>
              </thead>
              <tbody id="records-body"></tbody>
            </table>
          </div>
          <p id="records-empty" class="empty" hidden>暂无请求记录。</p>
          <div class="records-footer">
            <span id="records-summary" class="muted"></span>
            <div id="records-pager" class="records-pager" hidden>
              <button id="btn-records-prev" type="button" class="btn subtle small">上一页</button>
              <span id="records-page-info" class="records-page-info"></span>
              <button id="btn-records-next" type="button" class="btn subtle small">下一页</button>
            </div>
          </div>
        </section>
      </div>
    </section>

    <section id="view-settings" class="view" hidden>
    <h2 class="settings-title">OCGA 配置</h2>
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

    <section class="card">
      <div class="card-head">
        <div>
          <h2>远端 Copilot Harness</h2>
          <p class="muted">在 Remote-SSH / WSL / Dev Containers 或 Agents 窗口的 Copilot Harness 中使用 OCGA 模型（Custom Endpoint）。</p>
        </div>
      </div>
      <div id="harness-remote" hidden>
        <p class="hint section-note">将当前模型写入 VS Code 的 Custom Endpoint 配置，并启用 <code>chat.agentHost.byokModels.directEndpoints.enabled</code>。API Key 由 VS Code 安全存储；完成后需重新加载窗口。</p>
        <div class="actions">
          <button id="btn-configure-harness" type="button" class="btn secondary">配置远端 Copilot Harness</button>
        </div>
      </div>
      <p id="harness-local" class="hint section-note">当前为本地环境：OCGA 扩展已直接提供模型，无需配置 Custom Endpoint。</p>
    </section>
    </section>
  </main>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const viewStats = document.getElementById('view-stats');
      const viewSettings = document.getElementById('view-settings');
      const panelSubtitle = document.getElementById('panel-subtitle');
      const openSettingsBtn = document.getElementById('btn-open-settings');
      const backStatsBtn = document.getElementById('btn-back-stats');
      const statusPill = document.getElementById('status-pill');
      const noticeEl = document.getElementById('notice');

      const statsUnconfigured = document.getElementById('stats-unconfigured');
      const statsContent = document.getElementById('stats-content');
      const goConfigBtn = document.getElementById('btn-go-config');
      const todayTotalLabel = document.getElementById('today-total-label');
      const todayTotal = document.getElementById('today-total');
      const todayTotalHint = document.getElementById('today-total-hint');
      const todayRequestsLabel = document.getElementById('today-requests-label');
      const todayRequests = document.getElementById('today-requests');
      const todayRequestsHint = document.getElementById('today-requests-hint');
      const todayInputLabel = document.getElementById('today-input-label');
      const todayInput = document.getElementById('today-input');
      const todayInputHint = document.getElementById('today-input-hint');
      const todayOutputLabel = document.getElementById('today-output-label');
      const todayOutput = document.getElementById('today-output');
      const todayOutputHint = document.getElementById('today-output-hint');
      const recordsBody = document.getElementById('records-body');
      const recordsEmpty = document.getElementById('records-empty');
      const recordsSummary = document.getElementById('records-summary');
      const recordsPager = document.getElementById('records-pager');
      const recordsPageInfo = document.getElementById('records-page-info');
      const recordsPrevBtn = document.getElementById('btn-records-prev');
      const recordsNextBtn = document.getElementById('btn-records-next');
      const dayBar = document.getElementById('day-bar');
      const quotaKey = document.getElementById('quota-key');
      const quotaPercent = document.getElementById('quota-percent');
      const quotaLabel = document.getElementById('quota-label');
      const quotaProgressFill = document.getElementById('quota-progress-fill');
      const quotaDetails = document.getElementById('quota-details');
      const quotaReset = document.getElementById('quota-reset');
      const quotaError = document.getElementById('quota-error');
      const refreshQuotaBtn = document.getElementById('btn-refresh-quota');

      const baseInput = document.getElementById('base-url');
      const keyInput = document.getElementById('api-key');
      const form = document.getElementById('config-form');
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
      const configureHarnessBtn = document.getElementById('btn-configure-harness');
      const harnessRemote = document.getElementById('harness-remote');
      const harnessLocal = document.getElementById('harness-local');
      const actionButtons = [saveBtn, testBtn, updateBtn, clearKeyBtn, clearUrlBtn];

      let baseDirty = false;
      let actionInFlight = '';
      let lastState = null;
      let recordsPage = 1;
      let recordsTotalPages = 1;
      const RECORDS_PAGE_SIZE = 10;
      const recordViews = new Map();
      let liveViews = [];
      let liveClockHandle = 0;
      let liveClockIsRaf = false;
      let lastLiveFrameAt = 0;
      let dayBarSignature = '';
      let quotaSignature = '';
      let modelsSignature = '';

      baseInput.addEventListener('input', function () { baseDirty = true; });
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        submitForm('save');
      });
      testBtn.addEventListener('click', function () { submitForm('test'); });
      updateBtn.addEventListener('click', function () { submitForm('updateModels'); });
      clearKeyBtn.addEventListener('click', function () { startClear('clearApiKey'); });
      clearUrlBtn.addEventListener('click', function () { startClear('clearBaseUrl'); });
      configureHarnessBtn.addEventListener('click', function () {
        vscode.postMessage({ type: 'configureCopilotHarness' });
      });
      openSettingsBtn.addEventListener('click', function () {
        vscode.postMessage({ type: 'setView', view: 'settings' });
      });
      backStatsBtn.addEventListener('click', function () {
        vscode.postMessage({ type: 'setView', view: 'stats' });
      });
      goConfigBtn.addEventListener('click', function () {
        vscode.postMessage({ type: 'setView', view: 'settings' });
      });
      refreshQuotaBtn.addEventListener('click', function () {
        if (refreshQuotaBtn.disabled) return;
        refreshQuotaBtn.disabled = true;
        refreshQuotaBtn.textContent = '查询中…';
        vscode.postMessage({ type: 'refreshQuota' });
      });
      recordsPrevBtn.addEventListener('click', function () {
        if (recordsPage <= 1) return;
        recordsPage -= 1;
        renderRecords(lastState);
      });
      recordsNextBtn.addEventListener('click', function () {
        if (recordsPage >= recordsTotalPages) return;
        recordsPage += 1;
        renderRecords(lastState);
      });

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
        return typeof value === 'number' && Number.isFinite(value)
          ? Math.round(value).toLocaleString('en-US')
          : '—';
      }

      function formatCompact(value) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return '0';
        const absolute = Math.abs(value);
        const format = function (scaled) {
          const fixed = scaled.toFixed(1);
          return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed;
        };
        if (absolute >= 1000000000) return format(value / 1000000000) + 'B';
        if (absolute >= 1000000) return format(value / 1000000) + 'M';
        if (absolute >= 1000) return format(value / 1000) + 'K';
        return String(Math.round(value));
      }

      function formatPercent(value) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
        const clamped = Math.min(100, Math.max(0, value));
        if (clamped >= 100) return '100%';
        if (clamped <= 0) return '0%';
        if (clamped < 0.01) return '<0.01%';
        return (Math.round(clamped * 100) / 100) + '%';
      }

      function formatResetTime(quota) {
        if (!quota) return '';
        if (typeof quota.resetsAt === 'number' && Number.isFinite(quota.resetsAt)) {
          try {
            return '重置时间：' + new Date(quota.resetsAt).toLocaleString('zh-CN', { hour12: false });
          } catch (error) {
            // Fall through to the countdown.
          }
        }
        if (
          typeof quota.secondsUntilReset === 'number' &&
          Number.isFinite(quota.secondsUntilReset) &&
          quota.secondsUntilReset >= 0
        ) {
          const minutes = Math.ceil(quota.secondsUntilReset / 60);
          if (minutes >= 60) {
            return '重置倒计时：约 ' + Math.floor(minutes / 60) + ' 小时 ' + (minutes % 60) + ' 分钟';
          }
          return '重置倒计时：约 ' + minutes + ' 分钟';
        }
        return '';
      }

      function switchView(view) {
        const isSettings = view === 'settings';
        viewStats.hidden = isSettings;
        viewSettings.hidden = !isSettings;
        openSettingsBtn.hidden = isSettings;
        backStatsBtn.hidden = !isSettings;
        panelSubtitle.textContent = isSettings
          ? '连接自己的 OCGA 服务（BYOK），API Key 仅保存到安全存储'
          : '查看今日用量与账户额度';
        if (isSettings) {
          liveViews = [];
          stopLiveClock();
        } else if (liveViews.length > 0) {
          ensureLiveClock();
        }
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

      function formatTime(timestamp) {
        if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return '—';
        try {
          return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false });
        } catch (error) {
          return '—';
        }
      }

      function formatDuration(ms) {
        if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
        if (ms < 1000) return Math.round(ms) + 'ms';
        const seconds = ms / 1000;
        if (seconds < 60) return seconds.toFixed(seconds < 10 ? 2 : 1) + 's';
        const minutes = Math.floor(seconds / 60);
        return minutes + 'm' + Math.round(seconds % 60) + 's';
      }

      function setElementText(element, text) {
        if (!element) return;
        if (element.textContent !== text) element.textContent = text;
      }

      function setElementTitle(element, title) {
        if (!element) return;
        if (element.title !== title) element.title = title;
      }

      function createMetricCell(className, mainText, detailText, mainTitle) {
        const td = document.createElement('td');
        td.className = className;
        const main = document.createElement('div');
        main.className = 'record-main';
        main.textContent = mainText;
        if (mainTitle) main.title = mainTitle;
        td.appendChild(main);
        const detail = document.createElement('div');
        detail.className = 'record-detail';
        detail.textContent = detailText || '';
        detail.hidden = !detailText;
        td.appendChild(detail);
        return { td: td, main: main, detail: detail };
      }

      function createRecordRow() {
        const row = document.createElement('tr');
        row.className = 'record-row';
        const time = createMetricCell('record-time', '', '', '');
        row.appendChild(time.td);
        const statusCell = document.createElement('td');
        const badge = document.createElement('span');
        badge.className = 'record-status status-completed';
        badge.textContent = '完成';
        statusCell.appendChild(badge);
        row.appendChild(statusCell);
        const effort = createMetricCell('num', '—', '', '');
        const input = createMetricCell('num', '—', '', '');
        const output = createMetricCell('num', '—', '', '');
        const cacheRate = createMetricCell('num', '—', '', '');
        const duration = createMetricCell('num', '—', '', '');
        const firstChunk = createMetricCell('num', '—', '', '');
        const speed = createMetricCell('num', '—', '', '');
        row.appendChild(effort.td);
        row.appendChild(input.td);
        row.appendChild(output.td);
        row.appendChild(cacheRate.td);
        row.appendChild(duration.td);
        row.appendChild(firstChunk.td);
        row.appendChild(speed.td);
        return {
          row: row,
          badge: badge,
          timeMain: time.main,
          timeDetail: time.detail,
          effortMain: effort.main,
          inputMain: input.main,
          outputMain: output.main,
          cacheMain: cacheRate.main,
          durationMain: duration.main,
          firstChunkMain: firstChunk.main,
          speedMain: speed.main,
          record: null,
        };
      }

      function effortLabel(level) {
        if (!level) return '';
        const labels = {
          none: '关闭思考',
          minimal: '最小',
          low: '低',
          medium: '中',
          high: '高',
          xhigh: '超高',
          max: '最高',
        };
        return Object.prototype.hasOwnProperty.call(labels, level) ? labels[level] : level;
      }

      function resolveLiveTiming(record, nowMs) {
        const streaming = record.status === 'streaming';
        const startedAt = Number(record.startedAt);
        let ttftMs =
          typeof record.ttftMs === 'number' && Number.isFinite(record.ttftMs)
            ? record.ttftMs
            : undefined;
        let durationMs =
          typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)
            ? record.durationMs
            : undefined;
        let outputSpeed =
          typeof record.outputSpeed === 'number' && Number.isFinite(record.outputSpeed)
            ? record.outputSpeed
            : undefined;
        if (streaming) {
          const firstChunkAt =
            typeof record.firstChunkAt === 'number' && Number.isFinite(record.firstChunkAt)
              ? record.firstChunkAt
              : undefined;
          const completion = Math.max(0, Number(record.completionTokens) || 0);
          if (firstChunkAt !== undefined) {
            ttftMs = Math.max(0, firstChunkAt - startedAt);
            durationMs = Math.max(0, nowMs - firstChunkAt);
            outputSpeed =
              durationMs > 0 && completion > 0 ? completion / (durationMs / 1000) : undefined;
          } else {
            durationMs = Math.max(0, nowMs - startedAt);
            ttftMs = undefined;
            outputSpeed = undefined;
          }
        }
        return { ttftMs: ttftMs, durationMs: durationMs, outputSpeed: outputSpeed };
      }

      function applyRecordToRow(view, record, nowMs) {
        view.record = record;
        const status = record.status || 'completed';
        const estimated = Boolean(record.estimated);
        const estimatedPrefix = estimated ? '~' : '';
        const streaming = status === 'streaming';
        const waiting = streaming && typeof record.firstChunkAt !== 'number';
        const rowClass = 'record-row' + (streaming ? ' record-row-streaming' : '');
        if (view.row.className !== rowClass) view.row.className = rowClass;

        setElementText(view.timeMain, formatTime(record.startedAt));
        setElementTitle(
          view.timeMain,
          typeof record.startedAt === 'number' && Number.isFinite(record.startedAt)
            ? new Date(record.startedAt).toLocaleString('zh-CN', { hour12: false })
            : '',
        );
        const modelText = record.model || '';
        if (view.timeDetail.textContent !== modelText) view.timeDetail.textContent = modelText;
        view.timeDetail.hidden = !modelText;

        let statusLabel = '完成';
        let statusClass = 'status-completed';
        if (waiting) {
          statusLabel = '等待响应';
          statusClass = 'status-waiting';
        } else if (streaming) {
          statusLabel = '输出中';
          statusClass = 'status-streaming';
        } else if (status === 'failed') {
          statusLabel = '失败';
          statusClass = 'status-failed';
        } else if (status === 'cancelled') {
          statusLabel = '已取消';
          statusClass = 'status-cancelled';
        }
        const badgeClass = 'record-status ' + statusClass;
        if (view.badge.className !== badgeClass) view.badge.className = badgeClass;
        setElementText(view.badge, statusLabel);
        setElementTitle(view.badge, status === 'failed' && record.error ? String(record.error) : '');

        const prompt = Number(record.promptTokens) || 0;
        const cache = Number(record.cacheHitTokens) || 0;
        const completion = Number(record.completionTokens) || 0;
        const reasoning = Number(record.reasoningTokens) || 0;
        const effort = typeof record.effort === 'string' ? record.effort.trim() : '';

        const effortMain = effort ? effortLabel(effort) : '—';
        setElementText(view.effortMain, effortMain);
        const effortTitleParts = [];
        if (effort) {
          const label = effortLabel(effort);
          effortTitleParts.push(
            '思考等级：' + label + (label !== effort ? '（' + effort + '）' : ''),
          );
        }
        if (reasoning > 0) {
          effortTitleParts.push(
            estimatedPrefix + reasoning.toLocaleString('en-US') + ' 思考 tokens',
          );
        }
        setElementTitle(view.effortMain, effortTitleParts.join(' · '));

        const inputMain = prompt > 0 ? estimatedPrefix + formatCompact(prompt) : streaming ? '…' : '—';
        setElementText(view.inputMain, inputMain);
        setElementTitle(
          view.inputMain,
          prompt > 0 ? estimatedPrefix + prompt.toLocaleString('en-US') + ' 输入 tokens' : '',
        );

        const outputMain =
          completion > 0 ? estimatedPrefix + formatCompact(completion) : streaming ? '…' : '—';
        setElementText(view.outputMain, outputMain);
        setElementTitle(
          view.outputMain,
          completion > 0 ? estimatedPrefix + completion.toLocaleString('en-US') + ' 输出 tokens' : '',
        );

        let cacheRateText = '—';
        const cacheRateTitle =
          prompt > 0
            ? '缓存命中 ' + cache.toLocaleString('en-US') + ' / 输入 ' + prompt.toLocaleString('en-US')
            : '';
        if (prompt > 0 && (cache > 0 || (!streaming && !estimated))) {
          const rate = Math.min(100, Math.max(0, (cache / prompt) * 100));
          cacheRateText = rate.toFixed(1) + '%';
        }
        setElementText(view.cacheMain, cacheRateText);
        setElementTitle(view.cacheMain, cacheRateTitle);

        const timing = resolveLiveTiming(record, nowMs);
        setElementText(
          view.durationMain,
          typeof timing.durationMs === 'number' && Number.isFinite(timing.durationMs)
            ? formatDuration(timing.durationMs)
            : '—',
        );

        let firstChunkText = '—';
        if (typeof timing.ttftMs === 'number' && Number.isFinite(timing.ttftMs)) {
          firstChunkText = formatDuration(timing.ttftMs);
        } else if (streaming) {
          firstChunkText = '…';
        }
        setElementText(view.firstChunkMain, firstChunkText);

        let speedText = '—';
        if (
          typeof timing.outputSpeed === 'number' &&
          Number.isFinite(timing.outputSpeed) &&
          timing.outputSpeed > 0
        ) {
          speedText = timing.outputSpeed.toFixed(1) + ' t/s';
        } else if (streaming && !waiting) {
          speedText = '…';
        }
        setElementText(view.speedMain, speedText);
      }

      function stopLiveClock() {
        if (!liveClockHandle) return;
        if (liveClockIsRaf && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(liveClockHandle);
        } else {
          clearTimeout(liveClockHandle);
        }
        liveClockHandle = 0;
        liveClockIsRaf = false;
      }

      function liveClockTick() {
        liveClockHandle = 0;
        liveClockIsRaf = false;
        if (!lastState || lastState.view === 'settings') {
          liveViews = [];
          return;
        }
        let active = false;
        const nowMs = Date.now();
        for (let i = 0; i < liveViews.length; i += 1) {
          const view = liveViews[i];
          if (view.record && view.record.status === 'streaming') {
            active = true;
            applyRecordToRow(view, view.record, nowMs);
          }
        }
        if (active) ensureLiveClock();
      }

      function ensureLiveClock() {
        if (liveClockHandle) return;
        if (typeof requestAnimationFrame === 'function') {
          liveClockIsRaf = true;
          liveClockHandle = requestAnimationFrame(liveClockTick);
        } else {
          liveClockIsRaf = false;
          liveClockHandle = setTimeout(liveClockTick, 16);
        }
      }

      function renderDayBar(state) {
        while (dayBar.firstChild) dayBar.removeChild(dayBar.firstChild);
        const usage = (state && state.usage) || {};
        const days = Array.isArray(usage.days) ? usage.days : [];
        if (!days.length) {
          dayBar.hidden = true;
          return;
        }
        dayBar.hidden = false;
        const todayDate = usage.today && usage.today.date ? usage.today.date : usage.selectedDate;
        const label = document.createElement('span');
        label.className = 'day-label';
        label.textContent = '日期';
        dayBar.appendChild(label);
        days.forEach(function (day) {
          if (!day || !day.date) return;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'day-btn' + (day.date === usage.selectedDate ? ' active' : '');
          btn.textContent = day.date === todayDate ? '今日 ' + day.date.slice(5) : day.date;
          btn.title =
            day.date +
            ' · ' +
            formatNumber(day.requests || 0) +
            ' 次成功请求 · ' +
            formatNumber(day.totalTokens || 0) +
            ' tokens';
          btn.addEventListener('click', function () {
            if (usage.selectedDate === day.date) return;
            recordsPage = 1;
            vscode.postMessage({ type: 'setDate', date: day.date });
          });
          dayBar.appendChild(btn);
        });
      }

      function renderRecords(state) {
        const usage = (state && state.usage) || {};
        const list = Array.isArray(usage.records) ? usage.records.slice() : [];
        list.sort(function (a, b) {
          return (Number(b && b.startedAt) || 0) - (Number(a && a.startedAt) || 0);
        });
        const activeCount = list.filter(function (record) {
          return record && record.status === 'streaming';
        }).length;
        const selectedDate = usage.selectedDate || '';
        const todayDate = usage.today && usage.today.date ? usage.today.date : selectedDate;

        if (!list.length) {
          while (recordsBody.firstChild) recordsBody.removeChild(recordsBody.firstChild);
          recordViews.clear();
          liveViews = [];
          stopLiveClock();
          recordsEmpty.hidden = false;
          recordsEmpty.textContent = selectedDate && selectedDate !== todayDate
            ? selectedDate + ' 暂无请求记录。'
            : '今日暂无请求记录。';
          recordsPager.hidden = true;
          recordsSummary.textContent = '';
          return;
        }
        recordsEmpty.hidden = true;
        const prefix = selectedDate && selectedDate !== todayDate ? selectedDate : '今日';
        recordsSummary.textContent =
          prefix + '共 ' + list.length + ' 条记录' + (activeCount > 0 ? ' · ' + activeCount + ' 条进行中' : '');

        recordsTotalPages = Math.max(1, Math.ceil(list.length / RECORDS_PAGE_SIZE));
        if (recordsPage > recordsTotalPages) recordsPage = recordsTotalPages;
        if (recordsPage < 1) recordsPage = 1;
        const pageStart = (recordsPage - 1) * RECORDS_PAGE_SIZE;
        const visible = list.slice(pageStart, pageStart + RECORDS_PAGE_SIZE);
        const visibleIds = new Set();
        const rowsToAppend = [];
        liveViews = [];
        const nowMs = Date.now();
        visible.forEach(function (record) {
          if (!record || !record.id) return;
          visibleIds.add(record.id);
          let view = recordViews.get(record.id);
          if (!view) {
            view = createRecordRow();
            recordViews.set(record.id, view);
          }
          applyRecordToRow(view, record, nowMs);
          if ((record.status || 'completed') === 'streaming') liveViews.push(view);
          rowsToAppend.push(view.row);
        });

        let sameOrder = recordsBody.children.length === rowsToAppend.length;
        if (sameOrder) {
          for (let i = 0; i < rowsToAppend.length; i += 1) {
            if (recordsBody.children[i] !== rowsToAppend[i]) {
              sameOrder = false;
              break;
            }
          }
        }
        if (!sameOrder) {
          const fragment = document.createDocumentFragment();
          rowsToAppend.forEach(function (row) {
            fragment.appendChild(row);
          });
          while (recordsBody.firstChild) recordsBody.removeChild(recordsBody.firstChild);
          recordsBody.appendChild(fragment);
        }
        for (const id of [...recordViews.keys()]) {
          if (!visibleIds.has(id)) recordViews.delete(id);
        }

        recordsPager.hidden = list.length <= RECORDS_PAGE_SIZE;
        recordsPageInfo.textContent = '第 ' + recordsPage + ' / ' + recordsTotalPages + ' 页';
        recordsPrevBtn.disabled = recordsPage <= 1;
        recordsNextBtn.disabled = recordsPage >= recordsTotalPages;

        if (liveViews.length > 0) ensureLiveClock();
        else stopLiveClock();
      }

      function renderQuota(state) {
        const quotaState = (state.usage && state.usage.quota) || { status: 'idle' };
        const quota = quotaState.quota;
        quotaError.hidden = true;
        quotaError.textContent = '';
        quotaProgressFill.classList.remove('low', 'unlimited');

        if (quota) {
          quotaKey.textContent = quota.keyName
            ? 'Key：' + quota.keyName
            : quota.keyId
              ? 'Key：' + quota.keyId
              : '当前 API Key';
          if (!quota.unlimited && typeof quota.remainingPercent === 'number') {
            const percent = Math.min(100, Math.max(0, quota.remainingPercent));
            quotaPercent.textContent = formatPercent(percent);
            quotaLabel.textContent = '今日额度剩余';
            quotaProgressFill.style.width = percent + '%';
            if (percent <= 10) quotaProgressFill.classList.add('low');
            const limitText = quota.limitTokens !== null && quota.limitTokens !== undefined
              ? formatNumber(quota.limitTokens)
              : '—';
            let details = '已用 ' + formatNumber(quota.usedTokens) + ' / 上限 ' + limitText + ' tokens';
            if (quota.remainingTokens !== null && quota.remainingTokens !== undefined) {
              details += ' · 剩余 ' + formatNumber(quota.remainingTokens);
            }
            quotaDetails.textContent = details;
          } else {
            quotaPercent.textContent = '无限制';
            quotaLabel.textContent = '当前 Key 无每日额度限制';
            quotaProgressFill.style.width = '100%';
            quotaProgressFill.classList.add('unlimited');
            quotaDetails.textContent = '已用 ' + formatNumber(quota.usedTokens) + ' tokens（无固定上限）';
          }
          quotaReset.textContent = formatResetTime(quota);
          if (quotaState.status === 'error' && quotaState.error) {
            quotaError.hidden = false;
            quotaError.textContent = '刷新失败（显示上次结果）：' + quotaState.error;
          }
        } else {
          quotaKey.textContent = '当前 API Key';
          quotaPercent.textContent = '—';
          quotaProgressFill.style.width = '0%';
          quotaReset.textContent = '';
          if (quotaState.status === 'loading') {
            quotaLabel.textContent = '正在查询余量…';
            quotaDetails.textContent = '正在从 OCGA 获取余量信息…';
          } else if (quotaState.status === 'error') {
            quotaLabel.textContent = '余量查询失败';
            quotaDetails.textContent = '暂时无法获取当前 Key 的余量信息。';
            quotaError.hidden = false;
            quotaError.textContent = quotaState.error || '未知错误';
          } else {
            quotaLabel.textContent = '暂无余量数据';
            quotaDetails.textContent = '等待查询余量…';
          }
        }

        const loading = quotaState.status === 'loading';
        refreshQuotaBtn.disabled = loading;
        refreshQuotaBtn.textContent = loading ? '查询中…' : '刷新余量';
      }

      function renderToday(state) {
        const usage = (state && state.usage) || {};
        const todayDate = usage.today && usage.today.date ? usage.today.date : '';
        const selectedDate = usage.selectedDate || todayDate;
        const isToday = !todayDate || selectedDate === todayDate;
        const summary = usage.day || usage.today || {};
        const total = summary.totalTokens || 0;
        const labelPrefix = isToday ? '今日' : selectedDate + ' ';
        todayTotalLabel.textContent = isToday ? '今日已用 Token' : selectedDate + ' 已用 Token';
        todayRequestsLabel.textContent = labelPrefix + '成功请求';
        todayInputLabel.textContent = labelPrefix + '输入 Token';
        todayOutputLabel.textContent = labelPrefix + '输出 Token';
        todayTotal.textContent = formatNumber(total);
        todayTotal.title = formatCompact(total) + ' tokens';
        todayTotalHint.textContent = total > 0
          ? formatCompact(total) + ' tokens'
          : isToday
            ? '本机成功响应'
            : '当日暂无成功响应';
        todayRequests.textContent = formatNumber(summary.requests || 0);
        const estimated = summary.estimatedRequests || 0;
        todayRequestsHint.textContent = estimated > 0
          ? '含 ' + estimated + ' 次估算'
          : isToday
            ? '全部为上游 usage'
            : '当日累计';
        todayInput.textContent = formatNumber(summary.promptTokens || 0);
        todayInputHint.textContent = '缓存命中 ' + formatNumber(summary.cacheHitTokens || 0);
        todayOutput.textContent = formatNumber(summary.completionTokens || 0);
        todayOutputHint.textContent = '含思考 ' + formatNumber(summary.reasoningTokens || 0);
      }

      function renderState(state) {
        const previousDate =
          lastState && lastState.usage && lastState.usage.selectedDate
            ? lastState.usage.selectedDate
            : undefined;
        const nextDate = state.usage && state.usage.selectedDate;
        if (previousDate !== nextDate) {
          recordsPage = 1;
        }
        lastState = state;
        switchView(state.view === 'settings' ? 'settings' : 'stats');
        harnessRemote.hidden = !state.isRemote;
        harnessLocal.hidden = Boolean(state.isRemote);
        const configured = Boolean(state.baseUrl) && !state.baseUrlError && state.hasApiKey;

        if (!baseDirty || actionInFlight) {
          const nextBase = state.baseUrl || '';
          if (baseInput.value !== nextBase) baseInput.value = nextBase;
        }
        if (state.baseUrlError) {
          baseError.hidden = false;
          setElementText(baseError, state.baseUrlError);
        } else {
          baseError.hidden = true;
          setElementText(baseError, '');
        }
        const keyPlaceholder = state.hasApiKey
          ? '已保存；输入新值可替换，留空保持不变'
          : 'ocga_...';
        const keyHintText = state.hasApiKey
          ? 'API Key 已保存到 VS Code 安全存储。'
          : '尚未保存 API Key。';
        if (keyInput.placeholder !== keyPlaceholder) keyInput.placeholder = keyPlaceholder;
        setElementText(keyHint, keyHintText);

        let pillText = '未配置';
        let pillClass = 'pill pill-idle';
        if (state.baseUrlError) {
          pillText = '配置有误';
          pillClass = 'pill pill-warn';
        } else if (configured) {
          pillText = '已配置';
          pillClass = 'pill pill-ok';
        } else if (state.baseUrl || state.hasApiKey) {
          pillText = '待完成配置';
          pillClass = 'pill pill-warn';
        }
        setElementText(statusPill, pillText);
        if (statusPill.className !== pillClass) statusPill.className = pillClass;

        statsUnconfigured.hidden = configured;
        statsContent.hidden = !configured;
        if (configured) {
          renderToday(state);
          const quotaSig = JSON.stringify((state.usage && state.usage.quota) || null);
          if (quotaSig !== quotaSignature) {
            quotaSignature = quotaSig;
            renderQuota(state);
          }
          const days = state.usage && Array.isArray(state.usage.days) ? state.usage.days : [];
          const daySig = JSON.stringify([
            state.usage && state.usage.selectedDate,
            state.usage && state.usage.today && state.usage.today.date,
            days,
          ]);
          if (daySig !== dayBarSignature) {
            dayBarSignature = daySig;
            renderDayBar(state);
          }
        } else {
          dayBar.hidden = true;
          dayBarSignature = '';
        }
        renderRecords(state);

        const catalog = state.catalog || { source: 'default', models: [] };
        const catalogSig =
          (state.baseUrl || '') +
          '|' +
          (state.baseUrlError || '') +
          '|' +
          JSON.stringify(catalog);
        if (catalogSig !== modelsSignature) {
          modelsSignature = catalogSig;
          if (!state.baseUrl) {
            setElementText(catalogMeta, '尚未配置服务地址');
          } else if (catalog.source === 'cache' && catalog.fetchedAt) {
            setElementText(
              catalogMeta,
              '来源：已手动更新（' +
                new Date(catalog.fetchedAt).toLocaleString() +
                '），共 ' +
                (catalog.models ? catalog.models.length : 0) +
                ' 个模型',
            );
          } else if (catalog.source === 'cache') {
            setElementText(
              catalogMeta,
              '来源：已手动更新，共 ' + (catalog.models ? catalog.models.length : 0) + ' 个模型',
            );
          } else {
            setElementText(catalogMeta, '来源：内置默认列表（尚未手动更新）');
          }
          renderModels(state);
        }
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

      let pendingState = null;
      let stateFrame = 0;

      function scheduleStateRender(state) {
        pendingState = state || {};
        if (stateFrame) return;
        const run = function () {
          stateFrame = 0;
          if (!pendingState) return;
          const next = pendingState;
          pendingState = null;
          renderState(next);
        };
        stateFrame =
          typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame(run)
            : setTimeout(run, 16);
      }

      window.addEventListener('message', function (event) {
        const message = event.data || {};
        if (message.type === 'state') {
          scheduleStateRender(message.state);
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
