import { personalPreferences } from '../../private-test';
import { runRegistrationWizard } from '../../bot/wizard';
import { paths } from '../../config/paths';
import { persistRegisteredConfig } from '../../config/registration';
import { isComplete } from '../../config/schema';
import { loadConfig } from '../../config/store';

export interface SetupOptions {
  config?: string;
  newApp?: boolean;
}

/**
 * Create a Feishu app, or re-authorize the configured app, through Feishu's
 * official device flow. Secrets are encrypted locally before this returns.
 */
export async function runSetup(opts: SetupOptions = {}): Promise<void> {
  const configPath = opts.config ?? paths.configFile;
  const existing = await loadConfig(configPath);
  const current = isComplete(existing) ? existing : undefined;

  if(current && opts.newApp) throw new Error('已绑定本人机器人，不能直接更换应用。');
  const fresh = await runRegistrationWizard({
    ...(!opts.newApp && current ? { appId: current.accounts.app.id } : {}),
    ...(current?.preferences ? { preferences: current.preferences } : {}),
  });
  const admins = fresh.preferences?.access?.admins;
  if (admins?.length !== 1 || !admins[0]) throw new Error('缺少唯一的扫码身份，服务未启用。');
  if (current && (current.accounts.app.id!==fresh.accounts.app.id || current.accounts.app.tenant!==fresh.accounts.app.tenant ||
      current.preferences?.access?.allowedUsers?.[0]!==admins[0])) throw new Error('与原应用或身份不一致。');
  fresh.preferences = personalPreferences(admins[0]);
  await persistRegisteredConfig(fresh, configPath);
  console.log(`配置与凭据已安全保存到 ${configPath}`);
  console.log('运行 node dist/cli.js run --skip-check-lark-cli 即可启动青鸟。\n');
}
