import * as vscode from 'vscode';
import type { ConfigManager } from './config';
import { parseModelsResponse, type ModelCatalog } from './models';
import type { OcgaClient } from './ocga/client';
import type { OcgaChatModelProvider } from './provider';

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function registerCommands(
  config: ConfigManager,
  client: OcgaClient,
  catalog: ModelCatalog,
  provider: OcgaChatModelProvider,
): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('ocga.updateModels', async () => {
      try {
        const settings = config.getSettings();
        const baseUrl = settings.baseUrl;
        if (!baseUrl) {
          const message = settings.baseUrlError
            ? `OCGA 服务地址无效：${settings.baseUrlError}。`
            : 'OCGA 尚未配置服务地址。';
          const choice = await vscode.window.showWarningMessage(message, '打开配置面板');
          if (choice === '打开配置面板') {
            await vscode.commands.executeCommand('ocga.manage');
          }
          return;
        }

        const apiKey = await config.getApiKey();
        if (!apiKey) {
          const choice = await vscode.window.showWarningMessage('OCGA 尚未配置 API Key。', '打开配置面板');
          if (choice === '打开配置面板') {
            await vscode.commands.executeCommand('ocga.manage');
          }
          return;
        }

        const models = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'OCGA：更新模型列表',
            cancellable: false,
          },
          async () => {
            const raw = await client.fetchModelsJson(baseUrl, apiKey);
            return parseModelsResponse(raw);
          },
        );

        await catalog.save(baseUrl, models);
        provider.notifyChanged();
        const names = models.map((model) => model.name).join('、');
        void vscode.window.showInformationMessage(`OCGA 模型列表已更新（${models.length} 个）：${names}`);
      } catch (error) {
        void vscode.window.showErrorMessage(`OCGA 更新模型列表失败：${errorToMessage(error)}`);
      }
    }),
  ];
}
