import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { run } from '../../dist/process.js';
import { lockFixture } from './support.mjs';

const connection = `
const redis = new URL(process.env.REDIS_URL);
const connection = { host: redis.hostname, port: Number(redis.port) };
`;

test('release runs a BullMQ job and scheduler, drains on stop, and routes WebSockets through an external network', { timeout: 600_000 }, async t => {
 const root = await mkdtemp(join(tmpdir(), 'ship-js-background-'));
 const name = `ship-js-background-${randomBytes(5).toString('hex')}`, network = `${name}-proxy`;
 const release = join(root, 'dist/ship/jobs'), image = `${name}-app:jobs`;
 const ship = args => run([process.execPath, resolve('dist/cli.js'), ...args], root);
 const compose = (args, capture = false) => run(['docker', 'compose', ...args], release, { capture });
 t.after(async () => {
  await compose(['down', '--volumes']).catch(() => {});
  await run(['docker', 'network', 'rm', network], root).catch(() => {});
  await run(['docker', 'image', 'rm', image], root).catch(() => {});
  await rm(root, { recursive: true, force: true });
 });
 await cp(resolve('examples/node'), root, { recursive: true });
 const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
 manifest.dependencies = { bullmq: '5.81.6', ws: '8.21.3' };
 manifest.scripts['queue:work'] = 'node worker.mjs';
 await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
 await writeFile(join(root, 'worker.mjs'), `
import { Worker } from 'bullmq';
import { setTimeout as delay } from 'node:timers/promises';
${connection}
const worker = new Worker('ship', async job => {
  await job.updateProgress('started');
  if (job.name === 'drain') await delay(2500);
  return 'done';
}, { connection });
const stop = async () => { await worker.close(); };
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
`);
 await writeFile(join(root, 'scheduler.mjs'), `
import { Queue } from 'bullmq';
${connection}
const queue = new Queue('ship', { connection });
try { await queue.upsertJobScheduler('repeat', { every: 500 }, { name: 'scheduled' }); }
finally { await queue.close(); }
`);
 await writeFile(join(root, 'probe.mjs'), `
import assert from 'node:assert/strict';
import { Job, Queue, QueueEvents } from 'bullmq';
import { setTimeout as delay } from 'node:timers/promises';
${connection}
const queue = new Queue('ship', { connection });
const events = new QueueEvents('ship', { connection });
try {
  await events.waitUntilReady();
  if (process.argv[2] === 'drain') {
    const job = await queue.add('drain', {}, { jobId: 'drain' });
    for (let i = 0; i < 100; i++) {
      if ((await Job.fromId(queue, job.id)).progress === 'started') break;
      await delay(50);
    }
    assert.equal((await Job.fromId(queue, job.id)).progress, 'started');
  } else if (process.argv[2] === 'complete') {
    assert.equal(await (await Job.fromId(queue, 'drain')).waitUntilFinished(events, 10000), 'done');
  } else {
    assert.ok(await queue.getJobScheduler('repeat'));
    assert.equal(await (await queue.add('once', {})).waitUntilFinished(events, 10000), 'done');
  }
} finally { await events.close(); await queue.close(); }
`);
 await writeFile(join(root, 'events.mjs'), `
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
const server = createServer((_request, response) => response.end('ok'));
new WebSocketServer({ server }).on('connection', client => client.send('ship events'));
server.listen(Number(process.env.PORT), '0.0.0.0');
`);
 await lockFixture(root);
 await writeFile(join(root, 'ship.json'), JSON.stringify({ name, services: { cache: 'redis' }, serviceNames: { redis: 'jobs-cache' },
  externalNetwork: network, portPublishing: { development: [], production: [] },
  processes: { 'queue-work': ['npm', 'run', 'queue:work'], events: { command: ['node', 'events.mjs'], http: { port: 4000, role: 'websocket', health: '/ready' } } },
  deployCommands: [['node', 'scheduler.mjs']] }));
 await ship(['init', '--no-interaction']);
 await ship(['release', '--tag', 'jobs']);
 await run(['docker', 'network', 'create', network], root);
 await run(['sh', 'deploy-commands.sh'], release);
 await compose(['up', '-d', '--wait']);
 await compose(['exec', '-T', 'app', 'node', 'probe.mjs']);
 assert.equal((await run(['docker', 'run', '--rm', '--network', network, '--entrypoint', 'node', image, '-e',
  'const ws=new WebSocket("ws://events:4000"); ws.onmessage=e=>{ console.log(e.data); ws.close() }; ws.onerror=()=>process.exit(1); setTimeout(()=>process.exit(2), 5000).unref();'], root, { capture: true })).trim(), 'ship events');
 await compose(['exec', '-T', 'app', 'node', 'probe.mjs', 'drain']);
 await compose(['stop', 'queue-work']);
 await compose(['exec', '-T', 'app', 'node', 'probe.mjs', 'complete']);
});
