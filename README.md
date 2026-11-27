# Antigravity for Prism Hub

Connect a Prism Hub conversation on mobile or glasses to Antigravity Desktop. The plugin speaks PluginBridge v4 to Hub and ACP to a local `agy` process. Desktop and Hub share the same Antigravity session ID and app data directory.

## 工作原理 · Architecture

Hub 通过标准输入输出向 `index.js` 发送逐行 JSON。适配器启动 `agy acp --stdio --gemini-dir .gemini --app-data-dir antigravity`，以 `agy acp session/list` 作为主会话目录真理源（自动过滤旁支会话），并开启 `can_plugin_wide_watch: true` 监听目录变更自动向 Hub 推送 `desktop.session.directory.reconciled`。

在 Antigravity 桌面端启用随仓附带的 Companion Sidecar（`companion/antigravity-sidecar/`）后，已有会话的文本发送优先经本机私有 Unix Socket 转发给 Antigravity 官方 `agentapi send-message`，直接送入运行中的桌面端内存会话实现热刷新与零 `step_index` 冲突；桌面端离线或跨项目时自动回退至 `agy acp`。

提交提示后，Hub 先收到回执，再通过 `waitForRun` 等待最终结果。相同的 `prism_message_id` 可以重取已保存的回执。可见性证据优先来自 transcript。订阅建立时会重放当前审批，并对桌面状态快照做语义去重。

桌面端反向同步读取 `~/.gemini/antigravity/brain/<sessionId>/.system_generated/logs/transcript.jsonl`。插件按完整行生成对话轮次，截断字段从同目录的 `transcript_full.jsonl` 补全，自动剥离 `<USER_REQUEST>`/`<ADDITIONAL_METADATA>` 封套、识别 Companion Sidecar 投递的用户消息、防止 `step_index` 撞号覆盖并控制单轮步骤与字节预算。实时历史先返回最近一页和 `page_end`，随后追加新轮次或替换已变化的轮次。初次读取时若文件尚不存在，插件通过 ACP 的 `session/load` 获取回放。

## 本地安装 · Local installation

1. 在运行 Prism Hub 的机器上安装 Node.js 22.x 和带有 ACP 的 Antigravity CLI，完成 Antigravity 登录。可用 `agy acp --help` 检查 CLI 入口。
2. 在本仓库根目录运行 `npm ci --omit=dev` 和 `npm run validate-manifest`。保留该目录中的源码、`node_modules` 和 `pluginbridge-plugin.yaml`。
3. 在支持 PluginBridge v4 的 Prism Hub 中从本地目录安装插件，选择上述仓库根目录，启用 `antigravity`。Hub 根据清单用 Node 启动 `index.js`。
4. 在 Hub 的 Antigravity 会话列表中选择一个桌面会话即可继续对话，也可以打开草稿发送首条消息。

## 配置 · Configuration

在 Hub 配置的 `bridge.plugins.antigravity.env` 中填入字符串值，保存后重启插件进程。以下示例使用桌面端默认的数据目录，并保留逐次审批。

```json
{
  "bridge": {
    "plugins": {
      "antigravity": {
        "env": {
          "PRISM_ANTIGRAVITY_APP_DATA_DIR": "antigravity",
          "PRISM_ANTIGRAVITY_SKIP_PERMISSIONS": "0"
        }
      }
    }
  }
}
```

| 变量 | 用途与默认值 |
| --- | --- |
| `PRISM_ANTIGRAVITY_BIN` | 指定 `agy` 可执行文件。默认优先使用 `~/.local/bin/agy`，其次从 `PATH` 解析。 |
| `PRISM_ANTIGRAVITY_GEMINI_DIR` | Gemini 根目录，默认为用户主目录下的 `.gemini`。也可使用绝对路径。 |
| `PRISM_ANTIGRAVITY_APP_DATA_DIR` | 同时用于 ACP 启动参数和 transcript 路径，默认为 `antigravity`。请与目标 Desktop 配置一致。 |
| `PRISM_ANTIGRAVITY_SKIP_PERMISSIONS` | 默认为 `0`。`PRISM_ANTIGRAVITY_SKIP_PERMISSIONS=1` 会传入 `--dangerously-skip-permissions`，让原生 CLI 跳过权限提示。 |
| `PRISM_ANTIGRAVITY_SANDBOX` | 设为 `1` 会向 CLI 传入 `--sandbox`，默认关闭。 |
| `PRISM_ANTIGRAVITY_DEFAULT_CWD` | 新会话的默认工作目录，默认使用用户主目录。 |
| `PRISM_ANTIGRAVITY_STATE_DIR` | 保存去重记录。默认使用系统临时目录中的 `prism-plugin-antigravity`。需要长期保留回执时，请指定持久目录。 |
| `PRISM_ANTIGRAVITY_REQUEST_TIMEOUT_MS` | 初始化、列举及加载请求的超时，默认 30000 毫秒。 |
| `PRISM_ANTIGRAVITY_VISIBILITY_TIMEOUT_MS` | 提交后等待 transcript 的时间上限，默认 12000 毫秒。回执路径最多等 250 毫秒。 |

## 开发 · Development

```sh
npm ci
npm test
npm run validate-manifest
npm run probe
```

The tests run the SDK and a mock ACP agent as separate stdio processes. The probe uses the configured local CLI. It initializes ACP, discovers the runtime, lists sessions and reads up to two turns from the first session. Its JSON output contains capability metadata and counts. Use `npm run probe -- --no-history` to skip history.

## MVP 与 v1.1 展望

当前支持单会话文本消息、历史和实时同步、审批、取消与运行状态。只有已订阅的会话会推送桌面变更。草稿控件为空，重命名、置顶、归档、删除和托管终端均未实现。运行句柄保存在当前进程中，消息回执保存在磁盘的有界去重记录中。

v1.1 的候选工作包括通过原生 ACP 暴露模型与权限设置、传递附件元数据，以及在 ACP 提供相应操作后支持会话管理。当前可用能力以清单和 `adapter.probe` 为准。
