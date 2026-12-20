import * as fs from 'node:fs';
import * as vscode from 'vscode';
import {
  requiresCopilotHarnessConfig,
  shouldSuggestDisablingHostProxy,
  type ConfigManager,
} from './config';
import {
  buildCopilotFallbackConfig,
  buildCopilotProviderGroups,
  COPILOT_CUSTOM_ENDPOINT_VENDOR,
  COPILOT_PROVIDER_GROUP_NAME,
} from './copilot-harness';
import { parseModelsResponse, type ModelCatalog, type StoredModelInfo } from './models';
import type { OcgaClient } from './ocga/client';
import type { OcgaChatModelProvider } from './provider';

const COPILOT_ADD_GROUP_COMMAND = 'lm.addLanguageModelsProviderGroup';
const COPILOT_MANAGE_MODELS_COMMAND = 'workbench.action.chat.manage';
const COPILOT_OPEN_JSON_COMMAND = 'workbench.action.openLanguageModelsJson';
const COPILOT_OPEN_SETTINGS_COMMAND = 'workbench.action.openSettings';
const COPILOT_RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
const LOCAL_PROXY_CONFIGURATION_KEY = 'http.useLocalProxyConfiguration';
const DISABLE_LOCAL_PROXY_ACTION = '关闭本机代理转发';
const COPILOT_HARNESS_SETTINGS = [
  'chat.agentHost.byokModels.enabled',
  'chat.agentHost.byokModels.directEndpoints.enabled',
] as const;

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isExistingProviderGroupError(error: unknown): boolean {
  const message = errorToMessage(error);
  return /already exists/i.test(message) || message.includes('已存在');
}

function getMissingCopilotHarnessSettings(): string[] {
  const configuration = vscode.workspace.getConfiguration();
  return COPILOT_HARNESS_SETTINGS.filter((key) => configuration.get<boolean>(key) !== true);
}

async function enableMissingCopilotHarnessSettings(
  keys: readonly string[],
): Promise<{ readonly enabled: string[]; readonly failed: string[] }> {
  const enabled: string[] = [];
  const failed: string[] = [];
  const configuration = vscode.workspace.getConfiguration();
  for (const key of keys) {
    try {
      await configuration.update(key, true, vscode.ConfigurationTarget.Global);
      enabled.push(key);
    } catch {
      failed.push(key);
    }
  }
  return { enabled, failed };
}

async function copyCopilotFallbackConfig(
  baseUrl: string,
  models: readonly StoredModelInfo[],
): Promise<void> {
  const json = JSON.stringify(buildCopilotFallbackConfig(baseUrl, models), null, 2);
  await vscode.env.clipboard.writeText(json);
  void vscode.window.showInformationMessage(
    '已复制 Copilot 自定义端点配置。请粘贴到 chatLanguageModels.json，保留 apiKey 的 ${input:ocgaApiKey} 由 VS Code 安全提示输入，或通过“Chat: Manage Language Models”为该分组录入 API Key；不要把明文 API Key 写入 JSON。',
  );
}

function isOcgaCustomEndpointGroup(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  return record.vendor === COPILOT_CUSTOM_ENDPOINT_VENDOR && record.name === COPILOT_PROVIDER_GROUP_NAME;
}

function readChatLanguageModels(
  filePath: string,
): { readonly entries: unknown[] | undefined; readonly error?: string } {
  if (!fs.existsSync(filePath)) {
    return { entries: [] };
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) {
      return { entries: undefined, error: '文件不是数组格式' };
    }
    return { entries: parsed };
  } catch (error) {
    return { entries: undefined, error: errorToMessage(error) };
  }
}

