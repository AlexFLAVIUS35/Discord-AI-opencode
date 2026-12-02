#!/usr/bin/env node
process.removeAllListeners('warning');
import { Command } from 'commander';
import pc from 'picocolors';
import { createRequire } from 'module';
import updateNotifier from 'update-notifier';
import { runSetupWizard } from './setup/wizard.js';
import { deployCommands } from './setup/deploy.js';
import { undeployCommands } from './setup/undeploy.js';
import { startBot } from './bot.js';
import { hasBotConfig, getConfigDir, getAllowedUserIds, addAllowedUserId, removeAllowedUserId, setAllowedUserIds } from './services/configStore.js';
import { initPersistence, flushPersistence, closePersistence } from './services/persistence/index.js';

const require = createRequire(import.meta.url);
// In dev mode (src/cli.ts), package.json is one level up.
// In production (dist/src/cli.js), package.json is two levels up.
const pkg = (() => {
  try {
    return require('../package.json');
  } catch {
    return require('../../package.json');
  }
})();

updateNotifier({ pkg }).notify({ isGlobal: true });

async function withPersistence<T>(fn: () => Promise<T> | T): Promise<T> {
  await initPersistence();
  try {
    return await fn();
  } finally {
    try {
      await flushPersistence();
      await closePersistence();
    } catch (error) {
      console.error(pc.red('Failed to flush pending state writes:'), error);
      process.exitCode = 1;
    }
  }
}

const program = new Command();

program
  .name('remote-opencode')
  .description('Discord bot for remote OpenCode CLI access')
  .version(pkg.version);

program
  .command('start')
  .description('Start all Discord bots configured with BOT_<number>TOKEN')
  .action(async () => {
    if (!hasBotConfig()) {
      console.log(pc.yellow('No bot tokens found.'));
      console.log(`Set ${pc.cyan('BOT_1TOKEN')}, ${pc.cyan('BOT_2TOKEN')}, etc. in the environment.\n`);
      process.exit(1);
    }

    await startBot();
  });

program
  .command('setup')
  .description('Configure the Discord bot')
  .action(async () => {
    await withPersistence(() => runSetupWizard());
  });

program
  .command('deploy')
  .description('Deploy Discord slash commands for every configured bot')
  .action(async () => {
    await deployCommands();
  });

program
  .command('undeploy')
  .description('Remove deployed Discord slash commands')
  .action(async () => {
    await undeployCommands();
  });

program
  .command('config')
  .description('Show configuration directory')
  .action(() => {
    console.log(getConfigDir());
  });

program
  .command('allow')
  .description('Manage allowed Discord users')
  .argument('[userId]', 'Discord user ID to allow')
  .action(async (userId?: string) => {
    await withPersistence(() => {
      if (userId) {
        addAllowedUserId(userId);
        console.log(pc.green(`Allowed user ${userId}`));
        return;
      }
      console.log(getAllowedUserIds().join('\n') || pc.dim('No users configured.'));
    });
  });

program
  .command('disallow')
  .description('Remove a Discord user from the allowlist')
  .argument('<userId>', 'Discord user ID')
  .action(async (userId: string) => {
    await withPersistence(() => {
      removeAllowedUserId(userId);
      console.log(pc.green(`Removed user ${userId}`));
    });
  });

program
  .command('allow-all')
  .description('Allow all Discord users')
  .action(async () => {
    await withPersistence(() => {
      setAllowedUserIds([]);
      console.log(pc.green('Allowlist cleared. All users are allowed.'));
    });
  });

program.parseAsync().catch((error) => {
  console.error(error);
  process.exit(1);
});
