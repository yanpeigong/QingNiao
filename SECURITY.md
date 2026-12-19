# QingNiao security policy

QingNiao connects a Feishu account to Codex on a Mac and, optionally, to SSH hosts. The bridge opens an outbound connection to Feishu. Anyone controlling the registered account could issue tasks within the approved projects.

## Automated checks

Semgrep Community Edition scans the checkout on the GitHub Actions runner on pushes and pull requests to `main`, weekly, and on manual runs. It fetches the public `p/ci`, `p/typescript` and `p/nodejs` rules with telemetry disabled. Findings and scan errors fail the job. Review the private Actions log for details. The separate Quality job checks types, tests, builds and dependency advisories.

## Reporting a vulnerability

Contact the repository owner privately. Include the affected commit, operating system, Node.js version, and the smallest steps needed to reproduce the problem. Redact credentials, identifiers, conversation text, and private paths. Keep vulnerability details out of public issues and pull requests.

## Deployment

- Limit the Feishu application's availability to the intended account. The bridge requires a single matching administrator and allowed user.
- Keep private project groups restricted to that user and the bot. If membership changes, verify the group before continuing.
- Authorize only the required project directories. Check the host, path, and requested operation before approving any action.
- The project picker sends project and host names to Feishu. Selecting a pending project also displays the full directory in the owner's direct message. Only that owner can authorize it. Verify the SSH alias on the Mac before authorizing remote access.
- Keep the private `project-grants.json` file with the app data. It binds grants to the registered user, app and desktop project identity. Removing a project from Codex revokes future access on the next sync. Review any already running tasks separately.
- Verify SSH host keys and the remote Codex identity. Keep the sandbox and approval checks enabled.
- Treat all history and replies rendered in cards as data sent to Feishu. Switching cards changes what is visible and does not retract previously delivered messages.
- Keep `.tools/`, `~/Library/Application Support/FeishuCodexPrivateTest/`, logs, SSH credentials, and session files private. Never attach their contents to an issue or commit them.
- Rotate an exposed App Secret immediately and review recent task activity.
