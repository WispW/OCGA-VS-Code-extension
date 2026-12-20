# OCGA

OCGA 是**信息技术探索者社**内部使用的 VS Code 模型提供商扩展，用于将社团提供的 OCGA 模型服务接入 VS Code Chat / Copilot Chat 的模型选择器。

> 本项目仅供社团内部使用。

## 功能介绍

- **模型提供商接入**：作为 VS Code 稳定版语言模型提供商（vendor `ocga`）注册，模型直接出现在 VS Code / Copilot Chat 的模型选择器中。
- **远端 Copilot Harness 支持**：可通过配置面板中的“配置远端 Copilot Harness”按钮或命令 `OCGA: 配置远端 Copilot Harness`，将当前模型同步为 VS Code 内置 Custom Endpoint 配置（API Key 保存在 VS Code 安全存储），用于 Remote-SSH / WSL / Dev Containers 或 Agents 窗口下的 Copilot Harness；详见下文“远端 Copilot Harness”。
- **BYOK 配置**：服务地址由成员自行填写，成员 API Key 仅保存在 VS Code 安全存储（`SecretStorage`）中；扩展不内置任何服务地址或共享密钥。
- **统一面板与状态栏入口**：右下角状态栏显示今日剩余额度（有额度 Key）或今日已用 Token，点击始终打开统计面板；面板内右上角可切换到配置视图，也可通过命令 `OCGA: 打开配置面板` 直接进入配置。未配置时统计视图会引导前往配置。
- **配置入口与面板**：配置视图中可填写仅用户级的服务地址与保存在 `SecretStorage` 的 API Key、测试连接、手动更新模型列表、配置远端 Copilot Harness、清除配置，并查看当前模型列表与能力。
- **用量统计与多日请求记录**：统计本机此扩展各本地日发出的**成功响应**（失败与取消不计入），展示总 Token、成功请求数、输入/输出/缓存命中/思考 Token；请求记录逐条列出每次请求（参考 GCMP 风格），列为时间、状态（等待响应 / 输出中 / 完成）、思考等级（本次请求使用的思考强度，如关闭思考/低/高/最高，悬停可看思考 Token）、输入、输出、缓存率、耗时、首字、速度：请求开始时即出现记录，流式过程中实时更新状态和估算输入/输出、思考 Token、首包延迟（TTFT）、耗时、输出速度（t/s），完成后由真实 usage 覆盖并显示缓存命中比例，失败/取消的请求也会保留记录但不计入汇总。上游未返回 usage 时按本地估算并标注 `~`。记录按本地日期保留最近 60 天（每天最多 500 条），面板内可按日期切换查看当日汇总与逐条记录；请求记录每页 10 条，支持上一页 / 下一页翻页。
- **多窗口统一统计**：参考 GCMP 的统计设计，每次请求结束后追加写入扩展全局存储目录下的按日 JSONL 日志文件（多窗口共享），进行中的流式请求通过每窗口独立的活动快照共享，并通过文件监视与定时同步自动刷新其他 VS Code 窗口的状态栏与统计面板，避免多窗口记录不一致或互相覆盖；旧版 `globalState` 中的统计数据首次启动时自动迁移，迁移后删除旧键。
- **Key 剩余额度**：配置完成后通过 `GET /v1/usage` 查询当前 API Key 的今日剩余额度（`remainingPercent`、已用/上限/剩余 Token、重置时间）；无额度限制的 Key 显示“无限制”与已用 Token。支持面板内手动刷新、自动定时刷新与低余量状态栏提醒，查询失败时保留上次结果并提示错误。
- **模型发现**：通过手动执行 `OCGA: 更新模型列表` 读取 OCGA 的 `/v1/models` 并缓存模型列表与能力；未手动更新时使用内置默认模型列表。
- **多模型独立展示**：OCGA 提供的多个模型（如 `DeepSeek V4.1 Flash`、`DeepSeek V4.1 Flash Fast`）保持为独立模型分别展示，不作为服务等级或速度变体相互合并。
- **思考强度可调**：为每个支持思考的模型在 Copilot 的模型配置（Configure Model）中提供“思考强度”选项，由成员按模型自行选择 `关闭思考`、`低`、`高`、`最高` 等档位，无需在 OCGA 扩展中设置。
- **思考过程展示**：开启思考时，将上游流式返回的 `reasoning_content` 增量上报为 VS Code 思考部件，在 Chat / Agent 运行过程中以可折叠的思考区域展示；关闭思考（`none`）或上游未返回 reasoning 时不展示，不影响正文输出。历史消息中的思考内容会从正文中分离，并在需要回传 `reasoning_content` 时作为缓存缺失的兜底。
- **流式对话**：支持文本流式输出、工具调用（含 Agent 模式）、图片输入以及请求取消。
- **工具调用与思考内容回传**：支持多轮工具调用，并在后续请求中回传模型所需的 `reasoning_content`，保证复杂任务链路稳定。
- **上下文与输出上限**：根据 OCGA 返回的上下文窗口自动换算 VS Code 的输入/输出上限（当前模型为输入 900,000 / 输出 100,000）。
- **直连与隐私**：扩展直接连接成员填写的 OCGA 服务地址，不收集遥测；用量统计仅保存在本机扩展全局存储目录，所有请求只发往该地址。

## 远端 Copilot Harness

