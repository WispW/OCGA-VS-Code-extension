# 更改日志

版本号按发布日期命名（`YYYY.M.D`）；`-testN` 后缀是同一版本的测试包，不单独记录。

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
