import './env.ts';
import { SERVER_PORT } from '@acobot/shared';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.ts';
import { startOpencode } from './opencode.ts';
import { isAccess, startServer } from './server.ts';
import { openMachines } from './machines.ts';

const home = realpathSync(homedir());
// ACOBOT_PORT and ACOBOT_DB let a second copy (for example one being developed) run next to the one in use.
const dbFile = process.env.ACOBOT_DB ?? join(home, '.acobot', 'acobot.db');
const uploads = join(dirname(dbFile), 'uploads');
const artifacts = join(dirname(dbFile), 'artifacts');
const bots = join(dirname(dbFile), 'bots');
const models = join(dirname(dbFile), 'models');
const bin = process.env.OPENCODE_BIN ?? join(home, '.opencode', 'bin', 'opencode');
// After `pnpm build` the web app is here, and this one process serves everything.
const built = fileURLToPath(new URL('../../web/dist', import.meta.url));
const web = existsSync(join(built, 'index.html')) ? built : undefined;

const requested = Number(process.env.ACOBOT_PORT) || SERVER_PORT;
const access = process.env.ACOBOT_MCP_ACCESS || 'ask';
if (!isAccess(access)) throw new Error('Set ACOBOT_MCP_ACCESS to ask or full.');
const db = openDb(dbFile);
const { port, runner, close } = await startServer(requested, {
  machines: openMachines(join(home, '.acobot', `links-${requested}`), requested),
  db,
  home,
  uploads,
  artifacts,
  bots,
  models,
  // Per port, like the links: a browser that allowed notifications did so for one address.
  push: join(dirname(dbFile), `push-${requested}.json`),
  web,
  mcp: { access, key: process.env.ACOBOT_MCP_KEY },
});
console.log(`acobot listening on http://127.0.0.1:${port}${web ? ' (with the built web app)' : ''}`);

// One OpenCode server for every chat. If it dies, a new one is started and the chats carry on with it.
let stopping = false;
let current: Awaited<ReturnType<typeof startOpencode>> | undefined;
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    stopping = true;
    close();
    current?.stop();
    // Last, as nothing can save after this. It folds acobot.db-wal into the main file and removes it.
    db.$client.close();
    process.exit(0);
  });
while (!stopping) {
  if (!process.env.OPENCODE_BIN && !existsSync(bin)) {
    await new Promise((r) => setTimeout(r, 5000));
    continue;
  }
  try {
    current = await startOpencode(bin, home);
    console.log('OpenCode is running');
    runner.attach(current);
    console.error(`OpenCode exited (${await current.exited}), starting it again`);
  } catch (err) {
    console.error('Could not start OpenCode:', (err as Error).message);
  }
  runner.detach();
  await new Promise((r) => setTimeout(r, 2000));
}
