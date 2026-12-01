import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { exists, parseConfig, readJson, readManifest } from "./config.js";
import { ConfigError } from "./errors.js";
import { adapterFor, detectFramework } from "./adapters.js";
import { buildProjectCompose } from "./compose.js";
import { loadExtensions } from "./extensions.js";
import type { AdditionalService, Command, ExtensionRegistry, ProcessConfig, ProjectManifest, ShipConfig } from "./contracts.js";
import { DEFAULT_NPM_VERSION, detectPackageManager, EXACT_VERSION, manifestManager, packageManagerProblems } from "./package-managers.js";
import { renderTemplates, templateProblems } from "./templates.js";
import { angularSettings } from "./angular.js";
import { applicationRoot, containedDirectory, resolveWorkspace } from "./workspaces.js";
import { writeProjectEnvironment } from "./environment.js";
import { BUILD_EXCLUSIONS } from "./build-environment.js";
import { defaultDeployment } from "./framework-profiles.js";
import { DOCKER_DIRECTORY, copyLegacyTemplates, publishLauncher, relocateDockerReferences } from "./layout.js";
import type { InitSummary } from "./init-summary.js";

export interface InitOptions { force?: boolean; database?: string; cache?: string; framework?: string; packageManager?: string; packageManagerVersion?: string; deployment?: string; angularProject?: string; mongodbMode?: string; workspace?: string; name?: string; node?: string; siloImage?: string; hostUser?: boolean; publishPorts?: boolean;
  javascriptRuntime?: string;
  portPublishing?: NonNullable<ShipConfig["portPublishing"]>; hostPorts?: Record<"development" | "production", Record<string, string>>;
  services?: Record<string, string>; additionalServices?: AdditionalService[]; processes?: Record<string, ProcessConfig>; externalNetwork?: string | string[] | null; serviceNames?: Record<string, string>; deployCommands?: Command[] }
export async function projectProblems(config: ShipConfig, root: string, registry?: ExtensionRegistry): Promise<string[]> {
  registry ??= await loadExtensions(root, config.extensions);
  await resolveWorkspace(config, root);
  const appRoot = applicationRoot(config, root);
  const manifest = await readManifest(appRoot);
  const rootManifest = config.workspace ? await readManifest(root) : manifest;
  const problems = adapterFor(config, registry).validate(config, manifest);
  if (adapterFor(config, registry).packaging(config).kind === "static" && config.serverEntry !== null) problems.push("serverEntry applies only to Node deployment.");
  problems.push(...await packageManagerProblems(config, rootManifest, root));
  if (config.framework === "angular") {
    const expected = await angularSettings(appRoot, config.angularProject, config.deployment);
    if (config.outputDirectory !== expected.outputDirectory || config.serverEntry !== expected.serverEntry) problems.push("Angular output paths differ from angular.json production settings. Update ship.json or run ship init --force.");
  }
  return problems;
}

async function appendRules(path: string, rules: readonly string[]): Promise<void> {
  const current = await exists(path) ? await readFile(path, "utf8") : "";
  const lines = new Set(current.split(/\r?\n/));
  const missing = rules.filter(rule => !lines.has(rule));
  if (missing.length) await writeFile(path, `${current}${current && !current.endsWith("\n") ? "\n" : ""}\n# JavaScript Ship\n${missing.join("\n")}\n`);
}

