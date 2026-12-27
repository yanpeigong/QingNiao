import { Command } from 'commander';
import pkg from '../../package.json';
import { runMigrate } from './commands/migrate';
import { runKillCli, runPs } from './commands/ps';
import {
  runSecretsGet,
  runSecretsList,
  runSecretsRemove,
  runSecretsSet,
} from './commands/secrets';
import {
  runServiceRestart,
  runServiceStart,
  runServiceStatus,
  runServiceStop,
  runServiceUnregister,
  type ServiceStartOptions,
} from './commands/service';
import { runStart } from './commands/start';
import { runSetup } from './commands/setup';

const DEFAULT_COMMAND = 'run';

const program = new Command();

program
  .name(pkg.name)
  .description('QingNiao · 青鸟 — Continue Codex sessions on your Mac and SSH hosts from Feishu.')
  .version(pkg.version, '-v, --version');

// === process-level commands (work directly on bridge processes) ===

program
  .command('setup')
  .description('Create a Feishu app or grant the configured app all required permissions')
  .option('-c, --config <path>', 'path to config file')
  .option('--new-app', 'create a new app on a fresh installation')
  .action(async (opts: { config?: string; newApp?: boolean }) => {
    await runSetup(opts);
  });

program
  .command('run')
  .description('Run the bridge in the foreground (was `start` in older versions)')
  .option('-c, --config <path>', 'path to config file')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .option('--web <origin|quick>', 'use a fixed HTTPS origin, http://127.0.0.1:4317, or quick for an on-demand two-hour Cloudflare tunnel')
  .option('--web-port <port>', 'local loopback port for --web (default 4317)')
  .action(async (opts: { config?: string; skipCheckLarkCli?: boolean; web?: string; webPort?: string }) => {
    await runStart(opts);
  });

program
  .command('ps')
  .description('List running bridge processes on this machine')
  .action(() => {
    runPs();
  });

program
  .command('kill <target>')
  .description('Kill a running bridge process by short id or list index (SIGTERM, then SIGKILL after 2s). Was `stop <target>` in older versions.')
  .action(async (target: string) => {
    await runKillCli(target);
  });

// === service-level commands (OS-managed daemon: launchd/systemd/schtasks) ===

program
  .command('start')
  .description('Install (if needed) and start the bridge as an OS-managed daemon')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .option('--web <origin|quick>', 'macOS mobile access via a fixed origin or quick for an on-demand two-hour Cloudflare tunnel (omit for Feishu only)')
  .option('--web-port <port>', 'local loopback port for --web (default 4317)')
  .action(async (opts: ServiceStartOptions) => {
    await runServiceStart(opts);
  });

program
  .command('stop')
  .description('Stop the OS-managed daemon (unload from launchd; plist stays)')
  .action(async () => {
    await runServiceStop();
  });

program
  .command('restart')
  .description('Restart the OS-managed daemon')
  .action(async () => {
    await runServiceRestart();
  });

program
  .command('status')
  .description('Show OS service status (pid, last exit, log paths)')
  .action(async () => {
    await runServiceStatus();
  });

program
  .command('unregister')
  .description('Remove the OS service registration (bootout + delete plist)')
  .action(async () => {
    await runServiceUnregister();
  });

const secrets = program
  .command('secrets')
  .description('Manage the encrypted QingNiao keystore');

secrets
  .command('get')
  .description('Exec-provider protocol: read JSON request from stdin, write JSON response to stdout. Used by lark-cli config bind --source lark-channel.')
  .action(async () => {
    await runSecretsGet();
  });

secrets
  .command('set')
  .description('Encrypt and store an App Secret. Prompts for the secret without echoing.')
  .requiredOption('--app-id <id>', 'App ID (e.g. cli_xxxxxxxxxxxx)')
  .action(async (opts: { appId: string }) => {
    await runSecretsSet(opts.appId);
  });

secrets
  .command('list')
  .description('List the IDs of secrets in the encrypted keystore (no secrets shown)')
  .action(async () => {
    await runSecretsList();
  });

secrets
  .command('remove')
  .description('Delete an entry from the encrypted keystore')
  .requiredOption('--app-id <id>', 'App ID to remove')
  .action(async (opts: { appId: string }) => {
    await runSecretsRemove(opts.appId);
  });

const argv = process.argv.length > 2 ? process.argv : [...process.argv, DEFAULT_COMMAND];

program.parseAsync(argv).catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
