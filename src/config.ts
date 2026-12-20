import * as vscode from 'vscode';
import { validateAndNormalizeBaseUrl } from './base-url';
import {
  isHostProxyForwardedRemote,
  requiresCopilotHarness,
  resolveChatLanguageModelsPath,
} from './copilot-harness';

export const API_KEY_SECRET = 'ocga.apiKey';

/**
 * Whether the current window needs the remote Copilot Harness configuration.
 * The Agents window is a local window (`vscode.env.remoteName` is undefined), so
 * it is detected through `vscode.workspace.isAgentManaged` (agent-managed workspace).
 */
export function requiresCopilotHarnessConfig(): boolean {
  return requiresCopilotHarness(vscode.env.remoteName, vscode.workspace.isAgentManaged === true);
}

/**
 * Whether this window talks to a WSL / container remote while the local proxy
 * configuration is still enabled. VS Code 1.151 then forwards the local system
 * proxy (often a loopback port) to the remote agent host, which cannot reach it.
 */
export function shouldSuggestDisablingHostProxy(): boolean {
  if (vscode.workspace.getConfiguration().get<boolean>('http.useLocalProxyConfiguration') === false) {
    return false;
  }
  const remoteAuthorities = (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'vscode-remote')
    .map((folder) => folder.uri.authority);
  return isHostProxyForwardedRemote(vscode.env.remoteName, remoteAuthorities);
}

export interface OcgaSettings {
  readonly rawBaseUrl: string;
  readonly baseUrl?: string;
  readonly baseUrlError?: string;
}

export class ConfigManager {
  constructor(private readonly context: vscode.ExtensionContext) {}

  getSettings(): OcgaSettings {
    const configuration = vscode.workspace.getConfiguration('ocga');
    const rawBaseUrlValue = configuration.get<unknown>('baseUrl', '');
    const rawBaseUrl = typeof rawBaseUrlValue === 'string' ? rawBaseUrlValue.trim() : '';

    let baseUrl: string | undefined;
    let baseUrlError: string | undefined;
    if (rawBaseUrl) {
      const validation = validateAndNormalizeBaseUrl(rawBaseUrl);
      if (validation.ok) {
        baseUrl = validation.normalized;
      } else {
        baseUrlError = validation.error;
      }
    }

    return { rawBaseUrl, baseUrl, baseUrlError };
  }

  async getApiKey(): Promise<string | undefined> {
    const value = await this.context.secrets.get(API_KEY_SECRET);
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
  }

  /** Path of the user-level `chatLanguageModels.json` for the current profile. */
  getChatLanguageModelsPath(): string {
    return resolveChatLanguageModelsPath(this.context.globalStorageUri.fsPath);
  }

  async setBaseUrl(normalizedBaseUrl: string): Promise<void> {
    await vscode.workspace
      .getConfiguration('ocga')
      .update('baseUrl', normalizedBaseUrl, vscode.ConfigurationTarget.Global);
  }

  async clearBaseUrl(): Promise<void> {
    await vscode.workspace
      .getConfiguration('ocga')
      .update('baseUrl', undefined, vscode.ConfigurationTarget.Global);
  }

  async setApiKey(apiKey: string): Promise<void> {
    await this.context.secrets.store(API_KEY_SECRET, apiKey.trim());
  }

  async clearApiKey(): Promise<void> {
    await this.context.secrets.delete(API_KEY_SECRET);
  }
}
