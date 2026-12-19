# Contributing to QingNiao

Use Node.js 24, pnpm 10 and Python 3 for development. The test suite builds temporary project lists and simulated hosts. It does not need your Feishu account or a live Codex session.

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm run audit
git diff --check
```

Keep each change focused. Describe what a person using Feishu will notice and include tests for any changed behavior. If you change routing, cover stale callbacks, read-only sessions and attempts from another account.

Use fictional user IDs, hosts, project names and messages in examples. Keep local paths, credentials, session records and the entire `.tools/` directory out of commits. Review the staged diff before pushing.

Follow the [security policy](SECURITY.md) to report vulnerabilities privately.
