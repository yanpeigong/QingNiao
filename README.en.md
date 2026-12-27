<p align="center">
  <img src="docs/assets/qingniao.png" width="156" height="156" alt="A blue-green bird flying toward a vermilion sun">
</p>

<h1 align="center">QingNiao · 青鸟</h1>

<p align="center">Continue your Codex conversations from Feishu on your phone.</p>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  Mount Peng is only a little way from here.<br>
  Dear bluebird, fly there and see how my beloved fares.<br>
  <sub>After Li Shangyin · <em>Untitled</em> · Tang dynasty</sub>
</p>

<p align="center">
  <a href="#continue-a-conversation-in-feishu">Using Feishu</a> ·
  <a href="#optional-mobile-web-app">Mobile web</a> ·
  <a href="#run-on-your-mac">Setup</a> ·
  <a href="#where-your-messages-go">Privacy</a> ·
  <a href="AGENT_INSTALL.md">Configuration guide (中文)</a>
</p>

**The poet sent a bluebird to Mount Peng. Mine flies back to my desk.**

You’re halfway down the street when you remember the tests you started before leaving. You open Feishu on your phone and ask Codex how they went. One failed. You send a note back.

> Run just that test again. Leave the code as it is for now.

QingNiao is a personal messenger between Feishu and Codex. It runs on your Mac and lets you continue a conversation on that Mac or an authorized SSH server. From your phone, you can read earlier messages, give the next instruction, and decide whether to approve an action.

## Continue a conversation in Feishu

1. **Choose a project.** Send `项目` (Projects) in a direct message to the bot. Select **本地 Mac** (Local Mac) or an SSH server, then pick a project.
2. **Open a conversation.** Search titles or tap a conversation to read it in the card. To start fresh, tap **新会话** (New conversation).
3. **Send a message in Feishu.** Use the regular chat box. Progress and the answer appear in one reply. Send additional text to steer an active Feishu task or tap **停止任务** (Stop).

![Illustration of the Feishu conversation picker, progress, code changes and model settings](docs/assets/feishu-chat.png)

**Project access** follows the Codex project list on your Mac. With `preferences.autoAuthorizeCodexProjects` enabled, all verified local and SSH projects become available to your Feishu account and paired browser, including future additions. In manual mode, review the host and full path of a pending project in your DM and tap **授权此项目**. Both modes preserve Codex approval checks.

Send `项目` for an immediate refresh. The open picker checks for changes about every 15 seconds for 10 minutes. Renaming the display label preserves access. Removing a project revokes access on the next sync and keeps its Codex history. Creating a folder on disk alone does not add it to the list.

Tap **会话** (Conversations), **新建** (New) or **更多** (More) below a reply. Send `菜单` for project, task and model controls. Switching conversations leaves sent messages in the Feishu timeline. Starting a task in the regular message box collapses the previous history card and pauses its updates. Send `历史` to reopen it.

| Action | Control |
| --- | --- |
| Browse history or read a long reply | Tap **更早对话** (Earlier messages) or **展开全文** (Show full text) |
| Catch up after reading older messages | Tap **回到最新** (Back to latest) to return to live updates |
| Inspect code changes | Tap **查看改动** (View changes), then **返回回答** (Back to reply) |
| Choose a model and reasoning effort | Tap **更多** → **模型设置** or send `模型`. Choices apply to this project in the Feishu DM until the bridge restarts. The web app keeps its own preferences |
| Check the connection without starting a task | Send `/status` in the chat |
| List tasks or request a stop | Send `/tasks` or `/stop` in the regular message box |
| Keep one project in its own private group | Send `项目群` (Project group) and use a separate topic for each conversation |

The history card shows the latest exchange first. Expand **历史与同步** for earlier messages, up to 10 turns per page. Live updates check for changes about every five seconds. The optional **在卡片内发送** form accepts up to 1,000 characters. Refreshing the card may reset an unsent draft. Approvals and input requests appear in separate cards.

QingNiao keeps pages and code changes for the 12 most recent replies in memory for up to 30 minutes. Changing projects or conversations invalidates earlier buttons. Send `历史` for the conversation or open Codex for the full changes.

### Continue a conversation open on the Mac

Leave ChatGPT open and wait for the current turn to finish. Select **跟随 Codex** and send one plain text message from the owner's DM or paired browser. If another local process holds the conversation, review the directory, conversation and message in your Feishu DM. Tap **交给 Mac 继续** within two minutes. Each message needs a separate confirmation. The final reply appears where you sent the message.

The Mac uses the original conversation's model, tools and permissions. Further approvals, input and stopping are handled on the Mac. Full access may allow operations without further prompts. This option excludes groups, SSH, attachments, quoted messages and model overrides. If the message remains queued for 30 seconds, QingNiao tries to withdraw that submission. Check the conversation before retrying if delivery is uncertain.

### Approve actions in Feishu

When Codex asks for approval during a Feishu task, check the host, directory, operation, and reason. Approved commands may run outside the sandbox. **仅本次允许** approves one action. **允许本轮** grants the listed permissions until the end of the current turn. The available buttons depend on Codex. QingNiao excludes persistent rules and session-wide grants.

