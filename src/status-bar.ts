import * as vscode from 'vscode';
import type { ConfigManager } from './config';
import type { ModelCatalog } from './models';
import type { UsageService } from './usage-service';
import {
  formatCompactTokenCount,
  formatFullTokenCount,
  formatQuotaPercent,
  isQuotaLimited,
  type UsageQuota,
} from './usages';

/**
 * Bottom-right status bar entry showing today's quota / token usage. Clicking
 * opens the combined statistics & settings panel.
 */
export class OcgaStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private refreshVersion = 0;
  private refreshPromise?: Promise<void>;
  private refreshQueued = false;

  constructor(
    private readonly config: ConfigManager,
    private readonly catalog: ModelCatalog,
    private readonly usage: UsageService,
  ) {
    this.item = vscode.window.createStatusBarItem('ocga.status', vscode.StatusBarAlignment.Right, 100);
    this.item.name = 'OCGA';
    this.item.command = 'ocga.stats';
    this.item.show();
  }

  refresh(): Promise<void> {
    if (this.refreshPromise) {
      this.refreshQueued = true;
      return this.refreshPromise;
    }
    const run = (async () => {
      try {
        do {
          this.refreshQueued = false;
          await this.doRefresh();
        } while (this.refreshQueued);
      } finally {
        this.refreshPromise = undefined;
      }
    })();
    this.refreshPromise = run;
    return run;
  }

  private async doRefresh(): Promise<void> {
    const version = ++this.refreshVersion;
    const settings = this.config.getSettings();
    const apiKey = await this.config.getApiKey();
    if (version !== this.refreshVersion) {
      return;
    }

    const lines: string[] = [];
    let text = '$(graph) OCGA';
    let background: vscode.ThemeColor | undefined;

    if (settings.baseUrlError) {
      text = '$(warning) OCGA';
      background = new vscode.ThemeColor('statusBarItem.warningBackground');
      lines.push(`服务地址无效：${settings.baseUrlError}`);
    } else if (!settings.baseUrl) {
      text = '$(warning) OCGA';
      background = new vscode.ThemeColor('statusBarItem.warningBackground');
      lines.push('尚未配置 OCGA 服务地址');
    } else if (!apiKey) {
      text = '$(warning) OCGA';
      background = new vscode.ThemeColor('statusBarItem.warningBackground');
      lines.push(`OCGA 服务：${settings.baseUrl}`);
      lines.push('尚未配置 API Key');
    } else {
      lines.push(`OCGA 服务：${settings.baseUrl}`);
      const quotaState = this.usage.getQuotaState();
      const quota = quotaState.quota;
      const today = this.usage.getToday();

      if (quota) {
        if (isQuotaLimited(quota)) {
          const percent = formatQuotaPercent(quota.remainingPercent ?? 0);
          text = `$(graph) ${percent} · ${formatCompactTokenCount(quota.usedTokens)}`;
          if ((quota.remainingPercent ?? 100) <= 10) {
            background = new vscode.ThemeColor('statusBarItem.warningBackground');
          }
          lines.push(...describeQuota(quota));
        } else {
          text = `$(graph) ${formatCompactTokenCount(quota.usedTokens)}`;
          lines.push(...describeQuota(quota));
        }
      } else {
        text = `$(graph) ${formatCompactTokenCount(today.totalTokens)}`;
        if (quotaState.status === 'error' && quotaState.error) {
          lines.push(`余量查询失败：${quotaState.error}`);
        } else if (quotaState.status === 'loading') {
          lines.push('余量查询中…');
        } else {
          lines.push('余量信息暂不可用');
        }
      }

      if (quotaState.status === 'error' && quotaState.error && quota) {
        lines.push(`余量刷新失败：${quotaState.error}`);
      }

      lines.push(
        `本机今日：${formatFullTokenCount(today.totalTokens)} tokens · ${today.requests} 次成功请求`,
        `输入 ${formatFullTokenCount(today.promptTokens)} / 输出 ${formatFullTokenCount(
          today.completionTokens,
        )} / 缓存命中 ${formatFullTokenCount(today.cacheHitTokens)}`,
      );
      if (quota?.keyName) {
        lines.push(`Key：${quota.keyName}`);
      }
    }

    if (settings.baseUrl) {
      const snapshot = this.catalog.getSnapshot(settings.baseUrl);
      const source = snapshot.source === 'cache' ? '已手动更新' : '内置默认，尚未手动更新';
      lines.push(`模型列表：${snapshot.models.length} 个（${source}）`);
      lines.push('思考强度：在 Copilot 模型配置中调整');
    }
    lines.push('点击打开统计面板');

    this.item.text = text;
    this.item.backgroundColor = background;
    this.item.tooltip = lines.join('\n');
  }

  dispose(): void {
    this.item.dispose();
  }
}

function describeQuota(quota: UsageQuota): string[] {
  const lines: string[] = [];
  if (isQuotaLimited(quota)) {
    lines.push(`剩余额度：${formatQuotaPercent(quota.remainingPercent ?? 0)}`);
    const limit =
      quota.limitTokens !== null ? formatFullTokenCount(quota.limitTokens) : '—';
    lines.push(`已用 Token：${formatFullTokenCount(quota.usedTokens)} / ${limit}`);
    if (quota.remainingTokens !== null) {
      lines.push(`剩余 Token：${formatFullTokenCount(quota.remainingTokens)}`);
    }
  } else {
    lines.push('当前 Key 无每日额度限制');
    lines.push(`已用 Token：${formatFullTokenCount(quota.usedTokens)}`);
  }
  if (quota.resetsAt !== null && Number.isFinite(quota.resetsAt)) {
    lines.push(`重置时间：${new Date(quota.resetsAt).toLocaleString('zh-CN', { hour12: false })}`);
  }
  return lines;
}
