// Produce the npm release separately from the private pnpm workspace.
import { build } from 'esbuild';
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import root from '../package.json' with { type: 'json' };
import server from '../apps/server/package.json' with { type: 'json' };

const out = 'dist/acobot';
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const file of ['README.md', 'LICENSE']) cpSync(file, out + '/' + file);
const dependencies = {};
for (const name of Object.keys(server.dependencies)) {
  if (name === '@acobot/shared') continue;
  dependencies[name] = JSON.parse(readFileSync('apps/server/node_modules/' + name + '/package.json', 'utf8')).version;
}
await build({
  entryPoints: ['apps/server/src/cli.ts', 'apps/server/src/main.ts'],
  outdir: out + '/apps/server/src',
  platform: 'node',
  target: 'node24',
  bundle: true,
  format: 'esm',
  alias: { '@acobot/shared': resolve('packages/shared/src/index.ts') },
  external: Object.keys(dependencies),
});
chmodSync(out + '/apps/server/src/cli.js', 0o755);
for (const path of ['apps/web/dist', 'apps/server/drizzle', 'apps/server/assets'])
  cpSync(path, out + '/' + path, { recursive: true });
writeFileSync(
  out + '/package.json',
  JSON.stringify(
    {
      name: 'acobot',
      // Bump the version in the root package.json before each publish; npm never takes the same version twice.
      version: root.version,
      description: 'Chats with coding agents from the web, a terminal or an MCP client.',
      license: 'MIT',
      repository: { type: 'git', url: 'git+https://github.com/acomarcho/acobot.git' },
      type: 'module',
      engines: { node: '>=24' },
      os: ['linux', 'darwin'],
      bin: { acobot: 'apps/server/src/cli.js' },
      dependencies,
    },
    null,
    2,
  ) + '\n',
);
