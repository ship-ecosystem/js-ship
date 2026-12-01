import type { ExtensionRegistry, ShipConfig } from "./contracts.js";
import { buildContextProblems, buildSecretProblems } from "./build-environment.js";
import { ConfigError } from "./errors.js";
import { composePrefix } from "./project.js";
import { buildImages, runPullArgs, type Runner } from "./process.js";
import { resolveWorkspace } from "./workspaces.js";

interface DevelopmentRunOptions {
  env?: readonly string[];
  verbose?: boolean;
  tty?: boolean;
  atProjectRoot?: boolean;
  temporaryDependencies?: boolean;
}

/** Build once before setup code changes the lockfile or workspace metadata. */
export async function prepareDevelopmentRun(root: string, config: ShipConfig, registry: ExtensionRegistry, runner: Runner,
  verbose = false): Promise<(argv: readonly string[], options?: DevelopmentRunOptions) => Promise<string>> {
  const problems = [...await buildContextProblems(root), ...await buildSecretProblems(config, root, true)];
  if (problems.length) throw new ConfigError(problems);
  const app = config.serviceNames.app ?? "app";
  const { prefix } = await composePrefix(root, config, "development", "local", { registry });
  const packages = await resolveWorkspace(config, root);
  await buildImages([...prefix, "--progress", "plain", "build", app], root, runner, `Building development image for ${config.name}…`, verbose);
  const pull = await runPullArgs(prefix, root, app, runner);
  return (argv, options = {}) => runner([...prefix, "run", ...pull, "--rm", "--no-deps",
    ...(options.tty ? [] : ["-T"]),
    ...(options.atProjectRoot ? ["--workdir", "/app"] : []),
    ...options.env?.flatMap(setting => ["--env", setting]) ?? [],
    "--volume", `${root}:/app`,
    ...(options.temporaryDependencies ? ["", ...packages.map(path => `/${path}`)].flatMap(path => ["--volume", `/app${path}/node_modules`]) : []),
    "--entrypoint", "node", app, "/usr/local/bin/ship-app-entrypoint.mjs",
    ...(config.build.npmrc ? ["env", "NPM_CONFIG_USERCONFIG=/run/secrets/ship_npmrc"] : []),
    ...argv], root);
}
