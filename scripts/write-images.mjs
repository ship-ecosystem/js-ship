import { readFile, writeFile } from 'node:fs/promises';
const root = new URL('../', import.meta.url);
const catalog = {};
for (const line of (await readFile(new URL('images/Dockerfile', root), 'utf8')).split(/\r?\n/)) {
  if (!line.trim() || line.startsWith('#')) continue;
  const match = /^FROM (\S+) AS ([a-z0-9]+)$/.exec(line);
  if (!match || Object.hasOwn(catalog, match[2])) throw new Error('Expected unique FROM <image> AS <key> catalog entries.');
  catalog[match[2]] = match[1];
}
const keys = ['node22', 'node24', 'node26', 'nginx', 'postgres', 'redis', 'mongo'];
if (JSON.stringify(Object.keys(catalog).sort()) !== JSON.stringify([...keys, 'bun'].sort())) throw new Error('Review the runtime policy before changing the image catalog keys.');
const bunImage = catalog.bun;
if (!/^oven\/bun:\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/.test(bunImage ?? '')) throw new Error('Bun must use an exact digest-pinned runtime image.');
const images = {}, floors = {};
for (const key of keys) {
  const image = catalog[key];
  if (typeof image !== 'string' || !/^[a-z0-9][a-z0-9/._-]*:[A-Za-z0-9._-]+@sha256:[a-f0-9]{64}(?![\s\S])/.test(image)) throw new Error(`Invalid digest-pinned image: ${key}`);
  images[key] = image;
  if (key.startsWith('node')) {
    const version = /^node:(\d+\.\d+\.\d+)-bookworm-slim@/.exec(image)?.[1];
    if (!version || !version.startsWith(key.slice(4) + '.')) throw new Error(`Node image must stay in its reviewed major: ${key}`);
    floors[key.slice(4)] = version;
  }
}
async function writeChanged(path, text) {
  const url = new URL(path, root);
  if (await readFile(url, 'utf8').catch(() => '') !== text) await writeFile(url, text);
}
await writeChanged('src/images.ts', `// Generated from images/Dockerfile by npm run build. Edit the catalog instead.\nexport const IMAGES = ${JSON.stringify(images, null, 2)} as const;\nexport const NODE_MINIMUMS: Readonly<Record<string, string>> = ${JSON.stringify(floors, null, 2)};\nexport const BUN_IMAGE = ${JSON.stringify(bunImage)};\n`);
const engines = { node: Object.values(floors).map(version => `^${version}`).join(' || ') };
for (const file of ['package.json', 'package-lock.json']) {
  const data = JSON.parse(await readFile(new URL(file, root), 'utf8'));
  if (file === 'package.json') data.engines = engines;
  else data.packages[''].engines = engines;
  await writeChanged(file, JSON.stringify(data, null, 2) + '\n');
}

const serviceImages = {};
for (const line of (await readFile(new URL('images/services/Dockerfile', root), 'utf8')).split(/\r?\n/)) {
  if (!line.trim() || line.startsWith('#')) continue;
  const match = /^FROM ([a-z0-9][a-z0-9/._-]*:[A-Za-z0-9._-]+(?:@sha256:[a-f0-9]{64})?) AS ([a-z0-9]+)$/.exec(line);
  if (!match || Object.hasOwn(serviceImages, match[2])) throw new Error('Portable image catalog needs unique literal tagged FROM entries.');
  serviceImages[match[2]] = match[1];
}
if (serviceImages.silodistroless !== serviceImages.silo + '-distroless') throw new Error('Review both Silo variants together.');
if (!/:v[0-9.]+-/.test(serviceImages.playwright ?? '')) throw new Error('Playwright image must encode the matching server package version.');
await writeChanged('src/service-images.ts', `// Generated from images/services/Dockerfile; review provider image changes before release.\nexport const SERVICE_IMAGES = ${JSON.stringify(serviceImages, null, 2)} as const;\n`);