export async function planInitProject(root: string, options: InitOptions = {}, registry?: ExtensionRegistry): Promise<{
  config: ShipConfig; registry: ExtensionRegistry; existing: Record<string, unknown>; manifests: ProjectManifest[];
}> {
  const rootManifest = await readManifest(root);
  const path = resolve(root, "ship.json");
  const raw = await exists(path) ? await readJson(path) : {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(["ship.json must contain an object."]);
  const existing = raw as Record<string, unknown>;
  const extensions = parseConfig({ extensions: existing.extensions }, root).extensions;
  registry ??= await loadExtensions(root, extensions);
  const workspace = parseConfig({ workspace: options.workspace === undefined ? existing.workspace ?? null : { ...((existing.workspace ?? {}) as object), app: options.workspace } }, root).workspace;
  const appRoot = applicationRoot({ workspace }, root);
  if (workspace) await containedDirectory(root, appRoot);
  const manifest = workspace ? await readManifest(appRoot) : rootManifest;
  const changedWorkspace = options.workspace !== undefined && options.workspace !== (existing.workspace as { app?: unknown } | null)?.app;
  const framework = options.framework ?? (changedWorkspace ? undefined : existing.framework) ?? detectFramework(manifest);
  if (typeof framework !== "string") throw new ConfigError(["framework must be a string."]);
  const changedFramework = changedWorkspace || (options.framework !== undefined && existing.framework !== undefined && options.framework !== existing.framework);
  const adapter = adapterFor({ framework }, registry);
  const inferredDeployment = adapter.defaultDeployment ?? defaultDeployment(framework);
  const deployment = options.deployment ?? (changedFramework ? inferredDeployment : existing.deployment) ?? inferredDeployment;
  if (deployment !== "node" && deployment !== "static") throw new ConfigError(["deployment must be node or static."]);
  const defaults = { ...adapter.defaults(manifest, deployment),
    ...(framework === "angular" ? await angularSettings(appRoot, options.angularProject ?? existing.angularProject, deployment) : {}) };
  const declared = manifestManager(rootManifest);
  const managerName = options.packageManager ?? existing.packageManager ?? declared?.name;
  const managerVersion = options.packageManagerVersion ?? existing.packageManagerVersion ??
    (declared && declared.name === managerName ? declared.version : managerName === "npm" ? DEFAULT_NPM_VERSION : undefined);
  const detected = managerName === undefined ? await detectPackageManager(root, rootManifest) : null;
  if (managerName !== undefined && managerName !== "npm" && managerName !== "pnpm" && managerName !== "yarn") throw new ConfigError(["--package-manager must be npm, pnpm or yarn."]);
  if ((managerName === "pnpm" || managerName === "yarn") && (typeof managerVersion !== "string" || !EXACT_VERSION.test(managerVersion))) throw new ConfigError([`Pin ${managerName} with package.json packageManager or --package-manager-version VERSION.`]);
  const services = { ...((options.services ?? existing.services ?? {}) as Record<string, string>) };
  for (const key of ["database", "cache"] as const) {
    const value = options[key];
    if (value === "none") delete services[key];
    else if (value !== undefined) services[key] = value;
  }
  for (const [group, value] of Object.entries(services)) if (value === "none") delete services[group];
  const switching = changedFramework ||
    (options.deployment !== undefined && options.deployment !== (existing.deployment ?? inferredDeployment)) ||
    (options.angularProject !== undefined && existing.angularProject !== undefined && options.angularProject !== existing.angularProject);
  const data = { ...defaults, ...existing, extensions, workspace, framework, services,
    ...(switching || (options.force && framework === "angular") ? defaults : {}), deployment,
    ...(switching && framework !== "angular" ? { serverEntry: null } : {}),
    ...(options.mongodbMode ? { mongodbMode: options.mongodbMode } : {}),
    javascriptRuntime: options.javascriptRuntime ?? (switching && !["generic", "hono"].includes(framework) ? undefined : existing.javascriptRuntime),
    packageManager: managerName ?? detected!.name, packageManagerVersion: managerVersion ?? detected?.version,
    scripts: switching ? defaults.scripts : { ...defaults.scripts, ...((existing.scripts ?? {}) as object) } };
  for (const key of ["name", "node", "siloImage", "hostUser", "publishPorts", "portPublishing", "additionalServices", "processes", "externalNetwork", "serviceNames", "deployCommands"] as const) {
    if (options[key] !== undefined) Object.assign(data, { [key]: options[key] });
  }
  const config = parseConfig(data, root);
  const problems = await projectProblems(config, root, registry);
  if (!options.force) problems.push(...await templateProblems(config, root, registry));
  await buildProjectCompose(config, root, "development", "local", registry);
  await buildProjectCompose(config, root, "production", "local", registry);
  if (problems.length) throw new ConfigError(problems);
  return { config, registry, existing, manifests: workspace ? [rootManifest, manifest] : [rootManifest] };
}

export async function initProject(root: string, options: InitOptions = {}, registry?: ExtensionRegistry,
  report?: ((message: string) => void) | { complete(summary: InitSummary): void | Promise<void> }): Promise<ShipConfig> {
  const { config, registry: selectedRegistry, existing, manifests } = await planInitProject(root, options, registry);
  const requiredEnv = adapterFor(config, selectedRegistry).describeRelease?.(config, root)?.requiredEnv ?? [];
  // All validation happens before publishing any files.
  const migrated = await copyLegacyTemplates(root);
  await mkdir(resolve(root, DOCKER_DIRECTORY), { recursive: true });
  for (const [filename, contents] of Object.entries(await renderTemplates(config, await resolveWorkspace(config, root), selectedRegistry))) {
    const destination = resolve(root, DOCKER_DIRECTORY, filename);
    if (filename === "ship.schema.json" || options.force || !(await exists(destination))) {
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, contents, { mode: filename.endsWith(".sh") ? 0o755 : 0o644 });
    } else if (migrated) {
      const previous = await readFile(destination, "utf8");
      const updated = relocateDockerReferences(previous, DOCKER_DIRECTORY);
      if (updated !== previous) await writeFile(destination, updated);
    }
  }
  if (migrated && config.framework === "gatsby") for (const extension of ["js", "cjs", "mjs", "ts"]) {
    const filename = resolve(applicationRoot(config, root), `gatsby-config.${extension}`);
    if (!await exists(filename)) continue;
    const previous = await readFile(filename, "utf8");
    const next = previous.replace(/(['"])((?:\.\.?\/)+)ship\/gatsby-adapter\.cjs\1/g, `$1$2${DOCKER_DIRECTORY}/gatsby-adapter.cjs$1`);
    if (previous !== next) await writeFile(filename, next);
  }
  const schema = !existing.$schema || existing.$schema === "./ship/ship.schema.json" ? `./${DOCKER_DIRECTORY}/ship.schema.json` : existing.$schema;
  await writeFile(resolve(root, "ship.json"), JSON.stringify({ $schema: schema, ...config, ...(config.externalNetwork === null ? { externalNetwork: undefined } : {}) }, null, 2) + "\n");
  await appendRules(resolve(root, ".dockerignore"), [".ship-secrets", "**/.npmrc", "**/.env", "**/.env.*", "**/node_modules", "**/.yarn/cache", "**/.yarn/unplugged", "**/.yarn/install-state.gz", "**/.yarn/build-state.yml", "**/.pnp.*", "node_modules", "dist/ship", ".git", ".env", ".env.*", "!.env.example", "*.tgz", ".npmrc", "docker/ship-legacy", `${DOCKER_DIRECTORY}/.gatsby-static.json`]);
  const ignorePath = resolve(root, ".dockerignore");
  const ignore = await readFile(ignorePath, "utf8");
  const active = ignore.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  const lastNegation = active.reduce((last, line, index) => line.startsWith("!") ? index : last, -1);
  if (BUILD_EXCLUSIONS.some(rule => active.lastIndexOf(rule) <= lastNegation)) {
    await writeFile(ignorePath, `${ignore}\n# Keep credential exclusions after negation rules.\n${BUILD_EXCLUSIONS.join("\n")}\n`);
  }
  await appendRules(resolve(root, ".gitignore"), [".ship-secrets/", ".npmrc", "node_modules/", ".env", ".env.*", "!.env.example", "!.env.production.example", "dist/ship/", "docker/ship-legacy/", `${DOCKER_DIRECTORY}/.gatsby-static.json`, `${DOCKER_DIRECTORY}/docker-compose.generated.yml`, `${DOCKER_DIRECTORY}/docker-compose.production.yml`]);
  const development = await buildProjectCompose(config, root, "development", "local", selectedRegistry);
  const production = await buildProjectCompose(config, root, "production", "local", selectedRegistry);
  const updates = await writeProjectEnvironment(root, development, production, config.serviceNames.app ?? "app", requiredEnv, options.hostPorts);
  if (typeof report === "function") for (const { file, added, updated, removed } of updates) {
    const details = Object.entries({ added, updated, removed }).filter(([, keys]) => keys.length).map(([action, keys]) => `${action} ${keys.join(", ")}`);
    if (details.length) report(`${relative(root, file)} · ${details.join(" · ")}`);
  }
  await publishLauncher(root);
  if (report && typeof report !== "function") {
    const packages = new Set(manifests.flatMap(manifest => [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]));
    await report.complete({ config, registry: selectedRegistry, updates, development, production, packages });
  }
  return config;
}
