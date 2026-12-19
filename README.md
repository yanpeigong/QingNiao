# 飞书 Codex Bridge 私人版

在机器人私聊里发 **项目**，或从 **Pin** 打开「Codex 项目面板」。选项目，点会话标题，原卡片就显示历史。在**卡片内的输入框**写消息，点**发送**。需要换服务器时先选主机。只有配置中的唯一账号能操作。

- **卡片内聊天**时，问题、进度和答复都在原卡片中更新。点「换会话」就会替换卡片内容，切回后仍可查看原对话。卡片每次可输入 1000 字，输入 `/status` 可检查连接，不会启动任务。浏览旧页或全文时，点「回到最新」恢复输入。
- 飞书底部的普通输入框仍然可用。这里发出的文字、附件和对应的机器人回复会留在私聊时间线里。旧消息不会被自动撤回。需要授权时，审批卡片仍单独显示。
- **换会话**可回到当前项目的列表。也可以发「会话」。每页 5 个标题，点「新会话」再发送第一条需求即可开始。选择新项目或点「换会话」后，机器人会等你选定会话，避免消息投到之前的项目。服务器若标为只读，可阅读并同步，不能执行任务。
- **管理项目群**时，在私聊中发「项目群」调出独立的管理面板。选择项目后，可打开已有群或确认创建新的私人群。已有话题可以照常使用。
- **在话题中工作**时，每个话题对应一个 Codex 会话。点「回复话题」后发送需求，或在群里直接新建话题。首次发送需求才会创建新的 Codex 会话。机器人每次核对群主、成员数量、邀请和分享权限。不要添加其他人或机器人。服务器项目只接收文字。
- **完整对话**可从私聊或工作话题内发「历史」打开，也可在「查看会话」中点「查看详情」预览。「继续此会话」将历史发到原工作话题或当前私聊。每页最多 10 轮，由新到早。「更早对话」「较新对话」翻页，「展开全文」分段阅读长回复和代码。本地归档通过 `/archived` 只读浏览。
- **自动同步**在继续会话或新会话首轮成功后开启。每次读取完成约 5 秒后再检查，只更新有变化的原卡片。阅读旧页或全文时保留位置。预览默认不自动同步，可点「开启同步」。点「暂停同步」或发 `/history stop` 暂停。服务重启后请重新发「历史」。历史卡仅显示保留的用户文字和可见助手回复，图片和音频使用占位文字。卡片会经飞书传输并可能保留，不要把其他人加入项目群。
- **只读预览**可浏览服务器目录和会话标题。在线且已授权的服务器可点「查看历史会话」进入只读目录。仅读取当前账号的项目会话，不启动任务。执行沙箱不可用时仍可尝试只读查询。面板及预览卡片约每 15 秒检查一次，默认持续 10 分钟。离线时可显示最近一次的标题缓存。只有经过授权并且能访问远端 Codex 的项目才能执行任务。
- **任务和审批**在当前私聊或对应的话题内处理。用 `/status`、`/tasks` 或 `/sync` 查看状态，`/sync auto` 自动刷新，`/sync stop` 停止刷新，`/stop` 请求中断运行中的任务。可发 `! 补充要求` 调整当前任务。核对命令、主机和路径后再确认审批。
- **切换与恢复**会校验主机、目录和会话。切换主机、回到只读或重启服务会撤销私聊的远程执行授权。重新打开项目并点会话标题即可继续。项目群独立绑定，重新进入话题即可继续。断线后先核对真实进度，机器人不会自动重发或在本地代跑。

## 本地开发与恢复

推荐 Node.js 24、pnpm 10 和 Python 3。运行 `pnpm install --frozen-lockfile` 和 `pnpm check`。测试使用临时目录与虚拟主机，无需个人配置、真实密钥或飞书账号。

首次在新目录运行服务前，请从本地安全备份恢复安装目录下的 `.tools/`。私人清单从安装路径加载，构建时不会打包到产物中。各文件要限制为本人可读写。

