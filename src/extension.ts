import * as path from 'node:path';
import * as vscode from 'vscode';
import { registerCommands } from './commands';
import { API_KEY_SECRET, ConfigManager } from './config';
import { ModelCatalog } from './models';
import { OcgaClient } from './ocga/client';
import { ConfigPanel } from './panel';
import { OcgaChatModelProvider, PROVIDER_VENDOR } from './provider';
import { OcgaStatusBar } from './status-bar';
import { configureTokenizerRanks } from './token-count';
import { UsageService } from './usage-service';

export function activate(context: vscode.ExtensionContext): void {
  configureTokenizerRanks(path.join(context.extensionUri.fsPath, 'resources', 'o200k_base.tiktoken'));
  const version =
    typeof context.extension.packageJSON.version === 'string' ? context.extension.packageJSON.version : '0.0.0';
  const config = new ConfigManager(context);
  const catalog = new ModelCatalog(context.globalState);
  const client = new OcgaClient({ userAgent: `ocga-vscode/${version}` });
  const usageService = new UsageService(config, client, {
    storagePath: context.globalStorageUri.fsPath,
    legacyState: context.globalState,
  });
  const provider = new OcgaChatModelProvider(config, catalog, client, usageService);
  const statusBar = new OcgaStatusBar(config, catalog, usageService);
  const configPanel = new ConfigPanel(context.extensionUri, config, catalog, client, provider, usageService);

  context.subscriptions.push(
    { dispose: () => provider.dispose() },
    usageService,
    statusBar,
    configPanel,
    vscode.lm.registerLanguageModelChatProvider(PROVIDER_VENDOR, provider),
    vscode.commands.registerCommand('ocga.manage', () => configPanel.show('settings')),
    vscode.commands.registerCommand('ocga.stats', () => configPanel.show('stats')),
    ...registerCommands(config, client, catalog, provider),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('ocga.baseUrl')) {
        provider.notifyChanged();
        usageService.resetQuota();
        void usageService.refreshQuota({ force: true });
      }
    }),
    context.secrets.onDidChange((event) => {
      if (event.key === API_KEY_SECRET) {
        provider.notifyChanged();
        usageService.resetQuota();
        void usageService.refreshQuota({ force: true });
      }
    }),
    usageService.onDidChange(() => {
      void statusBar.refresh();
      void configPanel.refresh();
    }),
    provider.onDidChangeLanguageModelChatInformation(() => {
      void statusBar.refresh();
      void configPanel.refresh();
    }),
  );

  void statusBar.refresh();
  void usageService.refreshQuota({ force: true });
}

export function deactivate(): void {
  // Disposables are cleaned up through ExtensionContext.subscriptions.
}
