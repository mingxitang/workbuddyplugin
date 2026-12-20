# workbuddyplugin

基于 [`magpie-community/plugins` (`packages/workbuddy`)](https://github.com/magpie-community/plugins/tree/main/packages/workbuddy) 的最小化改造封装，支持仅填写 API Key、以纯 `Authorization: Bearer <key>` + 普通 JSON 调用插件内置的 WorkBuddy 端点，并保持与上游零冲突自动同步。

## 改动说明

上游核心文件 [`index.mjs`](./index.mjs) 和 [`opencode2.mjs`](./opencode2.mjs) **保持 100% 原始文件不做任何修改**，全部自定义逻辑隔离在 [`api-key.mjs`](./api-key.mjs) 与 [`opencode.mjs`](./opencode.mjs)：

- **仅需填写 API Key**：沿用插件内置端点（国内版 `https://copilot.tencent.com`，国际版 `https://www.workbuddy.ai`），API Key 登录方式置顶为第一项。
- **任意前缀 Key 均可拉取模型**：解除上游 `/v3/config` 仅允许 `ck_` / `pt_` 前缀的限制，自动复用上游的模型解析与兼容逻辑。
- **纯 Bearer 头 + 普通 JSON**：API Key 模式下自动将上游压缩的 Gzip 请求体还原为普通 UTF-8 JSON，移除 WorkBuddy 伪装头，仅发送 `Authorization: Bearer <key>`、`Content-Type` 与 `Accept`。
  - 如实测上游端点校验 `User-Agent` 返回 `10085`，可设置环境变量 `WORKBUDDY_KEEP_UA=1` 保留上游 `User-Agent`。
- **不接管额度、签到与语音**：上游对 API Key 模式已跳过额度与签到请求；模型列表中自动移除 `workbuddy-tts` 与 `workbuddy-transcribe`。
- **完整继承上游能力**：工具 Schema 清洗、11128 绕过、推理签名回填、空 `tool_calls` 清理、DSML 修复与推理聚合均原样保留。

## 同步上游与测试

- 本地手动同步上游：
  ```bash
  npm run sync
  ```
- 运行单元测试：
  ```bash
  npm test
  ```
- **GitHub 自动同步**：[`.github/workflows/sync-upstream.yml`](./.github/workflows/sync-upstream.yml) 每日北京时间 05:00（UTC 21:00）自动从 `magpie-community/plugins` 拉取最新上游文件，运行测试通过后自动提交并推送；亦支持在 Actions 页面手动触发。
