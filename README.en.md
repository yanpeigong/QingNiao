<p align="center">
  <img src="docs/assets/qingniao.png" width="156" height="156" alt="A blue-green bird flying toward a vermilion sun">
</p>

<h1 align="center">QingNiao · 青鸟</h1>

<p align="center">
  A messenger between you and your Codex agents.<br>
  <a href="README.md">简体中文</a>
</p>

In a poem by Li Shangyin, a bluebird carries a message across the distance to Mount Peng. This one flies back to your desk.

QingNiao runs on your Mac. From Feishu on your phone, you can pick up a Codex conversation on that Mac or an authorized SSH server, read earlier turns, send the next instruction, and respond to approval requests.

## Continue a conversation

1. Send `项目` in a direct message to the bot. Choose a host and a project.
2. Select a conversation by title, or choose **新会话** to start one.
3. Type in the card and press **发送**. The card updates in place with progress and replies.

**换会话** replaces the conversation shown on the card. You can come back to it later. Messages sent through Feishu’s regular input box stay in the chat timeline. Approval requests appear separately.

| Action | Control |
| --- | --- |
| Read earlier turns or long replies | **更早对话** or **展开全文** |
| Return to the most recent turns | **回到最新** |
| Check the bridge without starting a task | Send `/status` in the card |
| View tasks or request a stop | Send `/tasks` or `/stop` in the chat |
| Manage optional private project groups | Send `项目群` in the chat |

The card accepts up to 1,000 characters per submission. History is paginated in groups of up to 10 turns and checked for changes about every five seconds.

## Build

Use Node.js 24, pnpm 10, and Python 3. Tests run against temporary projects and simulated hosts.

```bash
git clone https://github.com/yanpeigong/QingNiao.git
cd QingNiao
pnpm install --frozen-lockfile
pnpm check
```

## Run on macOS

This is a single-owner deployment. The current build expects **exactly 21 authorized local project roots** and the Codex binary bundled with ChatGPT for macOS. Review the [configuration guide](AGENT_INSTALL.md) and prepare `.tools/project-roots.json` before setup. The repository excludes private manifests, credentials, and session data.

```bash
node dist/cli.js setup
node dist/cli.js run --skip-check-lark-cli
```

Scan the Feishu QR code on first setup. Keep the Mac awake and connected while the bridge is running. The bot uses an outbound WebSocket connection. Remote execution requires an approved host and directory, a matching Codex account and workspace, and a compatible sandbox.

## Privacy

The bot accepts actions from the registered owner only. Feishu receives the messages, history, and replies displayed in cards. Changing conversations does not erase previously delivered messages. See [Security](SECURITY.md).

Based on [lengjingxu/feishu-codex-bridge](https://github.com/lengjingxu/feishu-codex-bridge/tree/3efac229e589b73ce86bf0751ddcda7dfa73a2fa), under the [MIT license](LICENSE).
