import { cp, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { run } from '../dist/process.js';
import { check } from './spec/check-release.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] ?? 'local';
if (!['local', 'create', 'verify'].includes(mode) || (mode !== 'local' && !process.argv[3])) throw new Error('Usage: check-release-transfer.mjs local | create OUTPUT_DIRECTORY | verify RELEASE_DIRECTORY');
async function create(output, fixture = 'node') {
  if (!['node', 'static'].includes(fixture)) throw new Error('Choose a node or static release fixture.');
  // Refuse an existing destination rather than replace any user files.
  await mkdir(output);
  const root = await mkdtemp(join(tmpdir(), 'ship-transfer-source-'));
  const name = `ship-transfer-${randomBytes(5).toString('hex')}`;
  const probe = randomBytes(16).toString('hex');
  const cli = join(repository, 'dist/cli.js');
  try {
    await cp(join(repository, 'examples/node'), root, { recursive: true });
    if (fixture === 'node') {
      await writeFile(join(root, 'ship.json'), JSON.stringify({ name, services: { database: 'postgres' },
        portPublishing: { development: [], production: ['app:3000', 'events:4000'] },
        processes: { events: { command: ['node', 'server.mjs'], http: { port: 4000, role: 'websocket', health: '/' } } },
        deployCommands: [['node', 'migration.mjs']] }));
      await writeFile(join(root, 'server.mjs'), "import {createServer} from 'node:http'; const server=createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({message:'Ship transfer verified',environment:process.env.NODE_ENV,probe:process.env.SHIP_TRANSFER_PROBE}));});server.listen(Number(process.env.PORT),'0.0.0.0');process.on('SIGTERM',()=>server.close(()=>process.exit(0)));\n");
      await writeFile(join(root, 'migration.mjs'), "import {connect} from 'node:net'; const db=connect(Number(process.env.DB_PORT),process.env.DB_HOST); db.on('connect',()=>{console.log('Database is reachable for migration');db.end();});\n");
      await writeFile(join(root, '.env.production'), `DB_PASSWORD=${randomBytes(24).toString('hex')}\nSHIP_TRANSFER_PROBE=${probe}\n`, { mode: 0o600 });
    } else {
      await writeFile(join(root, 'ship.json'), JSON.stringify({ name, framework: 'react', portPublishing: { development: ['app:5173'], production: ['app:8080'] } }));
      const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      manifest.scripts = { dev: 'vite', build: 'vite build' };
      manifest.dependencies = { react: '19.3.1' };
      manifest.devDependencies = { vite: '8.3.8' };
      await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
      await writeFile(join(root, 'index.html'), '<!doctype html><title>Unused index</title>\n');
      await writeFile(join(root, 'welcome.html'), `<!doctype html><title>Ship transfer</title><p>${probe}</p>\n`);
      await writeFile(join(root, 'vite.config.mjs'), "export default { build: { rolldownOptions: { input: ['index.html', 'welcome.html'] } } };\n");
      await run(['npm', 'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], root);
    }
    await run([process.execPath, cli, 'init', '--no-interaction'], root);
    if (fixture === 'static') {
      const nginx = join(root, 'docker/ship/nginx.conf');
      await writeFile(nginx, (await readFile(nginx, 'utf8')).replace('    location / {', '    location = / { return 404; }\n    location / {'));
    }
    await run([process.execPath, cli, 'release', '--tag', 'transfer', '--no-env'], root);
    await cp(join(root, 'dist/ship/transfer'), output, { recursive: true });
    const problems = check(output);
    if (problems.length) throw new Error(problems.join('\n'));
    await writeFile(join(output, 'transfer-proof.json'), JSON.stringify({ project: name, probe, fixture }));
    await copyFile(join(repository, 'scripts/verify-release-artifact.mjs'), join(output, 'verify-release-artifact.mjs'));
    console.log(`Fixture release prepared at ${output}.`);
  } catch (error) { await rm(output, { recursive: true, force: true }); throw error; }
  finally {
    await run(['docker', 'image', 'rm', `${name}-app:transfer`, `${name}-postgres:transfer`], repository, { capture: true }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}
if (mode === 'create') await create(resolve(process.argv[3]), process.argv[4]);
else if (mode === 'verify') await run([process.execPath, join(repository, 'scripts/verify-release-artifact.mjs'), resolve(process.argv[3])], repository);
else {
  const parent = await mkdtemp(join(tmpdir(), 'ship-transfer-local-'));
  try {
    const output = join(parent, 'release');
    await create(output, process.argv[3]);
    await run([process.execPath, join(output, 'verify-release-artifact.mjs')], output);
  } finally { await rm(parent, { recursive: true, force: true }); }
}
