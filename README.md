<p align="center">
  <img src="docs/assets/qingniao.png" width="156" height="156" alt="青鸟向一轮朱红的太阳飞去">
</p>

<h1 align="center">QingNiao · 青鸟</h1>

<p align="center">打开手机飞书，接着和 Codex 聊。</p>

<p align="center">
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
</p>

<p align="center">
  蓬山此去无多路，青鸟殷勤为探看。<br>
  <sub>唐 · 李商隐《无题》</sub>
</p>

<p align="center">
  <a href="#在飞书里接着聊">使用</a> ·
  <a href="#在-mac-上运行">部署</a> ·
  <a href="#消息走到哪里">隐私</a> ·
  <a href="AGENT_INSTALL.md">配置指南</a>
</p>

**古人托青鸟去蓬山，我托它回一趟书桌。**

走到楼下，才想起出门前那组测试还没看结果。打开飞书，接着刚才的对话问一句「跑完了吗？」要是还有一条没过，就再捎句话过去。

> 把那条单独跑一遍，先别改代码。

QingNiao 是连接飞书和 Codex 的私人信使。它运行在你的 Mac 上，让你用手机继续本机或 SSH 服务器上的 Codex 会话。你可以翻看前文，交代下一步，也可以在任务需要批准时亲自做决定。

## 在飞书里接着聊

1. **选项目**　在机器人私聊里发 `项目`，选择本地 Mac 或一台服务器，再选项目。
2. **选会话**　点标题，原卡片里就能看到之前的问答。想从头开始，点「新会话」。
3. **写回信**　在卡片内输入消息，点「发送」。问题、进度和答复都在这张卡片里更新。

点「换会话」，上一段对话就收起来了。下次选回它，仍能接着读。飞书底部的普通输入框也能用，但从那里发出的消息和回复会留在私聊里。

| 想做什么 | 在哪里操作 |
| --- | --- |
| 找一段旧对话 | 点「更早对话」翻页，点「展开全文」阅读长回复和代码 |
| 看 Mac 上刚有的进展 | 当前会话自动同步，读旧页时可点「回到最新」 |
| 确认当前连接 | 在卡片内发送 `/status`，不会启动 Codex 任务 |
| 查看任务或请求停止 | 在飞书底部输入 `/tasks` 或 `/stop` |
| 给项目单独留个地方 | 发送 `项目群`，用私人群里的不同话题区分会话 |

卡片输入每次最多 1,000 字。历史按每页最多 10 轮展示，自动同步约每 5 秒检查一次。需要审批或额外输入时，飞书会单独显示操作卡片。

## 在 Mac 上运行

这是为**单人使用**维护的 macOS 版本。运行期间，Mac 需要保持唤醒、联网，桥接进程也需要在线。服务主动连接飞书，无需公网入口。

### 构建与测试

推荐使用 Node.js 24、pnpm 10 和 Python 3。测试会创建临时项目和模拟主机，无需绑定飞书或访问真实服务器。

```bash
git clone https://github.com/yanpeigong/QingNiao.git
cd QingNiao
pnpm install --frozen-lockfile
pnpm check
```

### 首次连接

当前私人版要求授权清单里恰好有 **21 个本地项目**。运行前请阅读[配置指南](AGENT_INSTALL.md)，确认已登录 Mac 版 ChatGPT 内置的 Codex，并在仓库下准备私有的 `.tools/project-roots.json`。克隆仓库不会带入任何项目授权。

```bash
node dist/cli.js setup
node dist/cli.js run --skip-check-lark-cli
```

首次配置时，用本人飞书扫码确认。服务连接后，向机器人发送 `项目` 即可。已经配置好的 Mac 可直接启动服务。

### 远程项目

在 Mac 的 Codex 桌面端登记 SSH 连接和项目，再配置[远程主机与目录清单](AGENT_INSTALL.md#远程项目)。项目能被列出、能读历史、能执行任务，是三项分别检查的能力。标为「只读」的项目可以查看记录，无法下发任务。

执行远程任务时，两端的 Codex 需使用同一 ChatGPT 账号和工作区，服务器还要支持受限沙箱。远程任务目前只接收文本。

## 消息走到哪里

- **飞书**会收到你发送的内容和卡片里展示的历史、进度与回复。切换会话只改变显示内容，已发送的消息仍可能被保留。
- **Mac** 保存应用凭据、项目授权和会话绑定。机器人只接受扫码账号的操作，私人项目群还会核对群主和成员。
- **Codex** 在选中的主机与目录执行任务。执行前会再次核对目标，远程连接失败时不会改在本机执行。

请把密钥、日志、项目清单和会话内容留在仓库之外。详见[安全说明](SECURITY.md)。

## 致谢

青鸟基于 [lengjingxu/feishu-codex-bridge](https://github.com/lengjingxu/feishu-codex-bridge/tree/3efac229e589b73ce86bf0751ddcda7dfa73a2fa) 继续开发，保留上游版权声明，采用 [MIT 许可证](LICENSE)。
