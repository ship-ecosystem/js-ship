import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { buildProjectCompose, render } from "./compose.js";
import { exists, readConfig } from "./config.js";
import { projectProblems } from "./init.js";
import { ConfigError } from "./errors.js";
import { loadExtensions } from "./extensions.js";
import type { ExtensionRegistry, ComposeModel, Environment, ShipConfig } from "./contracts.js";
import { adapterFor } from "./adapters.js";
import { templateProblems } from "./templates.js";
import { dockerDirectory } from "./layout.js";

export async function loadProject(root: string, registry?: ExtensionRegistry): Promise<ShipConfig> {
  const config = await readConfig(root);
  registry ??= await loadExtensions(root, config.extensions);
  const problems = await projectProblems(config, root, registry);
  problems.push(...await templateProblems(config, root, registry));
  problems.push(...await generatedFileProblems(config, root, registry));
  if (problems.length) throw new ConfigError(problems);
  return config;
}

export async function generatedFileProblems(config: ShipConfig, root: string, registry: ExtensionRegistry): Promise<string[]> {
  const problems: string[] = [];
  const directory = dockerDirectory(root);
  const mongo = Object.values(config.services).includes("mongodb") || config.additionalServices.some(s => s.service === "mongodb");
  for (const filename of [...Object.keys(registry.templates), "Dockerfile", "runtime-version.mjs", "check-runtime.mjs", "dev-entrypoint.sh", "app-entrypoint.mjs", "prepare-output.mjs", "output.json",
    ...(config.framework === "gatsby" ? ["gatsby-adapter.cjs"] : []),
    ...((Object.values(config.services).includes("garage") || config.additionalServices.some(s => s.service === "garage")) ? ["garage/Dockerfile", "garage/garage.toml"] : []),
    ...(mongo ? ["mongodb/Dockerfile", "mongodb/entrypoint.sh", "mongodb/bootstrap.sh", "mongodb/bootstrap.js", "mongodb/health.js", "mongodb/app-user.js"] : []),
    ...(adapterFor(config, registry).packaging(config).kind === "static" ? ["nginx.conf"] : [])]) {
    if (!(await exists(resolve(root, directory, filename)))) problems.push(`${directory}/${filename} is missing; run ship init.`);
  }
  return problems;
}

export async function composePrefix(root: string, config: ShipConfig, environment: Environment, tag = "local", options: { refreshApp?: boolean; registry?: ExtensionRegistry } = {}): Promise<{ prefix: string[]; model: ComposeModel }> {
  const model = await buildProjectCompose(config, root, environment, tag, options.registry);
  if (environment === "development" && options.refreshApp) {
    // Dependency proxies can mutate node_modules without changing the startup manifest.
    // Recreate only app on every explicit up so its frozen install is never bypassed.
    model.services[config.serviceNames.app ?? "app"]!.labels = { "io.ship.dev-start": randomUUID() };
  }
  const directory = resolve(root, dockerDirectory(root));
  const filename = resolve(directory, environment === "development" ? "docker-compose.generated.yml" : "docker-compose.production.yml");
  const contents = render(model);
  if (!await exists(filename) || await readFile(filename, "utf8") !== contents) {
    await mkdir(directory, { recursive: true });
    await writeFile(filename, contents);
  }
  return { prefix: ["docker", "compose", ...await composeFileArguments(root, environment, filename)], model };
}

/** Ordered exactly as development commands select overrides; never writes files. */
export async function developmentOverrideFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const name of ["docker-compose.override.yml", "compose.override.yaml"]) {
    const path = resolve(root, name);
    if (await exists(path)) files.push(path);
  }
  return files;
}

/** Shared file/env selection for normal commands and stdin-based diagnostics. */
export async function composeFileArguments(root: string, environment: Environment, filename: string): Promise<string[]> {
  const args = ["--project-directory", root];
  const env = resolve(root, environment === "development" ? ".env" : ".env.production");
  if (await exists(env)) args.push("--env-file", env);
  args.push("-f", filename);
  if (environment === "development") {
    const [override] = await developmentOverrideFiles(root);
    if (override) args.push("-f", override);
  }
  return args;
}
