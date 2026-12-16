import * as vscode from 'vscode';
import type { ConfigManager } from './config';
import type { ModelCatalog } from './models';

/**
 * Bottom-left status bar entry that opens the OCGA configuration panel.
 */
export class OcgaStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private refreshVersion = 0;

  constructor(
    private readonly config: ConfigManager,
    private readonly catalog: ModelCatalog,
  ) {
    this.item = vscode.window.createStatusBarItem('ocga.status', vscode.StatusBarAlignment.Left, 1000);
    this.item.name = 'OCGA';
    this.item.command = 'ocga.manage';
    this.item.show();
  }

  async refresh(): Promise<void> {
    const version = ++this.refreshVersion;
    const settings = this.config.getSettings();
    const apiKey = await this.config.getApiKey();
    if (version !== this.refreshVersion) {
      return;
    }

    const lines: string[] = [];
    let text = '$(settings-gear) OCGA';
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
      lines.push('API Key：已设置');
    }

    if (settings.baseUrl) {
      const snapshot = this.catalog.getSnapshot(settings.baseUrl);
      const source = snapshot.source === 'cache' ? '已手动更新' : '内置默认，尚未手动更新';
      lines.push(`模型列表：${snapshot.models.length} 个（${source}）`);
      lines.push('思考强度：在 Copilot 模型配置中调整');
    }
    lines.push('点击打开配置面板');

    this.item.text = text;
    this.item.backgroundColor = background;
    this.item.tooltip = lines.join('\n');
  }

  dispose(): void {
    this.item.dispose();
  }
}
