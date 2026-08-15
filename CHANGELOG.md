# Changelog

本文件记录 API Probe 的重要变更。

## [1.2.1] - 2026-08-15

### 修复

- GitHub 工作流升级到 Node.js 24 运行时的 `actions/checkout@v7` 和 `actions/setup-node@v7`，消除已弃用 Node.js 20 Action 警告。

## [1.2.0] - 2026-08-15

### 改进

- 增加统一的 API Probe Logo、多尺寸 Windows 图标、网页 favicon 和品牌化 GitHub 预览图。
- Windows 启动器改用 PowerShell 7 的 Unicode 输出，避免旧版 CMD 中文乱码。
- 修复本地服务未提供 Logo 和 favicon 资源的问题，并增加 GET/HEAD、资源类型与方法限制测试。
- 改进 CLI 缺少参数值时的解析，避免将后续 `--option` 误当成值。
- 发布包现在包含品牌封面，并移除英文 README 中重复的旧图。
- GitHub Action 增加可配置超时、更明确的 Marketplace 名称与离线端到端冒烟测试。
- README 的 Action 示例改用稳定主版本标签 `v1`。

## [1.1.1] - 2026-08-14

### 修复

- 增加 npm 标准 `.js` 命令包装器，确保 `npx api-probe` 和全局安装后的 `api-probe` 命令可用。

## [1.1.0] - 2026-08-14

### 新增

- 增加英文 README、项目分享图、稳定 Release 下载入口及中英文搜索关键词。
- 增加可复用 GitHub Action，可在 CI 中对 LLM 端点执行真实测活。
- CLI 支持 `API_PROBE_*` 与 `OPENAI_*` 环境变量，并明确命令行、provider 和环境变量优先级。
- 增加 Release 自动打包工作流、npm/npx 分发元数据、Issue/PR/Discussion 模板、贡献指南和行为规范。

### 改进

- 自动化测试由 21 项扩展到 23 项，新增环境变量优先级与密钥不泄露验证。
- 仓库启用 Discussions、私密漏洞报告及更完整的 Topics 与社区入口。

## [1.0.0] - 2026-08-14

首个公开版本，提供本地运行的多协议 API 测活与兼容性诊断能力。

### 新增

- 提供本地图形界面、命令行和机器可读 JSON 输出；服务默认仅监听 `127.0.0.1`。
- 支持 OpenAI Chat、OpenAI Responses、Anthropic、Gemini 及常见兼容接口。
- 内置 18 个可编辑的 provider 预设，并支持通过 `providers.json` 接入第三方服务。
- 支持单次测活、自动探测、模型列表、批量模型测试、余额/用量查询和 New API 用户模型查询。
- 提供专业模式，可自定义 HTTP 方法、URL、请求头、请求体和响应字段提取规则。
- 增加结构化错误分类、HTTP 状态识别、超时处理及离线回归测试。

### 安全与可靠性

- 配置档案不保存 API Key，日志和结果会对凭据脱敏。
- 本地 HTTP 入口校验 Host、Origin 和请求方法；专业模式拒绝 loopback、局域网、链路本地及云元数据地址。
- 携带凭据的探测不自动跟随重定向，并限制请求体、响应体大小及同时运行的付费操作数量。
- GitHub Actions 在 Node.js 18、20、22 上运行 `npm run check`。
