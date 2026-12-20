# 更改日志

版本号按 `YYYY.M.N` 命名（年.月.当月第几个版本）；`-testN` 后缀是同一版本的测试包，不单独记录。

## [2027.1.4]

### 修复

- 兼容 Agents 窗口：通过 `vscode.workspace.isAgentManaged` 识别 agent-managed workspace。Agents 窗口是本地窗口（`vscode.env.remoteName` 为空）但会话运行在 agent host 中，此前被误判为本地环境，面板不显示“远端 Copilot Harness”入口且配置命令拒绝写入 Custom Endpoint；现与远程窗口同等处理，可正常生成 Custom Endpoint 分组并启用相关设置。本地编辑器窗口仍保留重复配置检查与一键移除逻辑。
- WSL / 容器会话的代理连接提示：当活动工作区为 WSL / Dev Container 且 `http.useLocalProxyConfiguration` 未关闭时，`OCGA: 配置远端 Copilot Harness` 的提示会说明代理转发可能导致 `Could not connect to provider`，并提供“关闭本机代理转发”操作（将 `http.useLocalProxyConfiguration` 设为 `false` 后重新加载窗口）。README 补充对应排查说明。

## [2027.1.3]

### 新增

- 支持远端 Copilot Harness（Remote-SSH / WSL / Dev Containers）：新增命令 `OCGA: 配置远端 Copilot Harness` 及配置面板“远端 Copilot Harness”入口，通过 VS Code 内置 Custom Endpoint 写入 `OCGA` 模型分组（API Key 由 VS Code 安全存储，不写入 `chatLanguageModels.json` 明文），映射工具调用、图片、上下文上限与思考强度等能力，并自动启用 `chat.agentHost.byokModels.enabled` 与 `chat.agentHost.byokModels.directEndpoints.enabled` 后提示重新加载窗口；自动写入不可用时支持复制配置 JSON 回退。面板请求记录区域说明远端 Harness 调用不计入本机记录（额度面板刷新余量后包含服务端统计）。README 补充远端 Harness 配置步骤与限制说明。
- 按 `vscode.env.remoteName` 区分本地与远程环境：本地窗口面板不再显示远端 Copilot Harness 配置按钮，配置命令也不会在本地写入 Custom Endpoint；若本地 `chatLanguageModels.json` 中已有远端生成的 `OCGA` 分组（会导致模型选择器出现重复的 OCGA 模型），命令会提示一键移除重复配置。

## [2027.1.2]

### 修复

- 修复请求记录中本地估算输入 Token 与实际用量偏差较大的问题：参考 GCMP 的估算方式引入 `o200k_base` 分词器与 `resources/o200k_base.tiktoken` 词表，文本优先使用真实分词结果（缺失时回退启发式）；改为估算实际发往上游的请求体，计入回注的 `reasoning_content`、系统提示 / 消息 / 工具定义包装开销，并按图片尺寸计算 Vision Token 而非固定值或展开 base64。
- 新增上轮真实用量增量基线：记录成功响应的真实 `prompt_tokens` 与请求签名 / 消息前缀哈希，后续请求前缀一致时以“真实基线 + 新增消息估算”得出输入 Token，缺失或不一致时回退完整估算；流式输出估算改为批量分词以降低逐片误差。

## [2027.1.1]

### 新增

