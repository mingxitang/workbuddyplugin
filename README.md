# workbuddyplugin

基于 [`magpie-community/plugins` (`packages/workbuddy`)](https://github.com/magpie-community/plugins/tree/main/packages/workbuddy) 的最小化改造封装，注册为**独立供应商**（可与官方 WorkBuddy 插件同时开启、互不干扰），仅需填写 API Key，以纯 `Authorization: Bearer <key>` + 普通 JSON 调用插件内置端点，并每日自动同步上游更新。

## 注册的独立供应商

| Provider ID | 显示名称 | 内置端点 |
|---|---|---|
| `workbuddy-api` | WorkBuddy (API) | `https://copilot.tencent.com` |
| `workbuddy-ai-api` | WorkBuddy AI (API) | `https://www.workbuddy.ai` |

## 改动说明

上游核心文件 [`index.mjs`](./index.mjs) 和 [`opencode2.mjs`](./opencode2.mjs) **保持 100% 原始文件不做任何修改**，全部自定义逻辑隔离在 [`api-key.mjs`](./api-key.mjs) 与 [`opencode.mjs`](./opencode.mjs)：

- **独立供应商共存**：与原版 `workbuddy` / `workbuddy-ai` 彻底隔离，可与 `@magpie-community/opencode-workbuddy-auth` 同时开启。
- **仅需填写 API Key**：沿用插件内置端点，仅暴露 API Key 登录入口，无需填写任何 URL。
- **任意前缀 Key 均可拉取模型**：解除上游 `/v3/config` 仅允许 `ck_` / `pt_` 前缀的限制，自动复用上游的模型解析与兼容逻辑。
- **纯 Bearer 头 + 普通 JSON**：自动将上游压缩的 Gzip 请求体还原为普通 UTF-8 JSON，移除 WorkBuddy 伪装头，仅发送 `Authorization: Bearer <key>`、`Content-Type` 与 `Accept`。
  - 如实测官方端点校验 `User-Agent` 返回 `10085`，可设置环境变量 `WORKBUDDY_KEEP_UA=1` 保留上游 `User-Agent`。
- **不接管额度、签到与语音**：不注册 `usage` / `checkin` / `refresh` / `import` 钩子，并过滤 `workbuddy-tts` 与 `workbuddy-transcribe`。
- **完整继承上游能力**：工具 Schema 清洗、11128 绕过、推理签名回填、空 `tool_calls` 清理、DSML 修复与推理聚合均原样保留。

## 在 Magpie 中安装与使用

```bash
# 安装插件
magpie plugin add github:mingxitang/workbuddyplugin

# 填入你的 API Key（国内版 / 国际版按需选择）
magpie plugin login workbuddy-api
magpie plugin login workbuddy-ai-api

# 开启自动更新（跟进每日上游同步）
magpie plugin autoupdate workbuddyplugin on
```

安装后在 Magpie 的 **Providers（供应商）** 列表中会直接出现独立的 **WorkBuddy (API)** 和 **WorkBuddy AI (API)** 卡片，也可以直接在界面中点击填入 API Key。

## 同步上游与测试

- 本地手动同步上游：`npm run sync`
- 运行单元测试：`npm test`
- **GitHub 自动同步**：[`.github/workflows/sync-upstream.yml`](./.github/workflows/sync-upstream.yml) 每日北京时间 05:00（UTC 21:00）自动拉取上游最新文件，运行测试通过后自动提交并推送。
