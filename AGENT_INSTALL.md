# 在 Mac 上配置 QingNiao

构建和测试可以独立完成。连接飞书前，需要准备这台 Mac 自己的授权清单。已有安装请先读[更新与恢复](#更新与恢复)。

## 1. 检查运行环境

- 使用 Node.js 24、pnpm 10 和 Python 3。仓库的 `packageManager` 指定了 pnpm 的版本。
- 当前版本使用 ChatGPT macOS 应用内的 Codex。请先在本机登录并确认能打开目标项目。
- [本地授权逻辑](src/private-test.ts)固定检查下列可执行文件和 **21 个本地项目**。清单数量不符时，先停在构建和测试阶段，避免把无关目录加入授权范围。

```bash
git clone https://github.com/yanpeigong/QingNiao.git
cd QingNiao
pnpm install --frozen-lockfile
pnpm check
test -x /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex
```

## 2. 准备私人清单

在仓库根目录下创建 `.tools/`，仅允许本人访问。下列文件均为本机私有配置，Git 已忽略整个目录。

```bash
mkdir -p .tools
chmod 700 .tools
```

`.tools/project-roots.json` 是一个 JSON 对象。键为已经存在的真实绝对目录，值为飞书中的显示名称。下面的两项仅展示格式，完整清单需要 21 项。请使用实际授权的项目目录，避开根目录、个人主目录和符号链接。

```json
{
  "/Users/example/Code/atlas": "Atlas",
  "/Users/example/Code/notes": "Notes"
}
```

首次绑定后请保留目录及顺序。服务启动时会将清单与本机保存的配置逐项比对。

## 3. 绑定飞书并启动

```bash
node dist/cli.js setup
node dist/cli.js run --skip-check-lark-cli
```

由使用者本人在飞书官方页面扫码确认。若组织要求管理员审批，请在审批完成后再测试。凭据由程序加密写入本机，终端中的二维码、确认链接和应用信息请勿转发。

第二条命令在前台运行服务，跳过可选的 lark-cli 安装与绑定检查。保持进程在线。私聊机器人发 `项目`，选项目和已有会话，在**卡片内**发送 `/status` 可检查连接，不会启动任务。

## 远程项目

只用本机项目时可以跳过这一步。连接服务器前，先在 Mac 的 Codex 桌面端添加 SSH 主机和项目，确认 SSH 可在批处理模式下连接，且已核实主机密钥。远端需要 Python 3、可用的 SQLite 会话记录和已登录的 Codex。执行任务还要求两端使用同一 ChatGPT 账号与工作区，远程 Codex 支持 stdio app-server、内置 `:workspace` 和按需人工审批。

用独立会话验证单次命令审批。确认飞书显示正确的主机和命令，且只有本人可以处理。保留已有会话引用的 `bridge_private` 配置。无需迁移历史或更改全局权限。若普通命令受容器限制，检查 Codex 是否发出了审批请求。不要将沙箱失败自动转换为授权。

### 会话归属

新会话先按已授权的主机和目录匹配桌面项目。存在原生项目映射时，青鸟用 `project/read` 核对根目录，再把原生 ID 传给 `thread/start`。SSH 服务器可以没有自己的项目列表，桌面项目 ID 仍由 Mac 管理。

当前版本依赖 Mac 上 Codex 的内部设置格式。青鸟在 `~/.codex/.codex-global-state.sqlite` 的版本 1 设置表中，仅为新会话补充缺失的 `thread-project-assignments` 和 `thread-project-membership-host-ids` 条目。已有归属冲突、已手动移出项目、登记不唯一或数据库版本不匹配时停止关联。升级 Codex 后应复测。打开会话可刷新桌面端缓存。

| 文件 | 示例内容 | 用途 |
| --- | --- | --- |
| `.tools/remote-hosts.json` | `[{"host":"lab","hostId":"remote-example"}]` | 将已核对的 SSH 别名绑定到桌面端连接标识 |
| `.tools/remote-projects.json` | `[{"host":"lab","root":"/workspace/atlas","label":"Atlas","git":true}]` | 明确批准远程目录，并提供启动时的备用列表 |

上表为虚构值。`host` 应与桌面端连接的显示名称、SSH 别名一致，`hostId` 应取自同一条连接。程序仅读取 Mac 的 `~/.codex/.codex-global-state.sqlite` 中的项目与连接登记项来刷新列表。具体匹配规则见[桌面登记读取](src/project/desktop-registry.ts)和[远端授权校验](src/agent/codex/remote-endpoint.ts)。

新发现的目录不会自动获得执行权限。调整清单后重启服务，重新选择主机、项目和会话。远程任务仅接收文本。若只读或离线，请先检查主机、账号、目录和沙箱状态。

## 更新与恢复

已配置的机器无需重复扫码。确认没有进行中的任务，保留安装目录的 `.tools/` 和本机应用数据目录 `~/Library/Application Support/FeishuCodexPrivateTest/`。前者含授权清单，后者含配置、加密凭据、绑定和任务状态。将备份存放在仓库之外。

```bash
git pull --ff-only
pnpm install --frozen-lockfile
pnpm check
```

构建通过后，按原有方式重启服务。由 launchd 管理的机器请沿用现有服务，避免再启动第二个进程。重新在飞书里发 `项目` 并选择会话。
