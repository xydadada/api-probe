# Contributing / 参与贡献

Thanks for helping improve API Probe! 欢迎你为 API Probe 提交改进、文档和 provider 预设。

## Development environment / 开发环境

- Use Node.js 18 or newer. 使用 Node.js 18 或更高版本。
- The project has no third-party runtime dependencies, so no dependency install is required. 本项目没有第三方运行时依赖，无需额外安装依赖。
- Run the offline checks before submitting changes:

  ```bash
  npm run check
  ```

  This performs syntax validation and the complete offline test suite. 该命令会执行语法检查和完整离线回归测试。
- Use `npm start` when you need to inspect the local web UI. 如需查看本地网页界面，可运行 `npm start`。

Tests use a temporary local server and do not need a real API key or an external API request. 测试使用临时本地模拟服务，不需要真实 API 密钥，也不会请求外部 API。Manual provider checks may call a paid upstream service, so check the provider's cost and quota first. 手动测试 provider 可能产生上游费用，请先确认额度和计费规则。

## Provider preset contributions / provider 预设贡献

Provider presets live in [`providers.json`](providers.json). Add one focused entry instead of changing application logic when a provider fits an existing protocol. provider 预设位于 [`providers.json`](providers.json)；如果服务兼容现有协议，请优先新增一条记录，不要为此修改核心逻辑。

Each entry should have a unique stable `id`, a human-readable `name`, the documented `baseUrl`, a supported `protocol`, `auth`, `defaultModel`, and a useful `description`. `auth.type` can be `bearer`, `x-api-key`, `none`, or `custom` with documented headers. 每条记录应包含唯一且稳定的 `id`、易懂的 `name`、官方文档中的 `baseUrl`、受支持的 `protocol`、`auth`、`defaultModel` 和清晰的 `description`。

Use public, stable endpoint and model names in examples. Never add a `key`, token, cookie, or private endpoint to `providers.json`. 示例只能使用公开且稳定的接口地址和模型名；绝不要把 `key`、令牌、Cookie 或私有地址写入 `providers.json`。

Before opening a PR, validate the JSON and run `npm run check`. 提交 PR 前请检查 JSON 格式并运行 `npm run check`。If a real request is necessary, use your own local credential, keep it out of the repository and logs, and redact the response before sharing it. 如确需真实请求，请使用本地自有凭据，将其留在仓库和日志之外，并在分享结果前脱敏。

## Security and redaction / 安全与脱敏

- Do not publish real API keys, bearer tokens, cookies, authorization headers, private endpoint addresses, or other secrets in commits, Issues, Discussions, logs, screenshots, tests, or PRs. 不要在提交、Issue、Discussion、日志、截图、测试或 PR 中发布真实 API 密钥、Bearer 令牌、Cookie、Authorization 请求头、私有接口地址或其他秘密。
- Use placeholders such as `<API_KEY>`, `<TOKEN>`, `https://api.example.com`, and `example-model`. 请使用 `<API_KEY>`、`<TOKEN>`、`https://api.example.com`、`example-model` 等占位符。
- If a secret is exposed, revoke or rotate it immediately; editing the post is not enough. 如果秘密已经泄露，请立即撤销或轮换；仅编辑帖子内容并不足够。
- Report suspected vulnerabilities privately through the repository's [Security policy](SECURITY.md), not in a public Discussion. 疑似漏洞请按照 [SECURITY.md](SECURITY.md) 私下报告，不要在公开 Discussion 中披露。

## Pull request flow / PR 流程

1. For a substantial change, start with an Issue or Discussion so the direction is clear. 较大的改动请先通过 Issue 或 Discussion 沟通方向。
2. Create a focused branch and keep the diff limited to the change. 创建专注的分支，并将改动范围控制在必要文件内。
3. Update tests or documentation when behavior or configuration changes. 行为或配置发生变化时，请同步更新测试或文档。
4. Run `npm run check` and include the result, plus any manual UI/provider verification, in the PR. 运行 `npm run check`，并在 PR 中说明结果以及必要的手动 UI/provider 验证。
5. Use the PR template to summarize what changed, why, compatibility or cost considerations, and related Issues. 使用 PR 模板说明改了什么、为什么改、兼容性或费用影响，以及关联 Issue。

Please keep reviews kind and concrete. Thank you for making the project safer and easier to use! 请保持友善、具体的评审氛围，感谢你让项目更安全、更易用！