在 Remote-SSH / WSL / Dev Containers 窗口或 Agents 窗口中使用 Copilot Harness（agent host）时，VS Code 不会把第三方 `registerLanguageModelChatProvider`（vendor `ocga`）模型转发给远端 / agent host。此时可改用 VS Code 内置的 Custom Endpoint。扩展通过 `vscode.env.remoteName` 判断远程窗口，并通过 `vscode.workspace.isAgentManaged` 识别 Agents 窗口（Agents 窗口本身是本地窗口，`remoteName` 为空，但会话运行在 agent host 中，同样需要 Custom Endpoint），面板入口与配置命令在这两类窗口生效：

1. 在扩展中完成服务地址与 API Key 配置；如需最新模型能力，可先运行 `OCGA: 更新模型列表`。
2. 在配置面板的“远端 Copilot Harness”卡片中点击“配置远端 Copilot Harness”，或运行命令 `OCGA: 配置远端 Copilot Harness`。扩展会通过 VS Code 的语言模型配置写入 `vendor: "customendpoint"` 的 `OCGA` 分组，并自动启用所需的两项设置：
   - 模型地址为 `<baseUrl>/v1/chat/completions`；
   - 携带 `toolCalling` / `vision` / `maxInputTokens` / `maxOutputTokens` / `thinking` / `supportsReasoningEffort` / `reasoningEffortFormat` 等能力字段；
   - API Key 交给 VS Code 安全存储，`chatLanguageModels.json` 只保存引用，不写入明文 Key；
   - 自动将 `chat.agentHost.byokModels.enabled` 与 `chat.agentHost.byokModels.directEndpoints.enabled` 设为 `true`（需要 VS Code 1.151+，当前稳定版 1.151.1 已支持）。
3. 点击提示中的“重新加载窗口”（或手动重载窗口），使远端 agent host 注册新的 BYOK 模型来源。
4. 在 Copilot Harness 的模型选择器中选择 `OCGA` 模型。若自动写入失败，命令会提供“复制配置”回退，可粘贴到 `chatLanguageModels.json`，保留 `apiKey` 的 `${input:ocgaApiKey}` 由 VS Code 安全提示输入，或通过 `Chat: Manage Language Models` 为该分组录入 API Key（不要把明文 API Key 写入 JSON）；也可以运行 `Chat: Manage Language Models` 手动维护。

注意事项：

- 远端 agent host 会从远端机器直接请求 `<baseUrl>`，请确保该地址在远端可访问（推荐 HTTPS）。例如服务地址 `https://ocga.wennie99s.top/v1` 会生成 `https://ocga.wennie99s.top/v1/chat/completions`。
- 该路径由 VS Code 直接请求 OCGA，不经过本扩展，因此不会出现在扩展的“请求记录”和本机今日统计中，也不执行扩展的请求转换逻辑；但 OCGA 服务端仍会统计这些调用，面板的“Key 今日余量 / 已用 Token”在刷新余量后会包含远端 Harness 的用量。
- Custom Endpoint 只透传 `reasoning_effort`，无法表达扩展中“关闭思考”对应的 `thinking.type=disabled`，因此同步时已从 `supportsReasoningEffort` 中排除 `none`。
- VS Code 模型选择器会按 `<id>` / `<id>-fast` 规则配对速度变体，`deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-fast` 可能显示为同一模型的“标准 / 快速”选项；两者仍分别以真实模型 ID 请求 OCGA。
- 修改扩展中的 API Key 或模型列表后，请先在 `Chat: Manage Language Models`（或 `chatLanguageModels.json`）中删除旧的 `OCGA` 分组，再重新运行同步命令。
- `chatLanguageModels.json` 是本地用户级配置，会在本地与远端窗口之间共享：远端配置生成的 `OCGA` 分组在本地编辑器窗口中会与扩展自身的 `OCGA` 模型并列出现。在本地编辑器窗口运行 `OCGA: 配置远端 Copilot Harness` 时不会新增配置，若检测到已有 `OCGA` 自定义端点分组会提示移除重复配置（移除后如需远端使用，请在远端窗口或 Agents 窗口重新运行配置命令）。
- Agents 窗口在 `vscode.env.remoteName` 为空时也会显示“远端 Copilot Harness”入口并允许写入 Custom Endpoint，因为其 agent host 会话同样无法使用扩展提供的 `ocga` 模型；如需清理本地编辑器窗口的重复分组，请回到本地编辑器窗口运行配置命令。
- 若在 Agents 窗口的 WSL / Dev Container 会话中提示 `Could not connect to provider at <baseUrl>`：VS Code 1.151 会把本机系统代理（如 `127.0.0.1:7897`）转发给 WSL / 容器内的 agent host，而 WSL / 容器内通常无法访问这个回环地址。可运行 `OCGA: 配置远端 Copilot Harness` 后点击提示中的“关闭本机代理转发”，或在用户设置中设置 `"http.useLocalProxyConfiguration": false` 并重新加载窗口（VS Code main 已通过 #353625 修复，1.151.1 尚未包含）；若代理在 WSL / 容器内可达（例如开启 WSL 镜像网络），可保持开启。

## 内部说明

- 本仓库为**信息技术探索者社**内部仓库，仅用于社团成员安装与使用社团提供的 OCGA 模型服务。
- 使用前请联系社团管理人员创建 API Key，并在扩展配置面板中填写社团提供的 OCGA 服务地址与个人 API Key。
