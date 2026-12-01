import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { run } from '../dist/process.js';
const ptyProbe = String.raw`
import os,pty,select,signal,sys,time,json,fcntl,termios,struct
settings=json.loads(sys.argv[4])
pid,fd=pty.fork()
if pid==0:
 fcntl.ioctl(1,termios.TIOCSWINSZ,struct.pack("HHHH",40,settings.get('width',120),0,0))
 os.chdir(sys.argv[2]); env=dict(os.environ); env['TERM']='xterm-256color'; env['CI']='false'; env.pop('NO_COLOR',None)
 if settings.get('noColor'): env['NO_COLOR']='1'
 os.execve(sys.argv[1],[sys.argv[1],sys.argv[3],settings.get('command','init'),*settings.get('args',[])],env)
buffer=b''; cursor=0
try:
 def wait_for(text):
  global buffer,cursor
  deadline=time.time()+15
  while time.time()<deadline:
   if text in buffer[cursor:]: cursor=len(buffer); return
   if select.select([fd],[],[],0.1)[0]:
    try: buffer+=os.read(fd,65536)
    except OSError: break
  raise RuntimeError('prompt missing: '+text.decode()+' '+repr(buffer[-1000:]))
 for label,answer in settings.get('answers',[]):
  wait_for(label.encode()); os.write(fd,answer.encode())
 deadline=time.time()+10; status=None
 while time.time()<deadline:
  if select.select([fd],[],[],0.1)[0]:
   try: buffer+=os.read(fd,65536)
   except OSError: pass
  ended,status=os.waitpid(pid,os.WNOHANG)
  if ended: break
 else: raise RuntimeError('command did not exit')
 while select.select([fd],[],[],0)[0]:
  try: buffer+=os.read(fd,65536)
  except OSError: break
 print(json.dumps({'exit':os.waitstatus_to_exitcode(status),'output':buffer.decode(errors='replace')}))
finally:
 try: os.kill(pid,signal.SIGKILL)
 except ProcessLookupError: pass
 os.close(fd)
`;
const skipPty = { skip: process.platform !== 'linux' || process.env.SHIP_RESTRICTED_TEST === '1' };
const probe = async (root, settings) => JSON.parse(await run([
 'python', '-c', ptyProbe, process.execPath, root, resolve('dist/cli.js'), JSON.stringify(settings),
], root, { capture: true }));
const footerLine = (width, text) => `\x1b[40;1H\x1b[2K${' '.repeat(Math.floor((width - text.length) / 2))}\x1b[2m${text}`;

