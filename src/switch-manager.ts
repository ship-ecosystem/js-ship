import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { exists, parseConfig, readConfig, readManifest } from "./config.js";
import { ConfigError } from "./errors.js";
import { renderTemplates } from "./templates.js";
import { resolveWorkspace } from "./workspaces.js";
import { loadExtensions } from "./extensions.js";
import { DEFAULT_NPM_VERSION, EXACT_VERSION, packageManagers } from "./package-managers.js";
import { initProject } from "./init.js";
import type { PackageManagerName } from "./contracts.js";
import type { Runner } from "./process.js";
import { prepareDevelopmentRun } from "./development-run.js";
import { dockerDirectory } from "./layout.js";

export interface SwitchOptions { yes?: boolean; force?: boolean; verbose?: boolean; confirm?: (message: string) => Promise<boolean> }
/** Stage dependency changes in a disposable container; keep the running app's volumes intact. */
export async function switchPackageManager(root: string, target: string, runner: Runner, options: SwitchOptions = {}): Promise<void> {
  const match = /^(npm|pnpm|yarn)(?:@(.+))?$/.exec(target);
  if (!match) throw new ConfigError(["Usage: ship package-manager npm|pnpm|yarn[@EXACT_VERSION] [--yes] [--force]"]);
  const config = await readConfig(root), manifest = await readManifest(root);
  const name = match[1] as PackageManagerName;
  const version = match[2] ?? (name === config.packageManager ? config.packageManagerVersion : name === "npm" ? DEFAULT_NPM_VERSION : "");
  if (!EXACT_VERSION.test(version)) throw new ConfigError(["Supply an exact stable package-manager version; latest and ranges are not reproducible."]);
  parseConfig({ ...config, packageManager: name, packageManagerVersion: version }, root);
  const registry = await loadExtensions(root, config.extensions);
  const directory = dockerDirectory(root);
  const oldTemplates = await renderTemplates(config, await resolveWorkspace(config, root), registry, directory);
  if (!options.force) for (const [file, expected] of Object.entries(oldTemplates)) {
    const path = resolve(root, directory, file);
    if (file !== "ship.schema.json" && await exists(path) && await readFile(path, "utf8") !== expected) throw new ConfigError([`${directory}/${file} has custom edits. Back them up and use --force to regenerate templates during the package-manager switch.`]);
  }
  const foreign = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"].filter(file => file !== packageManagers[name].lockfile);
  const removed: string[] = [];
  for (const file of foreign) if (await exists(resolve(root, file))) removed.push(file);
  const message = `Switch to ${name}@${version}; replace ${removed.join(", ") || "no foreign lockfiles"}, reinstall container dependencies and regenerate Ship templates${options.force ? " (including custom edits)" : ""}?`;
  if (!options.yes && !await options.confirm?.(message)) throw new ConfigError(["Package-manager switch cancelled; no files changed. Use --yes for automation after reviewing the lockfile changes."]);
  const execute = await prepareDevelopmentRun(root, config, registry, runner, options.verbose);
  const files = ["package.json", "ship.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", ".yarnrc.yml", ".env", ".env.example", ".env.production", ".env.production.example", ".gitignore", ".dockerignore", ...Object.keys(oldTemplates).map(file => `${directory}/${file}`)];
  const backup = new Map<string, { bytes: Buffer; mode: number } | null>();
  for (const file of files) {
    const path = resolve(root, file);
    backup.set(path, await exists(path) ? { bytes: await readFile(path), mode: (await stat(path)).mode & 0o777 } : null);
  }
  try {
    const distribution = name === "yarn" ? "@yarnpkg/cli-dist" : name;
    await writeFile(resolve(root, "package.json"), JSON.stringify({ ...manifest, packageManager: `${name}@${version}` }, null, 2) + "\n");
    if (name === "yarn") {
      const path = resolve(root, ".yarnrc.yml");
      const text = await exists(path) ? await readFile(path, "utf8") : "";
      if (/^nodeLinker:/m.test(text) && !/^nodeLinker:\s*['"]?node-modules['"]?\s*(?:#.*)?$/m.test(text)) throw new ConfigError(["Existing .yarnrc.yml chooses another linker; set nodeLinker: node-modules before switching."]);
      if (!/^nodeLinker:/m.test(text)) await writeFile(path, `${text}${text && !text.endsWith("\n") ? "\n" : ""}nodeLinker: node-modules\n`);
    }
    for (const file of removed) await rm(resolve(root, file));
    const install = name === "npm" ? ["npm", "install", "--no-audit", "--no-fund"] : name === "pnpm" ? ["pnpm", "install", "--no-frozen-lockfile", "--force"] : ["env", "YARN_NODE_LINKER=node-modules", "YARN_ENABLE_IMMUTABLE_INSTALLS=false", "yarn", "install"];
    await execute(["sh", "-eu", "-c", [
      'distribution="$1"; shift',
      'prefix=$(mktemp -d)',
      'npm install --prefix "$prefix" --engine-strict --no-audit --no-fund ' + (name === "pnpm" ? '--allow-scripts=pnpm ' : '') + '"$distribution"',
      'export PATH="$prefix/node_modules/.bin:$PATH"',
      'exec "$@"',
    ].join("\n"), "ship-package-manager", `${distribution}@${version}`, ...install], { atProjectRoot: true, temporaryDependencies: true });
    if (!await exists(resolve(root, packageManagers[name].lockfile))) throw new ConfigError([`${name} did not create ${packageManagers[name].lockfile}; manifests will be restored.`]);
    await initProject(root, { packageManager: name, packageManagerVersion: version, force: true }, registry);
  } catch (error) {
    for (const [path, entry] of backup) {
      if (entry === null) await rm(path, { force: true });
      else await writeFile(path, entry.bytes, { mode: entry.mode });
    }
    throw error;
  }
}