| 私人文件 | 结构与作用 |
| --- | --- |
| `project-roots.json` | 21 个本地真实绝对目录与名称的映射，顺序须与原配置一致 |
| `remote-hosts.json` | 数组，每项含 `host` 和 `hostId`，分别对应本机 SSH 别名与 Codex 桌面连接标识 |
| `remote-projects.json` | 远程执行白名单兼启动备用清单。新增目录只能浏览，手工核对后才能添加到此文件并重启服务。每项含 `host`、`root`、`label`、`git` |
| `remote-cache-*.json` | 按项目隔离的会话标题缓存，由服务生成，可不恢复 |

原飞书账号、密钥与群绑定由 Mac 上的独立应用数据目录保存。不要把配置、标题缓存、飞书令牌或 SSH 凭据提交到仓库。缺少授权清单时，私人服务拒绝启动。

远程项目来自 Mac 上的 `~/.codex/.codex-global-state.sqlite`，只同步白名单内的已登记主机。SSH 使用批处理模式和严格的主机密钥校验。远端需已有 Python 3、SQLite 和 Codex 的 `state_5.sqlite`。标题预览按本机唯一账号和完整目录过滤。远程执行还需用相同账号及工作区登录远端 Codex，支持 stdio app-server 和受限的 Linux 沙箱。每次任务使用独立的 SSH 进程，核对真实目录、批准人、写入范围及网络限制。无需安装常驻服务。更换 Codex 版本后需重新验证兼容性。

## 上游说明