- 右下角状态栏新增用量入口：已配置且 Key 有额度时显示今日剩余额度百分比与已用 Token，无额度限制时显示已用 Token；点击始终打开统计面板，未配置或配置不完整时保留警告提示。
- 新增统一 Webview 面板（`ocga.panel`，标题 `OCGA`）：默认统计视图展示今日 Token 统计、成功请求数、输入/输出/缓存命中/思考 Token、逐条请求记录与当前 Key 今日剩余额度；右上角可切换到原有配置视图，共用同一个面板实例。
- 请求记录参考 GCMP 逐条展示每次请求，并支持流式实时记录：请求开始即出现记录，状态区分等待响应 / 输出中 / 完成（失败与取消保留记录但不计入今日汇总），逐列展示思考等级（记录请求实际使用的思考强度，悬停可看思考 Token）、输入、输出（流式）、缓存率、耗时（流式）、首字与速度（t/s）；流式过程中实时更新估算输入/输出、思考 Token、TTFT、耗时与输出速度，完成后由真实 usage 覆盖，无 usage 时以 `~` 标记本地估算。表格使用固定列宽布局，状态等文本变化时列宽保持稳定不再左右跳动；每行上下内边距与行高已收紧。
- 支持多日记录：按本地日期持久化每日汇总与请求记录（保留最近 60 天），面板内提供日期切换条查看任意日期的汇总卡片与逐条记录；请求记录每页显示 10 条并支持上一页 / 下一页翻页；面板最大宽度加宽至 1200px 以完整显示九列表格，统计页内容整体水平与垂直居中。
- 多窗口统计统一（参考 GCMP 统计设计）：请求记录改为追加写入扩展全局存储目录下的按日 JSONL 文件，多窗口共享同一份数据且通过唯一请求 ID 去重；进行中的流式请求通过每窗口活动快照文件在其他窗口实时显示，文件监视与定时轮询自动刷新各窗口的状态栏与统计面板，避免多窗口记录不一致或相互覆盖；旧版 `globalState` 统计键在首次启动时自动迁移并清理。
- 统计视图支持查询 `GET /v1/usage` 并通过“刷新余量”手动强制刷新，也可自动定时刷新；展示 `remainingPercent`、已用/上限/剩余 Token、Key 名称与重置时间，支持无限制 Key；查询失败时保留上次结果并显示错误。
- 新增命令 `OCGA: 查看用量统计`（`ocga.stats`）。
- 今日用量按本机成功响应累计（失败与取消不计入），展示输入/输出/缓存命中/思考 Token；上游未提供 usage 时本地估算并计数；请求记录、今日汇总与多日历史保存在扩展全局存储目录的按日追加日志文件中（每天最多返回最近 500 条请求记录），跨本地日期时重置当日汇总并保留历史。
- 统计页内容整体水平与垂直居中（`body` 纵向 flex 布局 + 容器 `margin: auto`）；请求记录表格居中显示，表头与单元格内容（含数值列）均水平、垂直居中，卡片标题与日期切换条保持原有左对齐布局。
- 请求体添加 `stream_options.include_usage`，并在 SSE 多个分片分批返回 usage 字段时合并累计；流式请求记录通过 `onFirstChunk` 记录首包延迟。参考 GCMP 统计页的流式实现，Webview 在存在进行中请求时运行本地 `requestAnimationFrame` 渲染时钟：按帧在本地重算流式耗时、首字与输出速度（t/s），即使没有新事件也会持续刷新；复用行 DOM 并只更新变化文本，日期栏、额度卡与模型列表按数据签名跳过重复渲染，避免高频重建导致卡顿。扩展侧估算更新 16ms、活动快照写入 16ms、跨窗口同步 16ms 防抖 / 500ms 兜底轮询，状态栏与面板刷新合并重叠请求并采用首尾节流。

### 修复

- 修复 Copilot Chat / Agent 运行过程中不显示思考过程的问题：开启思考时将上游流式 `reasoning_content` 增量上报为 `LanguageModelThinkingPart`，在界面展示可折叠的思考区域；关闭思考（`reasoningEffort: none`）或上游未返回 reasoning 时不上报，正文输出不受影响。运行时动态探测该部件类型，无需在清单声明 `enabledApiProposals`，保持 Marketplace 发布流程可用。
- 转换 assistant 历史消息时识别并忽略思考部件，避免混入正文内容；缓存缺失时可使用历史思考内容作为 `reasoning_content` 回传兜底。

## [2026.12.18]

### 修复

- 修复紧急模式（DeepSeek 官方上游）下带工具定义的多轮会话返回 400 `reasoning_content` 错误：纯文本 assistant 响应也会缓存 `reasoning_content`；开启思考且请求携带 `tools` 时，为所有历史 assistant 消息补齐 `reasoning_content`（无缓存时回填空字符串）。

## [2026.12.17]

### 新增

- 作为 VS Code 语言模型提供商（`LanguageModelChatProvider`，vendor `ocga`）接入 BYOK 模式，模型显示在 Chat / Copilot Chat 模型选择器中。
- 模型能力发现：内置 `deepseek-v4.1-flash` / `deepseek-v4.1-flash-fast` 默认模型信息；通过命令 `OCGA: 更新模型列表` 手动读取 `GET /v1/models` 并缓存。
- 左下角状态栏 `OCGA` 配置入口（未完成配置时显示警告），点击打开 Webview 配置面板：用户级服务地址、`SecretStorage` 保存 API Key、测试连接、手动更新模型列表、清除配置与模型能力展示。
- 流式对话（SSE）、工具调用（Auto / Required）、图片输入、请求取消与错误提示。
- 思考等级改为由 Copilot 模型配置调整：按 `/v1/models` 的 `reasoning.chat_supported_efforts` / `default_effort` 为每个模型声明 `configurationSchema.reasoningEffort`（如 `none` / `low` / `high` / `max`，默认 `high`）；请求读取 Copilot 传入的 `modelConfiguration.reasoningEffort`，`none` 发送 `thinking.type=disabled`，其余发送 `reasoning_effort`。扩展不再提供全局 `ocga.reasoningEffort` 设置与面板选项。
- `deepseek-v4.1-flash` / `deepseek-v4.1-flash-fast` 保持为两个独立模型 ID，不提供 `serviceTier` 服务等级配置。
- 修复 VS Code 1.150 按 `<id>-fast` 规则把两个模型自动折叠成单个模型的“标准/快速”速度选项的问题：暴露给 VS Code 的模型 ID 使用 `@ocga` 后缀（请求 OCGA 仍使用原始 ID），两个模型在模型选择器中分别展示且不再显示“速度”切换。
- 多轮工具调用时按工具调用 ID 缓存并回传 `reasoning_content`。
- token 数估算与模型上限映射（输出上限 100,000，输入上限按上下文窗口自适应；当前模型为 900,000 / 100,000）。
- 扩展图标 `resources/icon.png`（由 `resources/icon.svg` 渲染）。
