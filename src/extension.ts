import * as vscode from 'vscode';
import { registerCommands } from './commands';
import { API_KEY_SECRET, ConfigManager } from './config';
import { ModelCatalog } from './models';
import { OcgaClient } from './ocga/client';
import { ConfigPanel } from './panel';
import { OcgaChatModelProvider, PROVIDER_VENDOR } from './provider';
import { OcgaStatusBar } from './status-bar';

export function activate(context: vscode.ExtensionContext): void {
  const version =
    typeof context.extension.packageJSON.version === 'string' ? context.extension.packageJSON.version : '0.0.0';
  const config = new ConfigManager(context);
  const catalog = new ModelCatalog(context.globalState);
  const client = new OcgaClient({ userAgent: `ocga-vscode/${version}` });
  const provider = new OcgaChatModelProvider(config, catalog, client);
  const statusBar = new OcgaStatusBar(config, catalog);
  const configPanel = new ConfigPanel(context.extensionUri, config, catalog, client, provider);

  context.subscriptions.push(
    { dispose: () => provider.dispose() },
    statusBar,
    configPanel,
    vscode.lm.registerLanguageModelChatProvider(PROVIDER_VENDOR, provider),
    vscode.commands.registerCommand('ocga.manage', () => configPanel.show()),
    ...registerCommands(config, client, catalog, provider),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('ocga.baseUrl')) {
        provider.notifyChanged();
      }
    }),
    context.secrets.onDidChange((event) => {
      if (event.key === API_KEY_SECRET) {
        provider.notifyChanged();
      }
    }),
    provider.onDidChangeLanguageModelChatInformation(() => {
      void statusBar.refresh();
      void configPanel.refresh();
    }),
  );

  void statusBar.refresh();
}

export function deactivate(): void {
  // Disposables are cleaned up through ExtensionContext.subscriptions.
}
