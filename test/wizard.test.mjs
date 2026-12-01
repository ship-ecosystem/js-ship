import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWizard, BACK } from '../dist/wizard.js';
import { interactiveInitOptions } from '../dist/interactive.js';
import { initProject } from '../dist/init.js';
import { buildProjectCompose } from '../dist/compose.js';
import { cp, mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { scriptProcessSuggestions } from '../dist/adapter-capabilities.js';
import { parseConfig } from '../dist/config.js';

test('BullMQ guidance discovers explicit worker and scheduler scripts', () => {
 const config = parseConfig({ name: 'queue' }, '/project');
 const suggestions = scriptProcessSuggestions(config, {
  dependencies: { bullmq: '5.81.6' },
  scripts: { 'queue:worker': 'node worker.mjs', 'queue:schedule': 'node scheduler.mjs', start: 'node app.mjs' },
 });
 assert.match(suggestions['queue-worker'].label, /BullMQ worker/);
 assert.deepEqual(suggestions['queue-schedule'].definition, ['npm', 'run', 'queue:schedule']);
 assert.equal(suggestions.start, undefined);
});

test('Bun uses the server scripts without changing lockfile authority and rejects unsupported modes', () => {
 const config = parseConfig({ framework: 'hono', javascriptRuntime: 'bun' }, '/project');
 assert.equal(config.packageManager, 'npm');
 const suggestion = scriptProcessSuggestions(config, { scripts: { worker: 'node worker.mjs' } }).worker;
 assert.deepEqual(suggestion.definition, ['bun', 'run', '--bun', 'worker']);
 assert.throws(() => parseConfig({ framework: 'next', javascriptRuntime: 'bun' }, '/project'), /Bun supports generic and Hono/);
 assert.throws(() => parseConfig({ framework: 'generic', deployment: 'static', javascriptRuntime: 'bun' }, '/project'), /deployment: node/);
});

test('back navigation preserves earlier answers and recomputes conditional branches', async () => {
 const seen = []; let branches = 0, reviews = 0;
 const result = await runWizard(async ask => {
  const name = await ask({ key: 'name', label: 'name', defaultValue: 'app' });
  const branch = await ask({ key: 'branch', label: 'branch', defaultValue: 'node', choices: ['node', 'static'] });
  const extra = branch === 'node' ? await ask({ key: 'worker', label: 'worker', defaultValue: 'yes' }) : null;
  await ask({ key: 'review', label: 'review', defaultValue: 'yes' });
  return { name, branch, extra };
 }, async q => {
  seen.push(q.key);
  if (q.key === 'branch') return ++branches === 1 ? 'node' : 'static';
  if (q.key === 'review' && reviews++ === 0) return BACK;
  if (q.key === 'worker' && reviews > 0) return BACK;
  return q.defaultValue;
 });
 assert.deepEqual(result, { name: 'app', branch: 'static', extra: null });
 assert.equal(seen.filter(v => v === 'name').length, 1);
});
test('wizard configures service groups, named instances, processes and networks without writing until confirmed', async t => {
 const root = await mkdtemp(join(tmpdir(), 'ship-wizard-')); t.after(() => rm(root, { recursive: true, force: true }));
 await cp(resolve('examples/node'), root, { recursive: true });
 const before = await readdir(root);
 const appNames = ['events', 'billing-app'];
 const messages = [];
 const opts = await interactiveInitOptions(root, { name: 'billing' }, async q => ({ serviceGroups: 'database,cache,mail', database: 'mysql', cache: 'redis', mail: 'mailpit', addInstance0: 'yes', instanceGroup0: 'database', instanceService0: 'postgres', instanceName0: 'analytics', externalNetwork: 'proxy,metrics', addProcess0: 'yes', processName0: 'events', processCommand0: 'node events.mjs', processPort0: '4000', processRole0: 'websocket', processHealth0: '/ready', processUrl0: 'EVENTS_URL', confirm: 'yes', 'serviceName-mysql': 'billing-db', 'serviceName-postgres-analytics': 'billing-analytics' })[q.key] ?? (q.key === 'serviceName-app' ? appNames.shift() : q.defaultValue), value => messages.push(value));
 assert.deepEqual(appNames, []);
 assert.ok(messages.some(value => value.includes('Example: app=billing-app')));
 assert.deepEqual(await readdir(root), before);
 const config = await initProject(root, opts);
 assert.deepEqual(config.services, { database: 'mysql', cache: 'redis', mail: 'mailpit' });
 assert.equal(config.additionalServices[0].name, 'analytics');
 assert.equal(config.processes.events.http.port, 4000);
 assert.deepEqual(config.externalNetwork, ['proxy', 'metrics']);
 const stored = JSON.parse(await readFile(join(root, 'ship.json')));
 assert.ok(stored.externalNetwork);
 assert.deepEqual(stored.serviceNames, { app: 'billing-app', mysql: 'billing-db', 'postgres-analytics': 'billing-analytics' });
 const compose = await buildProjectCompose(config, root, 'production');
 assert.ok(compose.services['billing-app'].networks.includes('external'));
 assert.ok(compose.services['billing-db']);
 const env = await readFile(join(root, '.env'), 'utf8');
 assert.match(env, /DB_ROOT_PASSWORD=/);
 const production = await readFile(join(root, '.env.production.example'), 'utf8');
 assert.match(production, /DB_ROOT_PASSWORD="CHANGE_ME"/);
 await writeFile(join(root, '.env'), env + '\nCUSTOM_SETTING="keep-me"\n');
 await initProject(root);
 assert.match(await readFile(join(root, '.env'), 'utf8'), /CUSTOM_SETTING="keep-me"/);
 const renamed = await interactiveInitOptions(root, {}, async q => q.key === 'confirm' ? 'yes' : q.key === 'serviceName-app' ? 'billing-api' : q.defaultValue, () => {});
 assert.deepEqual(renamed.serviceNames, { ...stored.serviceNames, app: 'billing-api' });
 const reset = await interactiveInitOptions(root, {}, async q => q.key === 'confirm' ? 'yes' : q.key.startsWith('serviceName-') ? q.key.slice('serviceName-'.length) : q.defaultValue, () => {});
 assert.deepEqual(reset.serviceNames, {});
});
import { run } from '../dist/process.js';
test('automation flags preserve repeated named instances and structured process definitions', { skip: process.env.SHIP_RESTRICTED_TEST === '1' }, async t => {
 const root = await mkdtemp(join(tmpdir(), 'ship-init-flags-')); t.after(() => rm(root, { recursive: true, force: true }));
 await cp(resolve('examples/node'), root, { recursive: true });
 const cli = resolve('dist/cli.js');
 await run([process.execPath, cli, '--project-directory', root, 'init', '--no-interaction', '--name', 'flag-app', '--service', 'mail=mailpit', '--additional-service', 'database=mysql:analytics', '--additional-service', 'database=postgres:reporting', '--network', 'proxy', '--process-definition', 'events={"command":["node","server.mjs"],"http":{"port":4000,"role":"websocket","health":"/"}}'], root, { capture: true });
 let config = JSON.parse(await readFile(join(root, 'ship.json')));
 assert.equal(config.additionalServices.length, 2);
 assert.equal(config.processes.events.http.port, 4000);
 await run([process.execPath, cli, '--project-directory', root, 'init', '--no-interaction', '--service', 'mail=none', '--remove-instance', 'analytics', '--no-network'], root, { capture: true });
 config = JSON.parse(await readFile(join(root, 'ship.json')));
 assert.equal(config.services.mail, undefined);
 assert.deepEqual(config.additionalServices.map(s => s.name), ['reporting']);
 assert.equal(config.externalNetwork, undefined);
 assert.equal(config.processes.events.http.port, 4000);
});
