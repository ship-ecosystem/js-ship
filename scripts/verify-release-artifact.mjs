// Deliberately standalone: the consuming runner needs only this artifact, Node and Docker.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(process.argv[2] ?? '.');
const env = { ...process.env, APP_PORT: '0', EVENTS_HOST_PORT_4000: '0' };
function run(args, capture = false) {
  const result = spawnSync(args[0], args.slice(1), { cwd: root, env, encoding: 'utf8', stdio: capture ? ['ignore','pipe','pipe'] : 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Release verification command failed: ${args.slice(0, 3).join(' ')}\n${result.stderr ?? ''}\n${result.stdout ?? ''}`);
  return result.stdout;
}
const proof = JSON.parse(await readFile(join(root, 'transfer-proof.json'), 'utf8'));
assert.match(proof.project, /^ship-transfer-[a-f0-9]{10}$/);
assert.ok(['node', 'static'].includes(proof.fixture));
const node = proof.fixture === 'node';
const model = JSON.parse((await readFile(join(root, 'docker-compose.yml'), 'utf8')).replace(/^#[^\n]*\n/, ''));
assert.equal(model.name, `${proof.project}-production`);
assert.deepEqual(Object.keys(model.services).sort(), node ? ['app', 'events', 'postgres'] : ['app']);
assert.equal(model.services.app.build, undefined);
assert.equal(model.services.app.volumes, undefined);
const manifest = JSON.parse(await readFile(join(root, 'release.json'), 'utf8'));
assert.equal(manifest.tag, 'transfer');
assert.equal(manifest.runtime, node ? 'node' : 'nginx');
assert.equal(manifest.images.length, node ? 2 : 1);
assert.equal(manifest.env.file, null);
await assert.rejects(readFile(join(root, '.env')), { code: 'ENOENT' });
const app = manifest.images.find(image => image.file === 'images/app.tar');
assert.equal(app.ref, `${proof.project}-app:transfer`);
assert.equal(model.services.app.image, app.ref);
assert.deepEqual(app.services, node ? ['app', 'events'] : ['app']);
for (const entry of manifest.images) {
  assert.match(entry.sha256, /^[a-f0-9]{64}$/);
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(join(root, entry.file))) hash.update(bytes);
  assert.equal(hash.digest('hex'), entry.sha256, 'image archive checksum');
  const previous = spawnSync('docker', ['image', 'inspect', entry.ref], { encoding: 'utf8' });
  if (previous.error) throw previous.error;
  assert.notEqual(previous.status, 0, 'destination must not already contain the fixture image');
}
const prefix = ['docker', 'compose', '--project-directory', root, '-f', join(root, 'docker-compose.yml')];
const loaded = [];
let started = false;
try {
  for (const entry of manifest.images) {
    run(['docker', 'load', '-i', join(root, entry.file)]);
    loaded.push(entry.ref);
    assert.equal(run(['docker', 'image', 'inspect', '--format', '{{.Id}}', entry.ref], true).trim(), entry.id);
  }
  started = true;
  if (node) {
    assert.deepEqual(manifest.deploy.needs, ['postgres']);
    await writeFile(join(root, '.env'), `DB_PASSWORD=${randomBytes(24).toString('hex')}\nSHIP_TRANSFER_PROBE=${proof.probe}\n`, { mode: 0o600, flag: 'wx' });
    run(['sh', 'deploy-commands.sh']);
  }
  run([...prefix, 'up', '-d', '--no-build', '--pull', 'never', '--wait']);
  async function responseFor(service, containerPort, path = '/') {
    const port = Number(run([...prefix, 'port', service, String(containerPort)], true).trim().split(/\r?\n/)[0].split(':').at(-1));
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1500) });
        if (response.status === 200) return response;
        await response.body?.cancel();
      } catch { /* the host port can take longer than the internal health probe */ }
      await delay(250);
    }
    throw new Error(`No successful HTTP response from ${service}`);
  }
  const response = await responseFor('app', node ? 3000 : 8080, node ? '/' : '/welcome.html');
  if (node) {
    const expected = { message: 'Ship transfer verified', environment: 'production', probe: proof.probe };
    assert.deepEqual(await response.json(), expected);
    assert.deepEqual(await (await responseFor('events', 4000)).json(), expected);
    run([...prefix, 'exec', '-T', 'app', 'node', '-e', 'if(process.getuid()===0)process.exit(1)']);
  } else {
    assert.ok((await response.text()).includes(proof.probe));
    const home = await fetch(new URL('/', response.url), { signal: AbortSignal.timeout(1500) });
    assert.equal(home.status, 404);
    await home.body?.cancel();
  }
  console.log('Transferred release verified without a build, registry pull, SDK installation or source checkout.');
} finally {
  if (started) { try { run([...prefix, 'down', '--volumes', '--timeout', '5']); } catch {} }
  for (const ref of loaded) { try { run(['docker', 'image', 'rm', ref]); } catch {} }
  if (node) await rm(join(root, '.env'), { force: true });
}
