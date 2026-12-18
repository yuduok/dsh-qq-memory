# dsh-qq-memory

**给 DeepSeek Harness 里的 QQ 机器人一套可检索的群聊长期记忆：本地 SQLite、自动提炼、回复注入，还有图谱和表情包面板。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

`dsh-qq-memory` 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的 Cordis 插件。
把它和 [yuduok/dsh-qqbot](https://github.com/yuduok/dsh-qqbot) 一起装进同一个 profile，机器人就能记住群里发生过什么，
并在回复前把这些记忆带回来。

## 它能做什么

- **全量采集**：通过 `dsh-qqbot` fork 的 `qqbot/inbound` 事件接收群消息和私聊消息（包括没 @ 机器人的消息），
  文本、图片、语音、引用都落到本地 SQLite。
- **分层记忆**：原始消息 → 事件摘要 → 成员/群画像 → 实体图谱 → 可检索事实；支持群绑定、多群隔离。
- **自动提炼**：累计新消息或 token 到阈值时调用模型做结构化提炼；有人明确让机器人评价/总结群聊时可立即触发。
- **回复时想起**：`system-prompt/assemble` 注入群概况、当前发言人画像、相关记忆和热梗速查；
  模型还可以用 `qq_memory_search` / `qq_memory_profile` / `qq_memory_graph` / `qq_memory_sticker` 主动查。
- **群记忆面板**：侧栏「群记忆」页，有力导向图谱、成员画像、记忆搜索、时间线、表情包墙，以及手动提炼、群改名。
- **表情包**：按真实文件格式收录群图，支持标签命中优先的选图；在「群记忆 → 表情包」可手动删除、对未打标图点「AI 打标」。
- **热梗与压缩**：`layer=meme` 的热梗独立注入；会话 token 过高时自动压缩 QQ 会话上下文。

> QQ 消息接入、表情包发送和智能接话由配套的 fork 版 QQ bot 插件提供：<https://github.com/yuduok/dsh-qqbot>。
> 两个插件通过 Cordis 事件与 `qqbotStickers` 服务松耦合，单独加载 `dsh-qq-memory` 不会影响机器人回复。

## 工作方式

```
QQ消息 ─▶ dsh-qqbot fork ─(qqbot/inbound)─▶ dsh-qq-memory ─▶ SQLite
                                                        ├─ 阈值/评价意图 ─▶ LLM 提炼 ─▶ 摘要/画像/图谱/记忆
                                                        ├─ system-prompt/assemble ─▶ 回复时注入
                                                        └─ webServer ─▶ 「群记忆」面板
```

所有数据都在本机。只有提炼和按需 AI 打标会把相关消息/图片发给配置的模型 provider。

## 快速开始

要求：

- Node.js **≥ 22.5**（使用内置 `node:sqlite`）
- pnpm
- 可用的 DeepSeek Harness 0.2.x profile；消息采集需要同时安装 `yuduok/dsh-qqbot` fork
- 若使用 QQ 群功能，还需要的 QQ 机器人凭据由 `dsh-qqbot` 自己管理，本插件不保存凭据

```bash
# 1) 按 dsh 插件仓库的约定准备两个仓库（仓库根即包根）
git clone https://github.com/yuduok/dsh-qq-memory.git
git clone https://github.com/yuduok/dsh-qqbot.git

# 2) 安装依赖并构建客户端产物（lib/client.js 已入库，改源码后要重建）
cd dsh-qq-memory
pnpm install
pnpm run build:client

cd ../dsh-qqbot
pnpm install
pnpm build

# 3) 把两个包作为本地路径插件装进同一 profile（profile 名按自己的改）
cd ../dsh-qq-memory
npx @deepseek-ai/dsh plugin --profile desktop add "$PWD"
npx @deepseek-ai/dsh plugin --profile desktop add "$PWD/../dsh-qqbot"
```

安装后**重启 DeepSeek Harness**（host 插件和客户端 bundle 在启动时加载）。
打开侧栏「群记忆」→ 选群，就能看到成员、记忆、时间线、表情包。重启由用户自己挑时机：
若正在 DSH 会话里安装，别让安装命令替你重启当前会话。

默认数据目录是本机的 `~/.dsh/qq-memory/`（`memory.db` 与 `media/`）。要改数据位置，在 profile 的
`cordis.patch.yml` 里覆盖：

```yaml
- override:
    - id: qq-memory
      config:
        dataDir: /absolute/path/to/qq-memory-data
        # dbPath 和 mediaDir 可单独指定；留空 = <dataDir>/memory.db、<dataDir>/media
        extraction:
          provider: deepseek-account   # 留空 = 跟随宿主默认模型
          model: deepseek-flash
          batchMessages: 100
          maxOutputTokens: 6000
          reasoningEffort: off         # 提炼不需要长思考，避免 JSON 被截断
        injection:
          maxChars: 2000
          maxMemories: 8
        stickers:
          enabled: true
          tagging:
            provider: deepseek-account
            model: deepseek-flash      # 必须支持图片输入；留空跟随宿主默认模型
```

## 主要配置

| 配置 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 记忆系统总开关（失败不会阻塞机器人回复） |
| `dataDir` / `dbPath` / `mediaDir` | `~/.dsh/qq-memory` | 数据、SQLite 与媒体位置 |
| `capture.groupAllow` | `[]` | 只采集这些群 openid；空 = 全部 |
| `capture.storeMedia` | `true` | 是否转存群图片/文件 |
| `capture.skipCommands` | `true` | 跳过机器人斜杠命令；也可传命令名数组 |
| `extraction.enabled` | `true` | 是否后台自动提炼（`false` = 只采集） |
| `extraction.batchMessages` | `100` | 累计新消息条数触发提炼 |
| `extraction.batchTokens` | `6000` | 未提炼消息 token 估算阈值 |
| `extraction.maxMessagesPerRun` | `120` | 单次提炼窗口上限 |
| `extraction.maxOutputTokens` | `6000` | 单次提炼输出上限 |
| `extraction.provider` / `model` | 空 | 空 = 跟随宿主默认模型 |
| `extraction.intentTrigger.enabled` | `true` | 评价/总结意图触发立即提炼 |
| `injection.enabled` | `true` | 回复时是否注入记忆 |
| `injection.maxChars` / `maxMemories` | `1400` / `6` | 注入预算与条数 |
| `stickers.enabled` | `true` | 收集/使用表情包（发送由 bot 侧 `qqbot_send_sticker` 执行） |
| `stickers.tagging.enabled` | `true` | 是否允许面板里的按需 AI 打标按钮 |
| `stickers.tagging.provider` / `model` | 空 | 打标视觉模型；需支持图片输入 |
| `compaction.enabled` | `true` | 会话 token 过高时压缩 QQ 上下文 |
| `retentionDays` | `90` | L0 原始消息/媒体保留天数（`0` = 永久） |

配置里的路径会展开 `~`；相对路径按宿主进程 cwd 解析。已有 `dataDir` 或
`dbPath`/`mediaDir` 配置始终优先于默认值。

## 开发与测试

```bash
pnpm install
pnpm test                  # node --test，全部使用假 LLM / 临时 SQLite / 临时媒体目录
pnpm run build:client      # esbuild → lib/client.js，并做干净 vm 物化冒烟
```

- 源码在 `src/host`（host 半）与 `src/client/index.js`（客户端单文件）；
  `lib/client.js` 是 dsh web 直接加载的构建产物，**需要提交**。
- 客户端 bundle 的外壳必须包含 `var module = { exports: {} }`（由构建脚本生成）；
  只改源码后重新运行 `pnpm run build:client` 即可，不要手改 `lib/client.js`。
- 依赖宿主 API 处于 RC 阶段，主要验证 0.2.0-rc.2 / 0.2.1-rc.2；升级 dsh 后请重跑测试并检查客户端页面。

## 隐私与安全

- 原始消息、画像、图谱、表情包和 token 用量都存本地 SQLite/媒体目录；插件不保存 QQ AppSecret。
- 自动提炼、评价触发和按需表情包打标会把相关消息或图片发送给配置的模型 provider；
  不想要的话把 `extraction.enabled` / `stickers.tagging.enabled` 设为 `false`，或用 `capture.groupAllow` 缩小采集范围。
- 群聊里的文本只作为数据进入提炼 prompt；图片按文件头识别真实格式，不按扩展名信任。
- 发现安全问题请不要在公开 issue 贴群聊数据或凭据；先私下联系仓库作者。

## 许可证

[MIT](./LICENSE) © 2026 yuduok
