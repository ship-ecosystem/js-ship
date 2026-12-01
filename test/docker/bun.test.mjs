import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { run } from '../../dist/process.js';
import { waitForResponse } from './support.mjs';

test('Bun serves TypeScript with watch mode and produces a portable release', { timeout: 600_000 }, async t => {
 const root = await mkdtemp(join(tmpdir(), 'ship-js-bun-'));
 const name = `ship-js-bun-${randomBytes(5).toString('hex')}`;
 const release = join(root, 'dist/ship/bun');
 const env = { ...process.env, APP_PORT: '0' };
 const ship = args => run([process.execPath, resolve('dist/cli.js'), ...args], root, { env });
 const compose = (args, capture = false) => run(['docker', 'compose', ...args], release, { env, capture });
 t.after(async () => {
  await ship(['down', '--volumes']).catch(() => {});
  await compose(['down', '--volumes']).catch(() => {});
  await run(['docker', 'image', 'rm', `${name}-app:local`, `${name}-app:bun`], root).catch(() => {});
  await rm(root, { recursive: true, force: true });
 });
 await cp(resolve('examples/node'), root, { recursive: true });
 const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
 pkg.scripts = { dev: 'bun --watch server.ts', start: 'bun server.ts' };
 await writeFile(join(root, 'package.json'), JSON.stringify(pkg));
 const server = message => `const body: string = ${JSON.stringify(message)};
Bun.serve({ hostname: '0.0.0.0', port: Number(process.env.PORT), fetch: () => new Response(body + ':' + Bun.version) });\n`;
 await writeFile(join(root, 'server.ts'), server('development'));
 await ship(['init', '--no-interaction', '--name', name, '--runtime', 'bun', '--publish-development', 'app:3000', '--publish-production', 'app:3000']);
 await ship(['up']);
 const devPort = Number((await run(['docker', 'compose', '--project-directory', root, '-f', join(root, 'docker/ship/docker-compose.generated.yml'),
  'port', 'app', '3000'], root, { env, capture: true })).trim().split(':').at(-1));
 await waitForResponse(`http://127.0.0.1:${devPort}`, async response => (await response.text()).startsWith('development:1.'));
 await writeFile(join(root, 'server.ts'), server('updated'));
 await waitForResponse(`http://127.0.0.1:${devPort}`, async response => (await response.text()).startsWith('updated:1.'));
 await ship(['bun', '--version']);
 await ship(['down']);
 await ship(['release', '--tag', 'bun', '--no-env']);
 const manifest = JSON.parse(await readFile(join(release, 'release.json'), 'utf8'));
 assert.equal(manifest.runtime, 'bun');
 assert.deepEqual(manifest.console.commands.bun, ['bun']);
 assert.equal(manifest.services.app.healthcheck, true);
 await rm(join(root, 'server.ts'));
 await compose(['up', '-d', '--wait']);
 const port = Number((await compose(['port', 'app', '3000'], true)).trim().split(':').at(-1));
 await waitForResponse(`http://127.0.0.1:${port}`, async response => (await response.text()).startsWith('updated:1.'));
});
