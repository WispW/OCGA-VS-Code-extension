# 更改日志

版本号按 `YYYY.M.N` 命名（年.月.当月第几个版本）；`-testN` 后缀是同一版本的测试包，不单独记录。

## [2027.1.1]

### 新增

- 右下角状态栏新增用量入口：已配置且 Key 有额度时显示今日剩余额度百分比与已用 Token，无额度限制时显示已用 Token；点击始终打开统计面板，未配置或配置不完整时保留警告提示。
- 新增统一 Webview 面板（`ocga.panel`，标题 `OCGA`）：默认统计视图展示今日 Token 统计、成功请求数、输入/输出/缓存命中/思考 Token、逐条请求记录与当前 Key 今日剩余额度；右上角可切换到原有配置视图，共用同一个面板实例。
- 请求记录参考 GCMP 逐条展示每次请求，并支持流式实时记录：请求开始时立即出现“流式中”记录，流式过程中实时更新估算输入/输出、思考 Token、TTFT、耗时与输出速度（t/s）；完成后由真实 usage 覆盖为“完成”，无 usage 时标记“估算”，失败/取消保留“失败/已取消”记录但不计入今日汇总。
- 统计视图支持查询 `GET /v1/usage` 并通过“刷新余量”手动强制刷新，也可自动定时刷新；展示 `remainingPercent`、已用/上限/剩余 Token、Key 名称与重置时间，支持无限制 Key；查询失败时保留上次结果并显示错误。
- 新增命令 `OCGA: 查看用量统计`（`ocga.stats`）。
- 今日用量按本机成功响应累计（失败与取消不计入），展示输入/输出/缓存命中/思考 Token；上游未提供 usage 时本地估算并计数；请求记录与统计保存在 `globalState`（最多保留最近 500 条请求记录）并在本地日期变化时重置。
- 请求体添加 `stream_options.include_usage`，并在 SSE 多个分片分批返回 usage 字段时合并累计；流式请求记录通过 `onFirstChunk` 记录首包延迟。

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