Only the registered owner can respond in the original chat. Cards expire on resolution or disconnect. If QingNiao cannot deliver the request or show the full action, it stops the task. Approve tasks started in the desktop app there.

When you send the first message in a new Feishu chat, QingNiao matches its host and directory to a Codex project on your Mac. If the desktop still shows the thread under Recents, find it by the first message, open it once, then check the project list. Resuming an existing thread preserves its ID and assignment.

## Optional mobile web app

The web app is off by default. Run `pnpm preview:mobile` in the checkout to try the [local demo](http://127.0.0.1:4318/) with sample data. The demo code is `12345678` after you log out.

For temporary phone access, install `cloudflared` at `.tools/cloudflared` under the installation directory or on the bridge’s `PATH`. Start the bridge with `node dist/cli.js run --skip-check-lark-cli --web quick`. Only the registered owner can start a free [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) by sending `网页` or `/web` in a Feishu DM.

The tunnel closes after **two hours**. Sending `网页` again replaces the pairing credentials and keeps the same site and deadline. Send `关闭网页`, `退出网页` or `/web logout` to close the tunnel early. Browser logout only signs you out. Cloudflare handles pairing credentials, chat and code previews. Keep your Mac awake and online. If rate limited, retry later.

For a fixed address, configure a dedicated HTTPS site on your private network. Proxy the site root to `http://127.0.0.1:4317` on the Mac and preserve the original Host and Origin headers. Replace the example site with your own.

```bash
node dist/cli.js run --skip-check-lark-cli --web https://bird.example.com
```

On macOS, use `start` in place of `run` to update the launchd service. A plain `start` disables web access. See the [setup guide](AGENT_INSTALL.md#手机网页版).

Send `网页` in your owner DM and tap **打开网页** to sign in automatically. If needed, open the plain site address and enter the eight-digit backup code. The button and code share one use and expire within five minutes. Do not forward the card, copy the sign-in link or share the code.

A fixed-site login lasts up to 12 hours. Pairing another browser replaces it. Send `退出网页` to revoke access. A running task continues until completion or a stop request.

Search conversations, start a new one, select a model and reasoning effort, and steer or stop a web task. When Codex supplies a diff, the latest web task can show a bounded preview. Browsing leaves the DM unchanged. Sending a prompt switches the DM to that project and conversation. Reopen its card with `历史`. Project grants and approvals for bridge-run tasks stay in Feishu. Tasks handed to the desktop use the Mac's approval settings.

## Run on your Mac

This macOS build is for **one owner**. Keep the Mac awake, online, and running the bridge. QingNiao opens an outbound WebSocket connection to Feishu, so you don’t need a public endpoint.

### Build and test

Use Node.js 24, pnpm 10, and Python 3. The tests use temporary projects and simulated hosts. You can run them without a Feishu account or a live server.

```bash
git clone https://github.com/yanpeigong/QingNiao.git
cd QingNiao
pnpm install --frozen-lockfile
pnpm check
```

### Connect for the first time

Sign in to Codex in ChatGPT for macOS and follow the [configuration guide in Chinese](AGENT_INSTALL.md). A new installation can start with zero approved projects. Upgrades carry over matching grants. Adding projects requires no configuration changes or restarts.

```bash
node dist/cli.js setup
node dist/cli.js run --skip-check-lark-cli
```

Scan the QR code with your own Feishu account during setup. Once the bridge is online, send `项目` to the bot. On a Mac you’ve already configured, skip the setup command.

### Remote projects

Register the [SSH connection and project (中文)](AGENT_INSTALL.md#远程项目) in Codex on your Mac and check that the matching SSH alias works. Pending projects show only project information. QingNiao connects to the server after authorization. A project marked **只读** (Read-only) lets you browse history but cannot run tasks.

Use the same ChatGPT account and workspace on both hosts. QingNiao resumes the original thread ID and works directly on the server. The desktop and Feishu use separate connections. Wait for the current turn to finish before switching. If a writer lock remains, release the thread in the original client first.

Remote tasks accept text only. They use the built-in `:workspace` profile on start, resume, and each turn. Command network access is off by default and approvals go to the owner on request. This profile can read outside the project and may allow writes to temporary directories. Local tasks executed directly by QingNiao use the `bridge_private` file limits. On servers without user namespaces, sandboxed commands may still fail. An approval card appears only when Codex requests permission.

## Where your messages go

- **Feishu** receives the messages you send and the history, progress, and replies displayed in cards. Switching conversations changes the view. Previously delivered messages may remain in Feishu.
- **Your Mac** stores app credentials, project permissions, and conversation bindings. The bot accepts actions only from the registered owner. It also checks the owner and membership of private project groups.
- **Codex** runs tasks on the selected host in the selected directory. QingNiao checks the destination again before execution. If the SSH connection fails, it won’t run the task locally.

Keep secrets, logs, project lists, and conversation data out of version control. See the [security policy](SECURITY.md).

## Acknowledgments

QingNiao builds on [lengjingxu/feishu-codex-bridge](https://github.com/lengjingxu/feishu-codex-bridge/tree/3efac229e589b73ce86bf0751ddcda7dfa73a2fa) and retains the upstream copyright notice under the [MIT license](LICENSE).
