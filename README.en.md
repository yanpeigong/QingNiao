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
2. **Open a conversation.** Tap its title to read the history in the card. To start fresh, tap **新会话** (New conversation).
3. **Reply in the card.** Type your message and tap **发送** (Send). The same card updates with your question, progress, and the reply.

**For a new project**, add the local or remote folder as a project in Codex on your Mac. Choose the entry marked **待授权** (Pending) in Feishu. Check the host and full path, then tap **授权此项目** (Authorize this project). The card opens the conversation list. Only the registered owner can grant access in a direct message. Individual commands still follow the usual approval policy.

Send `项目` for an immediate refresh. The open picker checks for changes about every 15 seconds for 10 minutes. Renaming the display label preserves access. Removing a project revokes access on the next sync and keeps its Codex history. Creating a folder on disk alone does not add it to the list.

Tap **换会话** (Switch conversation) to replace the conversation on the card. You can return to it later. If you use Feishu’s regular message box instead, your messages and the bot’s replies stay in the chat timeline.

| Action | Control |
| --- | --- |
| Browse history or read a long reply | Tap **更早对话** (Earlier messages) or **展开全文** (Show full text) |
| Catch up after reading older messages | Tap **回到最新** (Back to latest) to return to live updates |
| Check the connection without starting a task | Send `/status` in the card |
| List tasks or request a stop | Send `/tasks` or `/stop` in the regular message box |
| Keep one project in its own private group | Send `项目群` (Project group) and use a separate topic for each conversation |

The card accepts up to 1,000 characters per message and shows up to 10 turns per page. QingNiao checks the current conversation for updates about every five seconds. Requests for approval or additional input appear in separate cards.

### Approve actions in Feishu

When Codex asks for approval during a Feishu task, check the host, directory, operation, and reason. Approved commands may run outside the sandbox. **仅本次允许** approves one action. **允许本轮** grants the listed permissions until the end of the current turn. The available buttons depend on Codex. QingNiao excludes persistent rules and session-wide grants.

Only the registered owner can respond in the original chat. Cards expire on resolution or disconnect. If QingNiao cannot deliver the request or show the full action, it stops the task. Approve tasks started in the desktop app there.

When you send the first message in a new Feishu chat, QingNiao matches its host and directory to a Codex project on your Mac. If the desktop still shows the thread under Recents, find it by the first message, open it once, then check the project list. Resuming an existing thread preserves its ID and assignment.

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

Remote tasks accept text only. They use the built-in `:workspace` profile on start, resume, and each turn. Command network access is off by default and approvals go to the owner on request. This profile can read outside the project and may allow writes to temporary directories. Local Mac projects retain the existing `bridge_private` file limits. On servers without user namespaces, sandboxed commands may still fail. An approval card appears only when Codex requests permission.

## Where your messages go

- **Feishu** receives the messages you send and the history, progress, and replies displayed in cards. Switching conversations changes the view. Previously delivered messages may remain in Feishu.
- **Your Mac** stores app credentials, project permissions, and conversation bindings. The bot accepts actions only from the registered owner. It also checks the owner and membership of private project groups.
- **Codex** runs tasks on the selected host in the selected directory. QingNiao checks the destination again before execution. If the SSH connection fails, it won’t run the task locally.

Keep secrets, logs, project lists, and conversation data out of version control. See the [security policy](SECURITY.md).

## Acknowledgments

QingNiao builds on [lengjingxu/feishu-codex-bridge](https://github.com/lengjingxu/feishu-codex-bridge/tree/3efac229e589b73ce86bf0751ddcda7dfa73a2fa) and retains the upstream copyright notice under the [MIT license](LICENSE).
