# QingNiao security policy

QingNiao connects a Feishu account to Codex on a Mac and, optionally, to SSH hosts. The bridge opens an outbound connection to Feishu. Anyone controlling the registered account could issue tasks within the approved projects.

## Automated checks

Semgrep Community Edition scans the checkout on the GitHub Actions runner on pushes and pull requests to `main`, weekly, and on manual runs. It fetches the public `p/ci`, `p/typescript` and `p/nodejs` rules with telemetry disabled. Findings and scan errors fail the job. Review the private Actions log for details. The separate Quality job checks types, tests, builds and dependency advisories.

## Reporting a vulnerability

Contact the repository owner privately. Include the affected commit, operating system, Node.js version, and the smallest steps needed to reproduce the problem. Redact credentials, identifiers, conversation text, and private paths. Keep vulnerability details out of public issues and pull requests.

## Automatic project access

Setting `preferences.autoAuthorizeCodexProjects` to `true` grants the registered account and its paired browser access to every validated Codex desktop project, including later additions. Unmatched SSH hosts and ambiguous entries are excluded. A registration that disappears from a successful snapshot loses access. Re-adding the project creates a new registration. Manual grants remain separate. The bridge keeps the same sandbox, user approval policy and turn-scoped permission checks in either mode.

## Desktop continuation

If a local Codex writer holds a conversation, the owner can send one text message to that writer by tapping **交给 Mac 继续** on a single-use Feishu DM card. This sends the directory, conversation title when available, and complete message to Feishu even for a browser request. The card expires after two minutes. A browser session alone cannot approve it.

The desktop writer controls the model, tools and permissions. The bridge cannot enforce its `bridge_private` sandbox on that process, approve desktop tool requests, or interrupt a claimed turn. Full access on the Mac can allow operations without additional confirmation. Review the desktop's settings before accepting. If tracking is lost, check the original conversation before resending.

## Optional browser access

The web listener is disabled unless started with `--web`. The Node process listens on IPv4 loopback. For a fixed address, use a dedicated HTTPS origin behind a trusted reverse proxy, preferably on a private network. Keep the original Host and Origin headers. Keep request bodies, cookies and codes out of proxy logs. The proxy can see conversation content and code previews.

With `--web quick`, the owner's `网页` or `/web` DM publishes the pairing page through a free Cloudflare Quick Tunnel for two hours. Anyone with the site address can open that page. Cloudflare can process pairing credentials, cookies, conversations and code previews. Requesting a new card leaves the tunnel deadline unchanged. To close the tunnel and invalidate access early, send `关闭网页`, `退出网页` or `/web logout` in that DM. Browser logout revokes the login and leaves the tunnel open until expiry.

Only the registered owner can request a pairing card in a DM. The **打开网页** button contains a random, single-use token in the URL fragment (`#`). On load, the page removes the fragment from the address bar before submitting the token by POST. The plain address contains no credentials. Do not forward the card, copy the button link or share the eight-digit backup code.

The button and backup code share one use and expire within five minutes. Requesting another card or entering five incorrect backup codes invalidates both. An old button can still open an existing session in the same browser.

A paired browser can read authorized project history, submit text tasks, and view progress and the latest web task’s diff. It cannot grant project access or approve Codex requests. Sending from the browser changes the active DM target. Use `退出网页` in the owner DM to revoke access, then check active tasks separately. Restarting the bridge clears browser sessions. The local preview is a separate simulation with no bridge connection.

## Deployment

- Limit the Feishu application's availability to the intended account. The bridge requires a single matching administrator and allowed user.
- Keep private project groups restricted to that user and the bot. If membership changes, verify the group before continuing.
- Authorize only the required project directories. Check the host, path, and requested operation before approving any action.
- The project picker sends project and host names to Feishu. Selecting a pending project also displays the full directory in the owner's direct message. Only that owner can authorize it. Verify the SSH alias on the Mac before authorizing remote access.
- Keep the private `project-grants.json` file with the app data. It binds grants to the registered user, app and desktop project identity. Removing a project from Codex revokes future access on the next sync. Review any already running tasks separately.
- Verify SSH host keys and the remote Codex identity. Keep the sandbox and approval checks enabled.
- The bridge keeps pages and code changes for up to 12 DM replies in memory for up to 30 minutes. Opening a diff sends the requested page to Feishu. Message buttons are bound to the owner, original message and project selection.
- Treat all history and replies rendered in cards as data sent to Feishu. Switching cards changes what is visible and does not retract previously delivered messages.
- Keep `.tools/`, `~/Library/Application Support/FeishuCodexPrivateTest/`, logs, SSH credentials, and session files private. Never attach their contents to an issue or commit them.
- Rotate an exposed App Secret immediately and review recent task activity.
