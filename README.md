# Bot Soul Studio — Orca Bot 人格创建插件

![Bot Soul Studio Cover](images/cover.png)

**Bot Soul Studio** 是一款专为 [Orca](https://github.com/stablyai/orca) 打造的侧栏插件。它把社区整理的数百个高质量 AI 专家角色系统提示词直接集成到 Orca 中，支持 **EN / ZH 双源切换**、按一级职能分组浏览、Markdown 详情预览，并通过 Orca 原生确认卡片一键创建 Bot、自动将完整人格提示词写入新 Bot 的 `SOUL.md`。

---

## Agent 人格来源（内置双代码库）

插件内置两个开源 Agent 提示词仓库，无需手动填写仓库地址或分支。首次使用时自动浅克隆（`git clone --depth 1`）至 Orca 本地缓存目录，**EN 与 ZH 独立缓存**，切换零重复下载：

| 切换选项 | 代码仓库 | 说明 | 本地缓存子目录 |
| --- | --- | --- | --- |
| **EN**（默认） | [msitarzewski/agency-agents](https://github.com/msitarzewski/agency-agents) | 英文原版角色库，覆盖 Engineering、Design、Marketing、Game Development、Security 等 18 个一级职能分组 | `<ORCA_USER_DATA_PATH>/plugins-data/bot-soul-studio/agency-agents` |
| **ZH** | [jnMetaCode/agency-agents-zh](https://github.com/jnMetaCode/agency-agents-zh) | 中文增强版角色库，覆盖工程开发、企业高管、设计创意、市场营销、人力资源、法务合规、供应链等 22 个一级职能分组，含中文优化与本土场景专家 | `<ORCA_USER_DATA_PATH>/plugins-data/bot-soul-studio/agency-agents-zh` |

> 提示：`<ORCA_USER_DATA_PATH>` 在 macOS 默认为 `~/Library/Application Support/orca`，Windows 为 `%APPDATA%\orca`，Linux 为 `~/.config/orca`。

---

## 安装与启用

### 方式一：通过 Orca 桌面端加载（推荐）
1. 打开 Orca，进入 **Settings → Plugins**，开启插件支持。
2. 点击 **Development folders…**，选择本插件目录（`orca-bot-soul-studio`）。
3. 审查并同意所需权限（`storage:own`、`settings:own`、`notifications:show`、`workspace:write`）后启用 **Bot Soul Studio**。
4. 在 Orca 右侧活动栏点击 **机器人图标** 即可打开插件面板。

### 方式二：通过 Orca CLI 加载
```bash
orca plugin validate .
orca plugin dev watch .
```

> **使用前提**：Orca 官方安全策略要求通过原生确认卡片创建 Bot，因此请确保 Orca 中已开启 Bots 功能，且至少存在 1 个已打开过聊天的已有 Bot 用于接收创建确认卡片。

---

## 使用指南

### Step 1：按一级分组浏览 & 右上角切换 EN / ZH 源

首次打开面板时，插件会自动将默认的 **EN** 源（`msitarzewski/agency-agents`）浅克隆到 Orca 缓存路径：

- **左侧栏**：展示当前仓库的全部一级职能分组及人格数量角标（支持点击左上角 `☰` 折叠侧栏）。
- **右侧卡片区**：展示所选分组下的全部人格简介（Emoji、名称、子分组标签、Vibe 与核心简介），支持顶部搜索框实时过滤。
- **右上角「更新 | EN ▾」组合按钮**：
  - 点击 **`EN ▾` / `ZH ▾`** 下拉菜单，可在 `EN (msitarzewski/agency-agents)` 与 `ZH (jnMetaCode/agency-agents-zh)` 之间一键切换（首次切到 `ZH` 时会自动浅克隆中文仓库）。
  - 点击 **「更新」** 按钮，可随时拉取当前语言源的最新提示词提交。

![步骤一：浏览一级分组与切换 EN / ZH 双源](images/step-1-browse-and-switch.png)

---

### Step 2：查看完整系统提示词详情

点击右侧任意人格简介卡片，即可进入人格详情页：

- 顶部展示角色 Emoji、名称、当前语言源（`EN`/`ZH`）、所属分组与原始文件路径。
- 正文以渲染后的 Markdown 展示完整系统提示词，也可点击右上角 **「查看源码」** 核对原始 Markdown 内容。
- 确认符合需求后，点击右上角 **「创建 Bot」** 按钮。

![步骤二：查看完整 Markdown 提示词详情并点击创建 Bot](images/step-2-persona-detail.png)

---

### Step 3：发送官方确认卡片 & 自动写入完整 `SOUL.md`

点击 **「创建 Bot」** 后会弹出创建配置窗口：

1. **选择接收确认卡片的已有 Bot**：从下拉列表中选择一个已有且激活过聊天的 Orca Bot（若刚新建了 Bot 可点右侧「刷新列表」）。
2. **设置新 Bot 名称与运行 Agent**：默认预填当前人格名称及插件设置中的默认 Agent（如 `Claude Code`、`Codex`、`Gemini`、`Antigravity` 等），也可展开底部面板微调即将写入的 `SOUL.md` 内容。
3. **点击「发送创建卡片」**：插件通过公开的 `orca` CLI（`orca bot create --offer --json`）向该聊天发送一张原生的 **Create bot** 确认卡片，并调用 `orca bot chats open` 自动为你切到对应聊天窗口。
4. **在聊天卡片上点击 `Create bot` 确认**：确认后 1~2 秒内，插件后台轮询 `orca bot list --json` 检测到新 Bot 诞生、校验 `bot.json` 归属，并自动把完整的系统提示词原子写入 `~/.orca/bots/<folder>/SOUL.md`，同时弹出完成通知与「打开新 Bot」快捷入口。

> **兜底选项**：弹窗内同时提供 **「复制 CLI 命令」**（复制可直接运行的 `orca bot create --offer ...` 命令）与 **「导出 SOUL.md」** 按钮，即使本机暂未创建任何已有 Bot 也能直接使用该人格模板。

![步骤三：发送确认卡片并自动写入完整 SOUL.md](images/step-3-create-bot.png)

---

## 插件设置

在 **Settings → Plugins → Bot Soul Studio** 中仅保留一项简洁配置：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `defaultAgent` | `claude` | 创建新 Orca Bot 时默认预选的运行 Agent（支持 `claude`、`codex`、`gemini`、`antigravity`、`opencode`、`cursor`、`copilot`、`grok`、`kimi`、`qwen-code`、`cline`、`pi`）。 |

---

## 开发与测试

插件零外部运行时依赖，无需构建步骤，Orca 原生支持 TypeScript Worker 与现代浏览器 ES Module。

运行单元测试与集成测试：

```bash
npm test
```

---

## 实现说明：为什么采用间接创建与公开 `orca` CLI

Orca 当前版本的 Plugin Host API（v1.10）尚未开放创建 Bot 的接口，且不允许通过插件直接创建 Bot（需由用户在原生确认卡片中亲手确认）。同时，为了完全符合 Orca 社区插件目录审核政策，本插件**不读取任何私有运行时元数据或认证令牌，也不直连私有运行时 socket**：

- 全部 Bot 与 Agent 查询均通过公开的 `orca` CLI（经 `execFile` 无 shell 拼接调用）：
  - `orca bot list --json`：读取本机已有 Bot 列表
  - `orca agent installed --json`：读取已安装且启用的 Agent 列表
  - `orca bot chats --bot <name> --json`：解析目标 Bot 的活跃聊天会话 ID
  - `orca bot create --offer --json`：向指定已有 Bot 的聊天发送原生 **Create bot** 确认卡片
  - `orca bot chats open <chat-id> --bot <name> --focus --json`：聚焦对应聊天窗口
- 由用户在 Orca 界面中亲手点击确认完成创建后，插件后台轮询 `orca bot list --json` 捕获新创建的 Bot，通过本地 `~/.orca/bots/<folder>/bot.json` 校验归属后原子写入完整人格系统提示词 `SOUL.md`。
- 若本机暂无可用已有 Bot，用户可直接在弹窗中点击 **「复制 CLI 命令」** 或 **「导出 SOUL.md」** 使用人格模板。

若未来 Orca 在官方 Plugin Host API 中新增经用户授权的直接创建 Bot 能力，本插件可平滑切回一步直连创建。

