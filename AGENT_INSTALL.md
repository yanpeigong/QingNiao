# 在 Mac 上配置 QingNiao

青鸟从这台 Mac 上的 Codex 读取项目列表。第一次安装可以从零个授权开始。已有安装请先读[更新与恢复](#更新与恢复)。

## 1. 检查运行环境

- 使用 Node.js 24、pnpm 10 和 Python 3。仓库的 `packageManager` 指定了 pnpm 的版本。
- 当前版本使用 ChatGPT macOS 应用内的 Codex。请先在本机登录并确认能打开目标项目。
- [本地授权逻辑](src/private-test.ts)检查 Codex 可执行文件、唯一绑定的飞书用户和原有配置。项目数可增减。

```bash
git clone https://github.com/yanpeigong/QingNiao.git
cd QingNiao
pnpm install --frozen-lockfile
pnpm check
test -x /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex
```

## 2. 在 Codex 中添加项目

在 Mac 的 Codex 桌面端添加本地文件夹或 SSH 项目。青鸟读取已登记的项目，不遍历磁盘。每个本地项目需要一个真实、独立的根目录。个人主目录、其上级目录、符号链接、多个根目录或重复登记的路径会被跳过。

首次安装可以直接进入第 3 步。升级时请保留已有私有文件。手动模式会在首次成功同步时接收旧清单中和当前桌面项目匹配的授权，其他项目等待本人确认。

### 自动项目授权

在 `~/Library/Application Support/FeishuCodexPrivateTest/config.json` 的 `preferences` 中设置 `"autoAuthorizeCodexProjects": true`，重启青鸟后生效。默认关闭。此设置会将当前和以后加入 Codex 的所有可核验项目提供给绑定的飞书账号和已配对的浏览器。青鸟约每 15 秒同步一次，也可发送 `项目` 立即刷新。同步本身不会发起 SSH 连接或运行任务。

- 自动授权只覆盖桌面登记表中的有效项目。无法核实主机、缺少匹配连接或重复登记的项目会跳过。恢复正确的连接和项目登记后会自动重新检查。
- 移除、重新登记或替换项目身份会使旧选择、项目群绑定和旧审批失效。更改显示名称不影响已有授权。青鸟不会删除 Codex 对话。
- 设置为 `false` 并重启可恢复手动模式。原手动授权与自动登记分开保存。关闭后，仅自动授权的项目需要本人重新确认。
- 项目授权决定哪些项目可用。青鸟直接执行的任务沿用原沙箱和飞书审批。若本机会话被占用，只有本人在飞书点「交给 Mac 继续」后，当前这一条文字才会交给 Mac 原会话，后续操作使用 Mac 的权限和审批设置。

### 旧版清单

在仓库根目录下创建 `.tools/`，仅允许本人访问。下列文件均为本机私有配置，Git 已忽略整个目录。

```bash
mkdir -p .tools
chmod 700 .tools
```

`.tools/project-roots.json` 是一个 JSON 对象。键为原先授权的真实绝对目录，值为旧版显示名称。同步后以桌面端名称为准。以下为虚构示例。

```json
{
  "/Users/example/Code/atlas": "Atlas",
  "/Users/example/Code/notes": "Notes"
}
```

首次绑定后请保留旧清单的内容及顺序。服务启动时会将清单与本机保存的配置逐项比对。此后新增、改名和移除项目都在 Codex 中操作。

## 3. 绑定飞书并启动

```bash
node dist/cli.js setup
node dist/cli.js run --skip-check-lark-cli
```

由使用者本人在飞书官方页面扫码确认。若组织要求管理员审批，请在审批完成后再测试。凭据由程序加密写入本机，终端中的二维码、确认链接和应用信息请勿转发。

第二条命令在前台运行服务，跳过可选的 lark-cli 安装与绑定检查。保持进程在线。

1. 在飞书私聊机器人发 `项目`，选择主机和项目。
2. 对「待授权」项目核对主机及完整目录，点「授权此项目」。只有扫码本人能在当前私聊卡片中授权。授权前不能读取会话、执行任务或创建项目群。
3. 点已有会话或「新会话」，在飞书底部发送 `状态` 可检查连接，不会启动任务。直接发文字即可开始聊天，发 `菜单` 切换项目、会话和模型。项目授权不代替 Codex 的操作审批。

服务约每 15 秒刷新一次登记，当前选择卡会自动刷新 10 分钟。再次发送 `项目` 可立即刷新。修改项目显示名称会保留授权。移除项目、替换本地目录或改变连接身份后，原授权在同步时失效。重新添加时，自动模式会重新核验登记，手动模式需本人再次确认。此过程不会删除历史会话。

授权保存在 `~/Library/Application Support/FeishuCodexPrivateTest/project-grants.json`，仅限本人读写。文件保存应用和用户绑定摘要、手动授权及自动登记标识。请勿手动删除、编辑、共享或上传该文件。无法核实项目登记时，授权和执行会暂停。

## 手机网页版

网页按需开启。仅使用飞书可跳过本节。构建后，选择一种启动方式，避免启动两个相同的机器人实例。

### 手机临时访问

在 Mac 上将 `cloudflared` 放到青鸟安装目录的 `.tools/cloudflared`，或安装到桥接进程的 `PATH`。确保文件可执行。没有固定域名时，可使用免费的 [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)。

```bash
node dist/cli.js run --skip-check-lark-cli --web quick
```

若使用青鸟自带的 macOS 后台服务，请等现有任务结束，改用下列命令更新配置。此操作会重启机器人。

```bash
node dist/cli.js start --skip-check-lark-cli --web quick
```

只有绑定账号在飞书私聊发送 `网页` 或 `/web` 才会开通公网入口。点「打开网页」即可自动配对。隧道最多开放 **2 小时**，期间重发会沿用同一网址并换发配对凭据，截止时间不变。到期后旧网址和登录失效，再发 `网页` 即可重新申请。

私聊发送 `关闭网页`、`退出网页` 或 `/web logout` 可提前关闭隧道。只在浏览器中退出会注销登录，隧道继续保留至到期。关闭隧道不会停止 Codex 任务。

配对页面可从公网访问，Cloudflare 会处理经过它的配对凭据、对话和代码。保持 Mac 唤醒、联网。遇到限流请稍后重试。若申请链接需要本机 HTTP 代理，可在运行 `run` 或 `start` 前设置 `QINGNIAO_QUICK_PROXY=http://127.0.0.1:8080`，请换成实际端口。这个可选设置只用于申请隧道，地址仅支持带端口、不含凭据的 `127.0.0.1`。后台服务会将它保存到 launchd 配置。

### 固定网址或本机测试

**在 Mac 上测试**　运行下列命令，然后在同一台 Mac 的飞书私聊发送 `网页`，点「打开网页」。也可在 Mac 浏览器打开 [青鸟](http://127.0.0.1:4317/)，手动输入 8 位备用码。手机上的 `127.0.0.1` 指向手机自己。

```bash
node dist/cli.js run --skip-check-lark-cli --web http://127.0.0.1:4317
```

**从手机访问**　准备一个手机能访问的专用 HTTPS 站点，建议限制在个人私有网络。让 Mac 上的 HTTPS 反向代理把该站点根目录和所有子路径转发到 `http://127.0.0.1:4317`。保留浏览器发送的 `Host`（含非默认端口）和 `Origin`。不要记录请求正文、Cookie 或配对码。请勿在同一站点托管其他应用。

将下面的示例地址换成实际的 HTTPS 站点根地址。地址不能带子路径、查询参数或片段。青鸟只监听 Mac 的 `127.0.0.1`，默认端口为 `4317`。若使用 `--web-port` 更换监听端口，代理的目标端口也要同步更改。

```bash
node dist/cli.js run --skip-check-lark-cli --web https://bird.example.com
```

已经使用 macOS 后台服务的用户可用以下命令更新 launchd 配置。此操作会重新启动桥接服务，请等任务结束后再执行。

```bash
node dist/cli.js start --skip-check-lark-cli --web https://bird.example.com
```

### 配对与使用

请勿转发配对卡片、复制按钮中的登录链接或分享备用码。按钮和备用码共用一次配对机会，最长 5 分钟有效。重发 `网页` 后，旧凭据立即失效。已登录的浏览器点旧按钮时仍可沿用当前登录。

1. 在绑定账号与机器人的私聊中发送 `网页` 或 `/web`，点「打开网页」自动配对。若未自动登录，可用浏览器打开卡片里的纯网址并输入 8 位备用码。
2. 从侧栏打开已授权项目。若出现「待授权」，回飞书私聊发 `项目`，核对主机和完整路径后授权。网页只负责浏览和发起任务，授权和审批始终在飞书进行。
3. 发送文字后，本次的项目和会话同时成为飞书私聊的目标。要在飞书查看最新历史，发送 `历史`。连接异常时先核对当前会话和 `/tasks`，避免重复发送。
4. 私聊发送 `退出网页`、`关闭网页` 或 `/web logout` 将撤销本次登录和未用配对凭据。重启桥接或重新配对后旧登录同样失效。如需停止任务，可发送 `/stop`。

后台服务用 `restart` 沿用已安装的网页设置。要关闭网页监听，重新执行 `node dist/cli.js start --skip-check-lark-cli`，不带网页参数。前台运行时，结束当前进程后按普通方式运行 `run` 即可。

## 远程项目

只用本机项目时可以跳过这一步。连接服务器前，先在 Mac 的 Codex 桌面端添加 SSH 主机和项目，确认 SSH 可在批处理模式下连接，且已核实主机密钥。远端需要 Python 3、可用的 SQLite 会话记录和已登录的 Codex。执行任务还要求两端使用同一 ChatGPT 账号与工作区，远程 Codex 支持 stdio app-server、内置 `:workspace` 和按需人工审批。

用独立会话验证单次命令审批。确认飞书显示正确的主机和命令，且只有本人可以处理。保留已有会话引用的 `bridge_private` 配置。无需迁移历史或更改全局权限。若普通命令受容器限制，检查 Codex 是否发出了审批请求。不要将沙箱失败自动转换为授权。

### 会话归属

新会话先按已授权的主机和目录匹配桌面项目。存在原生项目映射时，青鸟用 `project/read` 核对根目录，再把原生 ID 传给 `thread/start`。SSH 服务器可以没有自己的项目列表，桌面项目 ID 仍由 Mac 管理。

当前版本依赖 Mac 上 Codex 的内部设置格式。青鸟在 `~/.codex/.codex-global-state.sqlite` 的版本 1 设置表中，仅为新会话补充缺失的 `thread-project-assignments` 和 `thread-project-membership-host-ids` 条目。已有归属冲突、已手动移出项目、登记不唯一或数据库版本不匹配时停止关联。升级 Codex 后应复测。打开会话可刷新桌面端缓存。

| 文件 | 示例内容 | 用途 |
| --- | --- | --- |
| `.tools/remote-hosts.json` | `[{"host":"lab","hostId":"remote-example"}]` | 将已核对的 SSH 别名绑定到桌面端连接标识 |
| `.tools/remote-projects.json` | `[{"host":"lab","root":"/workspace/atlas","label":"Atlas","git":true}]` | 为旧版已核对的主机和目录迁移授权 |

上表是旧版私有文件的虚构示例。`host` 应与桌面端连接的显示名称、SSH 别名一致，`hostId` 应取自同一条连接。新的 SSH 别名可随桌面端项目一起发现。旧版绑定的别名与连接标识发生冲突时会跳过该主机。没有匹配连接的旧记录也会跳过。具体规则见[桌面登记读取](src/project/desktop-snapshot.ts)、[项目授权](src/project/access.ts)和[远端授权校验](src/agent/codex/remote-endpoint.ts)。

授权前请核对本机 SSH 别名实际指向的服务器，尤其是修改过 SSH 配置以后。远程任务仅接收文本。若只读或离线，请先检查主机、账号、目录和沙箱状态。

## 更新与恢复

已配置的机器无需重复扫码。确认没有进行中的任务，保留安装目录的 `.tools/` 和本机应用数据目录 `~/Library/Application Support/FeishuCodexPrivateTest/`。前者含授权清单，后者含配置、加密凭据、绑定和任务状态。将备份存放在仓库之外。

```bash
git pull --ff-only
pnpm install --frozen-lockfile
pnpm check
```

构建通过后，按原有方式重启服务。由 launchd 管理的机器请沿用现有服务，避免再启动第二个进程。重新在飞书里发 `项目` 并选择会话。