test('Ctrl+U goes back without a menu option and Ctrl+C cancels without project writes', skipPty, async t => {
 const root = await mkdtemp(join(tmpdir(), 'ship-terminal-')); t.after(() => rm(root, { recursive: true, force: true }));
 await cp(resolve('examples/node'), root, { recursive: true });
 const before = await readdir(root);
 for (const noColor of [false, true]) {
  const result = await probe(root, { noColor, answers: [['Application name', '\r'], ['Framework', '\x15'], ['Application name', '\x03']] });
  assert.equal(result.exit, 130);
  assert.doesNotMatch(result.output, /← Back/);
  if (!noColor) {
   assert.match(result.output, /\x1b\[\?1049h.*\x1b\[r\x1b\[\?25h\x1b\[\?1049l/s);
   assert.ok(result.output.includes(footerLine(120, '↑↓ Move · Enter Continue · Ctrl+U Back · Ctrl+C Cancel')));
  }
 }
 assert.deepEqual(await readdir(root), before);
});

test('init renders a review and a persistent, redacted summary in rich and plain terminals', skipPty, async t => {
 const args = ['--name', 'ship-terminal', '--database', 'postgres', '--node', '24',
  '--package-manager', 'npm', '--package-manager-version', '12.2.2', '--runtime', 'node', '--deployment', 'node',
  '--publish-development', 'app:3000', '--publish-production', 'none'];
 for (const { noColor, width } of [{ noColor: false, width: 100 }, { noColor: false, width: 44 }, { noColor: true, width: 44 }]) {
  const root = await mkdtemp(join(tmpdir(), 'ship-terminal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(resolve('examples/node'), root, { recursive: true });
  if (width === 44) await writeFile(join(root, 'ship.json'), JSON.stringify({ externalNetwork: 'previous-network' }));
  await writeFile(join(root, '.env'), 'DB_HOST=old-db\nDB_PASSWORD=private-development-value\nCUSTOM_URL=https://user:private-url-value@example.test/\n');
  await writeFile(join(root, '.env.production'), 'CYPRESS_BASE_URL=https://private-removed-value.example.test/\n');
  const result = await probe(root, { args, width, noColor, answers: [
   ['Framework', '\r'],
   ['Service categories', noColor ? '1\r' : ' \r'],
   ['Cache provider', noColor ? 'None\r' : '\x1b[A\r'],
   ['Add a named service instance?', '\r'],
   ['External networks', width === 44 ? '\x01\x0b\r' : '\r'],
   ['Add a custom production process?', '\r'],
   ['Compose service name for app', '\r'],
   ['Compose service name for postgres', '\r'],
   ['Write ship.json and generated files?', noColor ? 'yes\r' : '\x1b[A\r'],
  ] });
  assert.equal(result.exit, 0, stripVTControlCharacters(result.output));
  const screenEnd = result.output.indexOf('\x1b[?1049l');
  assert.equal(screenEnd === -1, noColor);
  assert.equal(/\x1b\[[\d;]*m/.test(result.output), !noColor);
  const output = stripVTControlCharacters(result.output);
  assert.match(output, /Generic Node\.js application/);
  assert.match(output, /Full-stack web apps[\s\S]*Frontend apps[\s\S]*Static site generators[\s\S]*VitePress[^\r\n]*\r?\n[^\r\n]*Gatsby[\s\S]*Backends and APIs/);
  assert.match(output, /Review setup/);
  assert.match(output, /Cache provider[\s\S]*\bNone\b[\s\S]*Add a named service instance/);
  assert.doesNotMatch(output, /← Back|External networks \(comma-separated\)[^\r\n]*\bnone\b/i);
  const config = JSON.parse(await readFile(join(root, 'ship.json'), 'utf8'));
  assert.equal(config.externalNetwork, undefined);
  assert.deepEqual(config.services, { database: 'postgres' });
  assert.doesNotMatch(output, /private-(development|url|removed)-value/);
  const summary = noColor ? result.output : result.output.slice(screenEnd);
  if (!noColor) {
   const guide = width === 100 ? '↑↓ Move · Space Toggle · Enter Continue · Ctrl+U Back · Ctrl+C Cancel' : 'Ctrl+U Back · Ctrl+C Cancel';
   assert.ok(result.output.includes(footerLine(width, guide)));
   assert.match(summary, /\x1b\[1m\x1b\[96mAPP_PORT/);
   assert.match(summary, /\x1b\[1m\x1b\[92mAdded/);
   assert.match(summary, /\x1b\[1m\x1b\[93mDB_HOST/);
   assert.match(summary, /\x1b\[1m\x1b\[93mUpdated/);
   assert.match(summary, /\x1b\[1m\x1b\[91mCYPRESS_BASE_URL/);
   assert.match(summary, /\x1b\[1m\x1b\[91mRemoved/);
  }
  for (const text of ['Project setup', 'Published ports', 'None', 'APP_PORT', '3000', '******', 'Updated', 'Removed',
   'Suggested application dependencies', 'Initialized ship.json', 'Next steps', 'CHANGE_ME']) assert.ok(summary.includes(text), text);
 }
});

test('help colors command names only when terminal colors are enabled', skipPty, async () => {
 const cwd = process.cwd();
 const rich = await probe(cwd, { command: '--help' });
 const plain = await probe(cwd, { command: '--help', noColor: true });
 const usage = await probe(cwd, { command: 'help', args: ['logs'] });
 const initUsage = await probe(cwd, { command: 'help', args: ['init'], noColor: true });
 for (const result of [rich, plain, usage]) assert.equal(result.exit, 0);
 for (const command of ['init', 'package-manager', 'logs', 'check', 'release']) {
  assert.ok(rich.output.includes(`\x1b[1m\x1b[95m${command}\x1b[39m`), command);
 }
 assert.match(usage.output, /ship \x1b\[1m\x1b\[95mlogs/);
 assert.match(usage.output, /\x1b\[96m--follow/);
 assert.equal(initUsage.exit, 0);
 assert.match(initUsage.output, /Static site generators\r?\n    vitepress, gatsby, astro/);
 assert.doesNotMatch(plain.output, /config:test/);
 assert.doesNotMatch(plain.output, /\x1b\[/);
 assert.equal(stripVTControlCharacters(rich.output), plain.output);
 const piped = await run([process.execPath, resolve('dist/cli.js'), '--help'], cwd, { capture: true });
 assert.equal(piped, plain.output.replaceAll('\r', ''));
});

test('check groups a project error and the old alias is unavailable', skipPty, async t => {
 const root = await mkdtemp(join(tmpdir(), 'ship-terminal-check-'));
 t.after(() => rm(root, { recursive: true, force: true }));
 const check = await probe(root, { command: 'check' });
 assert.equal(check.exit, 1);
 assert.match(check.output, /Ship configuration check/);
 assert.match(check.output, /\x1b\[1m\x1b\[91mProblems/);
 assert.match(check.output, /1 problem found/);
 const alias = await probe(root, { command: 'config:test' });
 assert.equal(alias.exit, 1);
 assert.match(alias.output, /Unknown command config:test/);
});