本仓库基于 [lengjingxu/feishu-codex-bridge](https://github.com/lengjingxu/feishu-codex-bridge) 的 `3efac22` 版本，保留 [MIT 许可](LICENSE)。下方是上游使用说明，涉及通用安装、权限和命令时请以本页顶部的私人版约束为准。

[![CI](https://github.com/lengjingxu/feishu-codex-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/lengjingxu/feishu-codex-bridge/actions/workflows/ci.yml)
[![CodeQL](https://github.com/lengjingxu/feishu-codex-bridge/actions/workflows/codeql.yml/badge.svg)](https://github.com/lengjingxu/feishu-codex-bridge/actions/workflows/codeql.yml)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[项目介绍](https://lengjingxu.github.io/feishu-codex-bridge/) · [English](README.en.md) · [Agent 自动安装](AGENT_INSTALL.md) · [安全政策](SECURITY.md) · [参与贡献](CONTRIBUTING.md)

**在飞书里远程继续本机 Codex：一个项目一个群，一个会话一个话题。**

用手机或飞书桌面端查看实时执行进度、批准工具调用、补充输入、停止任务和继续追问。Bridge 通过飞书/Lark 长连接在本机调用 Codex `app-server`，不需要公网 Webhook，也不会暴露本机端口。

> 代码、凭据和 Codex 会话仍保存在你的设备上。飞书只承担交互界面的角色。

## 为什么使用它

| 能力 | 带来的体验 |
| --- | --- |
| 飞书原生话题映射 Codex Session | 多个项目和任务互不串线，历史会话可以继续 |
| 实时状态卡与自动同步 | 离开电脑也能看到工具进度和最终结果 |
| 审批与用户输入卡片 | Codex 需要确认时，直接在飞书处理 |
| 本地主动长连接 | 不搭公网服务器、不配置 Webhook、不开放入站端口 |
| 访问控制与加密密钥库 | 限定用户、群聊、管理员和可见项目目录 |
| Codex + OMP 双后端 | 新项目使用 Codex，已有 Oh My Pi 工作流继续运行 |

## 一分钟看懂

```mermaid
sequenceDiagram
    participant U as 飞书用户
    participant B as Feishu Codex Bridge
    participant C as 本机 Codex
    U->>B: 在项目群中新建话题并发送需求
    B->>C: 创建或恢复 Codex Session
    C-->>B: 流式回复、工具进度、审批请求
    B-->>U: 更新同一张飞书状态卡
    U->>B: 批准、补充输入或停止
    B->>C: 继续原 Session
```

适合这些场景：

- 通勤途中查看本机编码任务进度；
- 在飞书里批准命令、补充需求或随时停止任务；
- 用不同话题并行管理多个 Codex 会话；
- 从手机恢复电脑上的历史会话继续工作；
- 在不暴露开发机端口的前提下远程使用本机 Agent。

## 快速开始

需要 Node.js 22.13+、pnpm 和已登录的本机 Codex。飞书或 Lark 自建应用可由 CLI
通过官方确认页自动创建，不需要手工复制 App Secret。

```bash
git clone https://github.com/lengjingxu/feishu-codex-bridge.git
cd feishu-codex-bridge
pnpm install
pnpm build
node bin/feishu-omp-bridge.mjs setup
node bin/feishu-omp-bridge.mjs start
```

`setup` 会展示飞书官方二维码和确认链接。扫码后，应用名称、机器人能力、Bridge 所需
权限、事件订阅和卡片回调会自动预填；用户确认后，App Secret 直接进入本机加密密钥库，
不会显示在终端，也不会写入项目目录。

首次直接运行 `run` 时如果没有配置，也会自动进入同一个创建流程。已有安装再次运行
`setup`，会为当前应用增量补齐权限；要创建全新应用可运行 `setup --new-app`。

管理员仍需在确认页检查并批准权限、发布应用版本，并设置正确的可用范围。Bridge 使用
飞书长连接，不需要配置公网 Webhook。

> `feishu-omp-bridge` 是为兼容已有安装保留的 CLI 名称；同时提供 `feishu-codex-bridge` 命令别名。

## 使用体验

```text
私聊机器人
  → 选择项目
  → 自动创建项目话题群
  → 直接新建飞书话题，自动创建 Codex 会话
  → 或选择历史会话并恢复到话题
  → 在话题中直接用中文继续 Codex
```

- 一个本地项目目录对应一个飞书项目群。
- 一个 Codex 会话对应一个飞书话题。
- 项目不要求是 Git 仓库。
- 项目按最近一次未归档 Codex 会话的活动时间排序。
- 会话列表只显示当前项目目录下未归档的会话。
- 用户不需要接触 `chat_id`、`topic_id` 或 Codex thread ID。
- 项目话题内直接发送消息即可，不需要 `@机器人` 或英文命令。
- 话题卡片支持手动刷新 Codex 进度，也支持用户主动开启自动同步。

## 核心能力

- 飞书中国版与 Lark 应用长连接
- 中文欢迎卡、项目卡、会话卡和状态卡
- 从 Codex 历史会话发现本地项目
- 搜索、恢复、新建、分支、归档和撤销归档 Codex 会话
- 话题与 Codex Session 的持久化映射
- 可持续更新的进度卡、故障后普通消息降级、停止任务和继续追问
- 长任务每 8 分钟自动换卡，卡片更新失败时自动降级为普通消息
- 多问题用户输入卡片，以及本次允许、本会话允许、拒绝和取消审批
- 上下文用量告警与一键压缩
- 完成态验收证据卡与一键代码审查
- 飞书事件去重与重启后映射恢复
- macOS、Linux 和 Windows 后台服务
- OMP RPC 兼容模式

## 架构

```text
飞书用户
   │
   │ 应用长连接
   ▼
Feishu Codex Bridge
   │
   ├── Codex app-server（stdio）
   │      └── 本机项目、会话和工具
   │
   └── OMP RPC（可选）
```

Codex 模式的映射关系：

```text
project_key                  → chat_id
chat_id + topic_id           → codex_thread_id
本地项目目录                  → 飞书项目群
Codex Session                → 飞书话题
```

映射只保存在本机，不会展示给普通用户。

## 启用 Codex 项目模式

首次启动完成后，编辑本机文件 `~/.feishu-omp-bridge/config.json`，在 `preferences` 中启用 Codex：

```json
{
  "preferences": {
    "agentBackend": "codex",
    "enforceProjectRootSandbox": true,
    "enableFeishuAssistantProject": true,
    "projectRoots": [
      "/Users/you/projects",
      "/Users/you/work"
    ]
  }
}
```

`projectRoots` 是允许在飞书项目卡中展示的额外目录。Bridge 还会从未归档的 Codex 历史会话中发现项目目录。
Codex 模式还会默认创建并置顶一个 **Feishu Assistant** 专用项目，目录为
`~/.feishu-omp-bridge/projects/feishu-assistant/`。这个目录是普通 Codex Project：项目级
`AGENTS.md` 只定义助理职责，聊天、文档、知识库、任务等操作仍由 Codex 选择本机已安装的
`lark-*` Skills 和 `lark-cli` 完成。设置 `enableFeishuAssistantProject: false` 可隐藏这个内置项目。

Bridge 不实现另一套飞书能力与审批层。每一轮只把当前 `chat`、`topic`、`message`、`sender`
和项目绑定作为 app-server `additionalContext` 交给 Codex；用户正文仍保持为干净的 user prompt，
工具权限、命令执行和写操作审批继续由 Codex 管理。旧版 app-server 如果不支持
`additionalContext`，Bridge 会记录兼容告警并自动降级为不带结构化来源的正常执行。

路由优先级如下：已绑定项目群始终进入对应本地项目；绑定到 Feishu Assistant 的项目群进入
该专用项目；未绑定项目的机器人私聊、普通群中的明确 `@机器人` 请求、云文档中的
`@机器人` 评论，默认也使用 Feishu Assistant 的 cwd 和 Codex 会话历史。项目群顶层消息仍只
展示工作台，只有进入话题后才会创建或恢复实际 Codex 会话。

Codex 模式默认只允许 `/cd` 切换到 `projectRoots` 内的真实路径，并会检查符号链接是否越界。
如需兼容旧的自由切换行为，可显式设置 `enforceProjectRootSandbox` 为 `false`，但不建议在远程使用场景中关闭。
Bridge 默认不会把 `chat_id`、`sender_id`、`thread_id` 拼进可见 prompt。Codex 通过上述
`additionalContext` 接收来源；兼容 OMP 时，只有明确设置 `includeRoutingIdsInPrompt` 为 `true`
才会把这些路由标识恢复到 OMP prompt。

推荐先用启动向导生成完整配置，再只修改 `preferences`。不要把真实配置复制到仓库。

### 使用设备上的 Codex 配置

Bridge 默认不会设置模型、代理、provider 或 service tier，而是让 Codex app-server 使用本机登录状态和配置。

macOS 上，未显式配置二进制时会优先使用 ChatGPT 桌面应用自带的 Codex runtime，避免系统 PATH 中的旧 CLI 无法解析桌面端模型缓存：

```text
/Applications/ChatGPT.app/Contents/Resources/codex
```

临时指定其他 runtime：

```bash
CODEX_CLI_PATH=/path/to/codex node bin/feishu-omp-bridge.mjs run
```

持久指定：

```json
{
  "preferences": {
    "codexAppServerBinary": "/path/to/codex"
  }
}
```

优先级为：

```text
codexAppServerBinary
  → CODEX_CLI_PATH
  → ChatGPT 桌面端 Codex（macOS）
  → PATH 中的 codex
```

## 在飞书中使用

### 1. 选择项目

私聊机器人，发送“项目”“我的项目”“选择项目”或“开始”。也可以直接点击欢迎卡片。

选择目录后，Bridge 会创建名为 `Codex · 项目名` 的私有话题群，并邀请当前操作者和机器人。

### 2. 开始新会话

进入项目群，直接点击飞书原生的“新建话题”，发送第一条需求。

Bridge 会自动创建一个 Codex Session，把首条话题内容作为第一条需求，并保存话题与 Session 的绑定。无需关键词，也不需要先点击机器人卡片。

需要恢复历史对话时，点击“查看会话”，选择原会话后，Bridge 会为它创建对应话题。

### 3. 直接对话

在已连接的话题中直接输入需求。Codex 的回复、工具进度和确认请求都会回到同一话题。

任务执行中，以 `!` 开头发送补充要求，可把它加入当前执行；Bridge 会明确回复是否接收成功。任务结束后，完成卡会汇总代码改动、测试/工具执行与上下文用量，并提供“审查当前改动”“从这里创建分支会话”等操作。上下文使用率达到 70% 时会显示压缩提示。

话题欢迎卡和任务完成卡都提供“刷新进度”；也可以直接发送“刷新进度”或 `/sync`。自动同步每 5 秒读取一次已持久化的会话状态，只更新同一张飞书卡片，不会连续发送新消息，也不会重新执行 Codex 任务。自动同步只在当前 Bridge 进程内有效，重启后默认关闭。

发送“任务”或 `/tasks` 可查看最近任务；任务卡只保留项目、状态、当前阶段和验收摘要。发送 `/preset` 可选择“审查当前改动”“运行相关测试”或“发布前检查”，模板会在当前 Codex 话题中发起新任务。

会话列表支持按标题关键词搜索；归档后的结果卡可直接撤销归档。分支会话通过 Codex `thread/fork` 复制历史，并自动创建一个新的飞书话题，原话题绑定保持不变。

私聊和项目群工作台仍兼容以下中文入口：

| 输入 | 作用 |
| --- | --- |
| 项目、我的项目、选择项目、开始 | 打开项目列表 |
| 会话、查看会话 | 打开会话列表 |
| 任务、查看任务 | 查看最近任务和关键状态 |
| `/preset` | 选择审查、测试或发布前检查模板 |
| 新建、新建会话 | 兼容入口：新建 Codex 会话 |
| 状态、当前状态 | 查看状态 |
| 停止、停止任务 | 中断当前任务 |
| 帮助、怎么用 | 打开帮助卡片 |

项目群中的每个飞书话题都是一个独立 Codex 会话。话题内的普通中文消息全部发送给 Codex；只有显式 `/` 命令才由 Bridge 处理。

## OMP 模式

不设置 `agentBackend` 时默认使用 OMP。也可以显式配置：

```json
{
  "preferences": {
    "agentBackend": "omp",
    "ompBinary": "omp",
    "ompSessionDir": "~/.feishu-omp-bridge/omp-sessions"
  }
}
```

OMP 模式保留群聊、话题、流式卡片、工具调用、审批和 host tools 能力。

## 运行管理

```bash
node bin/feishu-omp-bridge.mjs run       # 前台运行
node bin/feishu-omp-bridge.mjs start     # 注册并启动后台服务
node bin/feishu-omp-bridge.mjs status    # 查看后台状态和日志
node bin/feishu-omp-bridge.mjs restart   # 重启后台服务
node bin/feishu-omp-bridge.mjs stop      # 停止后台服务
node bin/feishu-omp-bridge.mjs ps        # 查看 Bridge 进程
node bin/feishu-omp-bridge.mjs --help    # 查看全部命令
```

后台服务使用 macOS `launchd`、Linux `systemd user` 或 Windows 任务计划程序。

英文斜杠命令仍然兼容，但不是主要入口。

## 本机数据

Bridge 的运行数据默认位于 `~/.feishu-omp-bridge/`：

| 文件或目录 | 用途 |
| --- | --- |
| `config.json` | 应用配置和 SecretRef |
| `secrets.enc` | 加密后的 App Secret |
| `sessions.json` | 飞书范围到 Agent Session 的映射 |
| `project-bindings.json` | 项目群、话题和 Codex Session 的映射 |
| `tasks.json` | 最近任务的本地状态、阶段和验收摘要；不保存完整用户 prompt |
| `projects/feishu-assistant/` | Feishu Assistant 专用 Codex Project 与项目级说明 |
| `logs/` | 结构化运行日志 |
| `media/` | 飞书附件缓存 |

Codex 原始会话仍由 Codex 管理，通常位于 `~/.codex/sessions/`。

飞书消息通过 app-server 写入 Codex Session 后可以继续执行，但已经打开的 Codex 桌面窗口不一定实时刷新外部写入的轮次；重新打开对应任务即可查看。

Bridge 创建新会话时会写入桌面兼容的 thread 来源、稳定的飞书消息 ID 和干净的用户可见标题。若桌面端侧栏仍未显示，请在 Chats 过滤器中选择按时间排序，或重启桌面端。Bridge 不会直接修改 Codex 的 SQLite 数据库或桌面端私有缓存。

## 访问控制

默认私聊不需要 `@机器人`。普通非项目群默认需要 `@机器人`，可通过以下配置关闭：

```json
{
  "preferences": {
    "requireMentionInGroup": false
  }
}
```

生产环境建议配置：

```json
{
  "preferences": {
    "access": {
      "allowedUsers": ["ou_xxx"],
      "allowedChats": ["oc_xxx"],
      "admins": ["ou_xxx"],
      "projectUsers": {
        "local::/Users/you/code/example": ["ou_xxx"]
      }
    }
  }
}
```

- `allowedUsers`：允许操作机器人的用户。
- `allowedChats`：允许使用机器人的普通群聊。
- `admins`：允许执行配置、重启等管理操作的用户。
- `projectUsers`：按项目限制可操作的用户；键使用项目列表里的稳定 `projectKey`。未配置的项目沿用全局用户权限，显式配置在 `admins` 中的管理员始终可访问。

## 安全边界

- 不要提交 `~/.feishu-omp-bridge/` 下的任何运行数据。
- 不要提交 `.env`、日志、JSONL 会话、证书或本机路径清单。
- 不要在 Issue、PR 或截图中公开 App Secret、open_id、chat_id、topic_id 或 Codex thread ID。
- 只开放必要的 `projectRoots`，不要把整个用户目录暴露给机器人。
- 该工具允许飞书用户驱动本机 Agent；务必配置访问控制并限制应用可用范围。
- 如果凭据曾被提交，立即在飞书开放平台重置 App Secret，并清理 Git 历史。

## 故障排查

### 私聊“项目”没有立即回复

检查 Bridge 日志是否收到该消息。项目排序应通过一次 Codex `thread/list` 完成；不要使用旧版本逐项目查询会话。

### 项目或会话没有显示

- 项目目录必须存在且 Bridge 有读取权限。
- 会话必须未归档。
- 会话的 `cwd` 必须与项目目录一致。
- 项目不要求是 Git 仓库。

### 话题中没有回复

- 确认消息发在已连接的话题内，而不是项目群顶层。
- 确认话题欢迎卡显示了正确项目与会话。
- 使用 `status` 或日志确认 Bridge 长连接仍在线。

### 模型、provider 或 service tier 报错

不要在 Bridge 中复制 Codex 的模型或代理配置。先确认设备上的 Codex 可以正常工作，再检查 Bridge 实际使用的 Codex binary：

```bash
which -a codex
codex --version
```

macOS 如果同时安装了旧 Homebrew CLI 和新版 ChatGPT 桌面端，优先使用桌面端 runtime。

### 原会话无法恢复

没有 rollout 或使用不兼容旧配置的历史会话会自动新建 Session 并重试。新 Session 继续使用相同项目目录。

### 自动同步会不会刷屏

不会。自动同步使用飞书卡片更新接口，只更新“Codex 最新进度”卡片；只有用户主动点击刷新、发送“刷新进度”或开启自动同步时才会读取会话，不会因为轮询生成新的 Codex 任务或话题回复。

## 开发

```bash
pnpm install
pnpm check
pnpm run audit
```

项目使用 TypeScript、Vitest 和 tsup。

## 贡献与安全

- 提交代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 安全问题请通过 [GitHub 私密漏洞报告](https://github.com/lengjingxu/feishu-codex-bridge/security/advisories/new) 提交，不要公开 Issue。
- 普通缺陷和功能建议可以提交到 [GitHub Issues](https://github.com/lengjingxu/feishu-codex-bridge/issues)。

## 许可证

[MIT](LICENSE)