async function handleLocalCopilotHarness(config: ConfigManager): Promise<void> {
  const filePath = config.getChatLanguageModelsPath();
  const parsed = readChatLanguageModels(filePath);
  if (parsed.entries === undefined) {
    const choice = await vscode.window.showWarningMessage(
      `当前为本地环境，OCGA 扩展已直接提供模型，无需配置远端 Copilot Harness；但无法读取 chatLanguageModels.json 检查重复的“${COPILOT_PROVIDER_GROUP_NAME}”分组：${parsed.error}`,
      '打开 JSON 配置',
    );
    if (choice === '打开 JSON 配置') {
      await vscode.commands.executeCommand(COPILOT_OPEN_JSON_COMMAND);
    }
    return;
  }

  if (!parsed.entries.some(isOcgaCustomEndpointGroup)) {
    void vscode.window.showInformationMessage(
      '当前为本地环境，OCGA 扩展已直接提供模型，无需配置远端 Copilot Harness。',
    );
    return;
  }

  const choice = await vscode.window.showWarningMessage(
    `当前为本地环境，OCGA 扩展已直接提供模型。检测到已有的 Custom Endpoint “${COPILOT_PROVIDER_GROUP_NAME}” 分组，它会使模型选择器出现重复的 OCGA 模型。是否移除该分组？（移除后远端窗口需重新运行“配置远端 Copilot Harness”）`,
    { modal: true },
    '移除重复配置',
  );
  if (choice !== '移除重复配置') {
    return;
  }

  try {
    // Re-read after the modal prompt so edits made elsewhere while it was open are preserved.
    const latest = readChatLanguageModels(filePath);
    if (latest.entries === undefined) {
      throw new Error(`无法重新读取 chatLanguageModels.json：${latest.error}`);
    }
    const filtered = latest.entries.filter((entry) => !isOcgaCustomEndpointGroup(entry));
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(filtered, undefined, '\t')}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    void vscode.window.showErrorMessage(
      `移除 Custom Endpoint “${COPILOT_PROVIDER_GROUP_NAME}” 分组失败：${errorToMessage(error)}。请运行“Chat: Manage Language Models”手动删除。`,
    );
    return;
  }

  const reloadChoice = await vscode.window.showInformationMessage(
    `已移除重复的 Custom Endpoint “${COPILOT_PROVIDER_GROUP_NAME}” 分组，请重新加载窗口以更新模型选择器。`,
    '重新加载窗口',
  );
  if (reloadChoice === '重新加载窗口') {
    await vscode.commands.executeCommand(COPILOT_RELOAD_WINDOW_COMMAND);
  }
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
    vscode.commands.registerCommand('ocga.configureCopilotHarness', async () => {
      try {
        if (!requiresCopilotHarnessConfig()) {
          await handleLocalCopilotHarness(config);
          return;
        }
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

        const models = catalog.getSnapshot(baseUrl).models;
        if (models.length === 0) {
          void vscode.window.showWarningMessage('OCGA 当前没有可用模型，请先运行“OCGA: 更新模型列表”。');
          return;
        }

        const groups = buildCopilotProviderGroups(baseUrl, models, apiKey);
        let added = 0;
        let existing = 0;
        try {
          try {
            await vscode.lm.selectChatModels({ vendor: COPILOT_CUSTOM_ENDPOINT_VENDOR });
          } catch {
            // Copilot Chat may not be active yet; the add command below reports a clear error.
          }
          for (const group of groups) {
            try {
              await vscode.commands.executeCommand(COPILOT_ADD_GROUP_COMMAND, group);
              added += 1;
            } catch (error) {
              if (isExistingProviderGroupError(error)) {
                existing += 1;
              } else {
                throw error;
              }
            }
          }
        } catch (error) {
          const choice = await vscode.window.showErrorMessage(
            `OCGA 无法自动添加 Copilot 自定义端点：${errorToMessage(error)}`,
            '复制配置',
            '打开 JSON 配置',
          );
          if (choice === '复制配置') {
            await copyCopilotFallbackConfig(baseUrl, models);
          } else if (choice === '打开 JSON 配置') {
            await vscode.commands.executeCommand(COPILOT_OPEN_JSON_COMMAND);
          }
          return;
        }

        const missingSettings = getMissingCopilotHarnessSettings();
        const { enabled, failed } = missingSettings.length
          ? await enableMissingCopilotHarnessSettings(missingSettings)
          : { enabled: [], failed: [] };
        const parts: string[] = [];
        if (added > 0) {
          parts.push(`已添加 ${added} 个 OCGA 模型到 Copilot 自定义端点。`);
        }
        if (existing > 0) {
          parts.push(
            `已存在 ${existing} 个“${COPILOT_PROVIDER_GROUP_NAME}”分组并跳过；如需更新 API Key 或模型配置，请先在模型管理中删除旧分组后重试。`,
          );
        }
        if (enabled.length > 0) {
          parts.push(`已启用 ${enabled.join('、')}。`);
        }
        if (failed.length > 0) {
          parts.push(`未能自动启用 ${failed.join('、')}，请在设置中手动开启。`);
        }
        if (added > 0 || enabled.length > 0 || existing > 0) {
          parts.push(
            failed.length > 0
              ? '完成设置后请重新加载窗口，以便在远端 Copilot Harness 中使用 OCGA 模型。'
              : '请重新加载窗口，然后在 Copilot Harness 的模型选择器中选择 OCGA 模型。',
          );
        } else {
          parts.push('配置已是最新，重新加载窗口后可在 Copilot Harness 的模型选择器中选择 OCGA 模型。');
        }

        const suggestDisableHostProxy = shouldSuggestDisablingHostProxy();
        if (suggestDisableHostProxy) {
          parts.push(
            `当前 WSL / 容器会话会经本机代理转发连接，若会话提示“Could not connect to provider at ${baseUrl}”，请关闭本机代理转发（${LOCAL_PROXY_CONFIGURATION_KEY}）。`,
          );
        }

        const actions: string[] = [];
        if (added > 0 || enabled.length > 0 || existing > 0) {
          actions.push('重新加载窗口');
        }
        if (suggestDisableHostProxy) {
          actions.push(DISABLE_LOCAL_PROXY_ACTION);
        }
        if (failed.length > 0) {
          actions.push('打开设置');
        }
        actions.push('打开模型管理');
        if (existing > 0) {
          actions.push('复制配置');
        }
        const choice = await vscode.window.showInformationMessage(parts.join(''), ...actions);
        if (choice === '重新加载窗口') {
          await vscode.commands.executeCommand(COPILOT_RELOAD_WINDOW_COMMAND);
        } else if (choice === DISABLE_LOCAL_PROXY_ACTION) {
          try {
            await vscode.workspace
              .getConfiguration()
              .update(LOCAL_PROXY_CONFIGURATION_KEY, false, vscode.ConfigurationTarget.Global);
            const reloadChoice = await vscode.window.showInformationMessage(
              `已关闭本机代理转发（${LOCAL_PROXY_CONFIGURATION_KEY}），请重新加载窗口后重试会话。`,
              '重新加载窗口',
            );
            if (reloadChoice === '重新加载窗口') {
              await vscode.commands.executeCommand(COPILOT_RELOAD_WINDOW_COMMAND);
            }
          } catch (error) {
            void vscode.window.showErrorMessage(
              `关闭本机代理转发失败：${errorToMessage(error)}。请在设置中搜索 ${LOCAL_PROXY_CONFIGURATION_KEY} 并设为 false。`,
            );
          }
        } else if (choice === '打开设置') {
          await vscode.commands.executeCommand(COPILOT_OPEN_SETTINGS_COMMAND, 'chat.agentHost.byokModels');
        } else if (choice === '打开模型管理') {
          await vscode.commands.executeCommand(COPILOT_MANAGE_MODELS_COMMAND);
        } else if (choice === '复制配置') {
          await copyCopilotFallbackConfig(baseUrl, models);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(`OCGA 配置远端 Copilot Harness 失败：${errorToMessage(error)}`);
      }
    }),
  ];
}
