#!/usr/bin/env node
import { mutagenEnabled, requireMutagen, startSync, stopSync } from "./sync.js";
import { switchPackageManager } from "./switch-manager.js";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { interactiveInitOptions, shouldPromptInit, terminalInitPrompter } from "./interactive.js";
import { inspectProject } from "./doctor.js";
import { initProject, type InitOptions } from "./init.js";
import { printInitSummary } from "./init-summary.js";
import { exists, parseConfig, readJson, readConfig, readManifest } from "./config.js";
import { loadExtensions } from "./extensions.js";
import { composePrefix, loadProject } from "./project.js";
import { buildProjectCompose, selections } from "./compose.js";
import { adapterProductionProblems, productionProblems, productionWarnings } from "./production.js";
import { assembleRelease, buildProduction, productionImageOwners, VERSION } from "./release.js";
import { buildImages, run, runPullArgs, startBuiltStack } from "./process.js";
import { ConfigError, ProcessError } from "./errors.js";
import { buildContextProblems, buildSecretProblems } from "./build-environment.js";
import { scriptCommand } from "./package-managers.js";
import { applicationRoot } from "./workspaces.js";
import { NODE_MINIMUMS } from "./images.js";
import { nodeRuntimeProblem } from "./runtime-version.js";
import { startupTimeout, waitForStack } from "./runtime.js";
import { prepareDevelopmentRun } from "./development-run.js";
import { builtinAdapters } from "./adapters.js";
import { frameworkGroups } from "./framework-choices.js";
import { detail, diagnostics, failure, heading, paint, success, table, terminalText } from "./terminal.js";

const initUsage = `[--database PROVIDER|none] [--cache PROVIDER|none] [--force]
       [--framework NAME] [--package-manager npm|pnpm|yarn]
       [--package-manager-version VERSION] [--no-interaction]
       [--deployment node|static] [--runtime node|bun] [--angular-project NAME]
       [--mongodb-mode standalone|replica-set] [--workspace PATH]
       [--name NAME] [--node MAJOR] [--service GROUP=PROVIDER ...]
       [--additional-service GROUP=PROVIDER:NAME ...] [--remove-instance NAME ...]
       [--process NAME=COMMAND ...] [--process-definition NAME=JSON ...]
       [--network NAME ... | --no-network]
       [--publish-development SERVICE:PORT ... | none]
       [--publish-production SERVICE:PORT ... | none]
       [--deploy-command COMMAND ...] [--silo-image standard|distroless] [--no-host-user]`;

const helpGroups: Record<string, readonly (readonly [name: string, description: string, arguments?: string])[]> = {
  "Project setup": [
    ["init", "Configure your project and publish Docker files.", initUsage],
    ["package-manager", "Switch or update the project's package manager.", "TOOL[@VERSION] [--yes] [--force]"],
  ],
  Development: [
    ["up", "Build and start the development stack."],
    ["down", "Stop the stack. Use --volumes to remove its volumes.", "[--volumes]"],
    ["ps", "List development containers and published ports.", "[OPTIONS] [SERVICE...]"],
    ["run", "Run a command in a disposable setup container.", "[--env NAME=value] [--] COMMAND..."],
    ["exec", "Execute a command in a running container.", "SERVICE COMMAND..."],
    ["shell", "Open a shell in a running container.", "[SERVICE]"],
    ["logs", "Show or follow container logs.", "[SERVICE] [-f|--follow]"],
    ["db", "Open the selected database client.", "[INSTANCE]"],
    ["npm", "Run npm in the app container.", "ARGUMENTS..."],
    ["pnpm", "Run pnpm in the app container.", "ARGUMENTS..."],
    ["yarn", "Run Yarn in the app container.", "ARGUMENTS..."],
    ["bun", "Run Bun in a Bun app container.", "ARGUMENTS..."],
    ["test", "Run the configured browser test tool after ship up.", "[-- ARGUMENTS...]"],
  ],
  Troubleshooting: [
    ["check", "Validate project files and both Compose models without Docker."],
    ["doctor", "Inspect Docker and service health with recovery hints.", "[--json]"],
  ],
  Production: [
    ["build", "Build the project's production images.", "[--no-cache]"],
    ["release", "Export a portable Docker release under dist/ship/TAG.", "--tag TAG [--no-env] [--force]"],
  ],
  "Command-line tools": [
    ["help", "List commands or show help for one command.", "[COMMAND]"],
  ],
};
const helpByCommand = new Map(Object.values(helpGroups).flat().map(([name, description, args]) => [name, { description, args }]));
const commandStyle = ["bold", "magentaBright"] satisfies Parameters<typeof paint>[0];

function printHelp(command?: string): void {
  const highlightFlags = (text: string) => text.replace(/--[a-z][a-z-]*|(?<![\w-])-[a-zA-Z]\b/g, flag => paint("cyanBright", flag));
  const usage = paint(["bold", "cyan"], "Usage:");
  if (command) {
    const entry = helpByCommand.get(command);
    if (!entry) throw new ConfigError([`Unknown command ${command}. Run ship --help.`]);
    console.log(`${usage} ship ${paint(commandStyle, command)}${entry.args ? ` ${highlightFlags(entry.args)}` : ""}\n\n${entry.description}`);
    if (command === "init") {
      heading("Framework adapters");
      for (const { label, choices } of frameworkGroups(builtinAdapters.keys())) {
        console.log(`  ${paint("cyanBright", label)}`);
        console.log(`    ${choices.join(", ")}`);
      }
    }
    return;
  }
  console.log(paint(["bold", "cyanBright"], `JavaScript Ship ${VERSION}`));
  console.log(`\n${usage} ship [OPTIONS] COMMAND [arguments]`);
  heading("Global options");
  const globalOptions = [
    ["--project-directory PATH", "Use the specified project directory."],
    ["-v, --verbose", "Stream image build output."],
    ["-V, --version", "Show the installed version."],
    ["-h, --help", "Show command help."],
  ] as const;
  for (const [flags, description] of globalOptions) {
    console.log(`  ${highlightFlags(flags.padEnd(26))}${description}`);
  }
  const width = Math.max(...[...helpByCommand.keys()].map(name => name.length));
  for (const [group, commands] of Object.entries(helpGroups)) {
    heading(group);
    for (const [name, description] of commands) {
      console.log(`  ${paint(commandStyle, name)}${" ".repeat(width - name.length + 2)}${highlightFlags(description)}`);
    }
  }
}

function options(args: string[], definitions: Record<string, { type: "string" | "boolean"; multiple?: boolean }>): Record<string, string | string[] | boolean | undefined> {
  return parseArgs({ args, options: definitions, strict: true, allowPositionals: false }).values as Record<string, string | string[] | boolean | undefined>;
}
function noArgs(args: string[]): void { if (args.length) throw new ConfigError([`Unexpected arguments: ${args.join(" ")}`]); }

async function main(argv: string[]): Promise<void> {
  const runtimeProblem = nodeRuntimeProblem(process.versions.node, NODE_MINIMUMS);
  if (runtimeProblem) throw new ConfigError([runtimeProblem]);
  let root = process.cwd();
  let verbose = false;
  while (["--project-directory", "--verbose", "-v"].includes(argv[0] ?? "")) {
    if (argv[0] === "--project-directory") {
      if (!argv[1]) throw new ConfigError(["--project-directory requires a path."]);
      root = resolve(argv[1]); argv = argv.slice(2);
    } else {
      verbose = true;
      argv = argv.slice(1);
    }
  }
  const command = argv[0] ?? "--help", args = argv.slice(1);
  if (["--help", "-h", "help"].includes(command)) {
    if (args.length > 1) throw new ConfigError(["Usage: ship help [COMMAND]"]);
    printHelp(args[0]); return;
  }
  if (["--version", "-V"].includes(command)) { console.log(VERSION); return; }
  if (!helpByCommand.has(command)) throw new ConfigError([`Unknown command ${command}. Run ship --help.`]);
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!) && !["npm", "pnpm", "yarn", "bun"].includes(command)) {
    printHelp(command); return;
  }
  if (command === "init") {
    const opts = options(args, { database: { type: "string" }, cache: { type: "string" }, framework: { type: "string" },
      "package-manager": { type: "string" }, "package-manager-version": { type: "string" }, deployment: { type: "string" }, runtime: { type: "string" },
      "angular-project": { type: "string" }, "mongodb-mode": { type: "string" }, workspace: { type: "string" }, name: { type: "string" }, node: { type: "string" }, "silo-image": { type: "string" }, "no-host-user": { type: "boolean" },
      service: { type: "string", multiple: true }, "additional-service": { type: "string", multiple: true }, "remove-instance": { type: "string", multiple: true }, "process-definition": { type: "string", multiple: true }, "no-network": { type: "boolean" }, process: { type: "string", multiple: true }, network: { type: "string", multiple: true }, "deploy-command": { type: "string", multiple: true }, "publish-development": { type: "string", multiple: true }, "publish-production": { type: "string", multiple: true }, force: { type: "boolean" }, "no-interaction": { type: "boolean" } });
    let initOptions: InitOptions = { ...(typeof opts.database === "string" ? { database: opts.database } : {}),
      ...(typeof opts.cache === "string" ? { cache: opts.cache } : {}), ...(typeof opts.framework === "string" ? { framework: opts.framework } : {}),
      ...(typeof opts["package-manager"] === "string" ? { packageManager: opts["package-manager"] } : {}),
      ...(typeof opts["package-manager-version"] === "string" ? { packageManagerVersion: opts["package-manager-version"] } : {}),
      ...(typeof opts.deployment === "string" ? { deployment: opts.deployment } : {}),
      ...(typeof opts.runtime === "string" ? { javascriptRuntime: opts.runtime } : {}),
      ...(typeof opts["angular-project"] === "string" ? { angularProject: opts["angular-project"] } : {}),
      ...(typeof opts["mongodb-mode"] === "string" ? { mongodbMode: opts["mongodb-mode"] } : {}), ...(typeof opts.workspace === "string" ? { workspace: opts.workspace } : {}), force: opts.force === true };
    for (const key of ["name", "node"] as const) if (typeof opts[key] === "string") initOptions[key] = opts[key];
    if (typeof opts["silo-image"] === "string") initOptions.siloImage = opts["silo-image"];
    if (opts["no-host-user"] === true) initOptions.hostUser = false;
    const pairs = (value: unknown, label: string): Record<string, string> => Object.fromEntries((Array.isArray(value) ? value : []).map((entry: string) => {
      const index = entry.indexOf("=");
      if (index < 1 || index === entry.length - 1) throw new ConfigError([`${label} requires NAME=VALUE.`]);
      return [entry.slice(0, index), entry.slice(index + 1)];
    }));
    if (opts.service) initOptions.services = { ...parseConfig(await exists(resolve(root, "ship.json")) ? await readJson(resolve(root, "ship.json")) : {}, root).services, ...pairs(opts.service, "--service") };
    const current = parseConfig(await exists(resolve(root, "ship.json")) ? await readJson(resolve(root, "ship.json")) : {}, root);
    const developmentPorts = opts["publish-development"];
    const productionPorts = opts["publish-production"];
    if (Array.isArray(developmentPorts) || Array.isArray(productionPorts)) {
      if (!current.portPublishing && (!Array.isArray(developmentPorts) || !Array.isArray(productionPorts))) {
        throw new ConfigError(["Specify both --publish-development and --publish-production when first configuring explicit ports. Use none for an empty list."]);
      }
      const ports = (specified: unknown, defaults: string[] = []) =>
        Array.isArray(specified) ? (specified.length === 1 && specified[0] === "none" ? [] : specified) : defaults;
      initOptions.portPublishing = { development: ports(developmentPorts, current.portPublishing?.development), production: ports(productionPorts, current.portPublishing?.production) };
    }
    if (opts.process) initOptions.processes = { ...current.processes, ...pairs(opts.process, "--process") };
    if (opts["process-definition"]) {
      const definitions = pairs(opts["process-definition"], "--process-definition");
      try { initOptions.processes = { ...current.processes, ...initOptions.processes, ...Object.fromEntries(Object.entries(definitions).map(([name, value]) => [name, JSON.parse(value) as import("./contracts.js").ProcessConfig])) }; }
      catch { throw new ConfigError(["--process-definition requires NAME=JSON with a command/health/http definition."]); }
    }
    if (opts["additional-service"] || opts["remove-instance"]) {
      const additions = (Array.isArray(opts["additional-service"]) ? opts["additional-service"] : []).flatMap(value => Object.entries(pairs([value], "--additional-service"))).map(([group, value]) => {
        const [service, name, extra] = value.split(":");
        if (!service || !name || extra) throw new ConfigError(["--additional-service requires GROUP=PROVIDER:NAME."]);
        return { group, service, name };
      });
      const removed = Array.isArray(opts["remove-instance"]) ? opts["remove-instance"] : [];
      initOptions.additionalServices = [...current.additionalServices.filter(s => !removed.includes(s.name)), ...additions];
    }
    if (opts["no-network"] === true) initOptions.externalNetwork = null;
    if (Array.isArray(opts.network)) initOptions.externalNetwork = opts.network;
    if (Array.isArray(opts["deploy-command"])) initOptions.deployCommands = opts["deploy-command"];
    if (shouldPromptInit(!!process.stdin.isTTY, !!process.stdout.isTTY, opts["no-interaction"] === true, process.env.CI)) {
      const terminal = await terminalInitPrompter();
      try { initOptions = await interactiveInitOptions(root, initOptions, terminal.ask, terminal.inform, table); }
      finally { terminal.close(); }
    }
    heading("Preparing Ship project files…");
    await initProject(root, initOptions, undefined, { complete: printInitSummary });
    return;
  }
  if (command === "doctor") {
    const opts = options(args, { json: { type: "boolean" } });
    const { report, project, checks, services } = await inspectProject(root, run);
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else {
      heading("Ship doctor");
      table("Project", ["Setting", "Value"], [...project, ["Ship", `js-ship ${VERSION}`]]);
      table("System checks", ["Check", "Status", "Details"], checks.map(check => [check.name, check.status.toUpperCase(), check.message]));
      if (services.length) table("Development services", ["Service", "State", "Health", "Image or build source", "Published ports"],
        services.map(service => [service.name, service.state, service.health, service.source, service.ports]));
      const attention = report.checks.filter(check => check.status !== "ok");
      if (attention.length) {
        heading("Needs attention");
        for (const check of attention) {
          const status = paint(check.status === "error" ? "red" : "yellow", check.status.toUpperCase());
          console.log(`  ${status} ${paint("bold", check.name)} · ${check.message}`);
          if (check.hint) detail(check.hint);
        }
      } else {
        console.log();
        success("Every service is running.");
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === "package-manager") {
    const parsed = parseArgs({ args, options: { yes: { type: "boolean" }, force: { type: "boolean" } }, allowPositionals: true, strict: true });
    if (parsed.positionals.length !== 1) throw new ConfigError(["Usage: ship package-manager npm|pnpm|yarn[@EXACT_VERSION] [--yes] [--force]"]);
    const canPrompt = shouldPromptInit(!!process.stdin.isTTY, !!process.stdout.isTTY, false, process.env.CI);
    await switchPackageManager(root, parsed.positionals[0]!, run, { yes: parsed.values.yes === true, force: parsed.values.force === true, verbose,
      ...(canPrompt ? { confirm: async (message: string) => { const terminal = await terminalInitPrompter("Ship · Switch package manager"); try { return await terminal.ask({ key: "switch", label: message, defaultValue: "no", choices: ["yes", "no"] }) === "yes"; } finally { terminal.close(); } } } : {}) });
    success("Package manager updated.");
    detail("Review and commit the manifest and lockfile changes, then run \`ship up\` to rebuild the development image.");
    return;
  }
  const load = async () => {
    const registry = await loadExtensions(root, (await readConfig(root)).extensions);
    return { registry, config: await loadProject(root, registry) };
  };
  if (command === "check") {
    noArgs(args);
    heading("Ship configuration check");
    let problems: readonly string[];
    let warnings: string[] = [];
    try {
      const { config, registry } = await load();
      await buildProjectCompose(config, root, "development", "local", registry);
      const model = await buildProjectCompose(config, root, "production", "local", registry);
      problems = [...await adapterProductionProblems(config, root, registry), ...await productionProblems(model, root), ...await buildContextProblems(root), ...await buildSecretProblems(config, root)];
      warnings = await productionWarnings(config, root);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      problems = error.problems;
    }
    diagnostics("Problems", problems);
    diagnostics("Warnings", warnings);
    if (problems.length) {
      failure(`${problems.length} problem${problems.length === 1 ? "" : "s"} found.`);
      process.exitCode = 1;
      return;
    }
    success("Configuration, project files and both Compose models are valid.");
    return;
  }
  const { registry, config } = await load();
  const app = config.serviceNames.app ?? "app";
  if (command === "build") {
    const opts = options(args, { "no-cache": { type: "boolean" } });
    const model = await buildProduction(root, config, run, "local", { noCache: opts["no-cache"] === true, registry, verbose });
    table("Production images built", ["Image", "Services"], [...productionImageOwners(model).keys()].map(image =>
      [image, Object.keys(model.services).filter(service => model.services[service]!.image === image).join(", ")]));
    return;
  }
  if (command === "release") {
    const opts = options(args, { tag: { type: "string" }, "no-env": { type: "boolean" }, force: { type: "boolean" } });
    if (typeof opts.tag !== "string" && shouldPromptInit(!!process.stdin.isTTY, !!process.stdout.isTTY, false, process.env.CI)) {
      const terminal = await terminalInitPrompter("Ship · Create a release");
      try { opts.tag = await terminal.ask({ key: "tag", label: "Release tag", defaultValue: "", hint: "Use a Docker tag, for example v1.0.0." }); } finally { terminal.close(); }
    }
    if (typeof opts.tag !== "string") throw new ConfigError(["release requires --tag TAG."]);
    const destination = await assembleRelease(root, config, opts.tag, run, registry, { noEnv: opts["no-env"] === true, force: opts.force === true, verbose });
    success(`Release written to ${terminalText(destination)}`);
    if (process.stdout.isTTY) detail("Copy the release directory to the Docker host and follow the instructions in its README.md.");
    return;
  }
  if (command === "run") {
    const env: string[] = [];
    while (args[0] === "--env") {
      const setting = args[1];
      if (!setting || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(setting)) throw new ConfigError(["ship run --env requires NAME=value."]);
      env.push(setting);
      args.splice(0, 2);
    }
    if (args[0] === "--") args.shift();
    if (!args[0] || args[0].startsWith("-")) throw new ConfigError(["Usage: ship run [--env NAME=value] [--] COMMAND [ARGUMENTS...]"]);
    const execute = await prepareDevelopmentRun(root, config, registry, run, verbose);
    await execute(args, { env, tty: !!process.stdin.isTTY && !!process.stdout.isTTY });
    return;
  }
  const { prefix, model } = await composePrefix(root, config, "development", "local", { refreshApp: command === "up", registry });
  if (command === "up") {
    noArgs(args);
    const problems = [...await buildContextProblems(root), ...await buildSecretProblems(config, root, true)];
    if (problems.length) throw new ConfigError(problems);
    const sync = mutagenEnabled();
    const timeout = startupTimeout(model);
    if (sync) await requireMutagen(root, run);
    await buildImages([...prefix, "--progress", "plain", "build"], root, run, `Building development images for ${config.name}…`, verbose);
    await startBuiltStack(prefix, root, startup => run([...startup, "up", "--no-build", "-d",
      ...(sync ? [] : ["--wait", "--wait-timeout", String(Math.ceil(timeout / 1000))])], root));
    if (sync) await startSync(prefix, root, app, run);
    const requirePort = config.portPublishing?.development.includes(`${app}:${config.port}`) ?? true;
    const expected = Object.keys(model.services).filter(service => !model.services[service]!.profiles);
    const port = await waitForStack(prefix, root, app, config.port, run, timeout, requirePort, expected);
    success(port === null ? `Ready: ${app} on the Docker network (port ${config.port})` : `Ready: http://127.0.0.1:${port}`); return;
  }
  if (command === "down") {
    const opts = options(args, { volumes: { type: "boolean" } });
    await stopSync(root, run);
    await run([...prefix, "down", ...(opts.volumes ? ["--volumes"] : [])], root);
    if (process.stdout.isTTY) success(opts.volumes ? "Development stack stopped and its Compose volumes removed." : "Development stack stopped.");
    return;
  }
  if (command === "ps") {
    await run([...prefix, "ps", "--all", ...args], root);
    return;
  }
  const exec = [...prefix, "exec", ...(!process.stdin.isTTY || !process.stdout.isTTY ? ["-T"] : [])];
  const applicationCommand = (target: string, argv: readonly string[]) => [...exec, target,
    ...(target === app ? ["node", "/usr/local/bin/ship-app-entrypoint.mjs"] : []), ...argv];
  if (command === "test") {
    const tool = selections(config, "development", root, registry).find(s => s.definition.group === "testing" && !s.context.envPrefix);
    if (!tool) throw new ConfigError(["Select a testing service with ship init or run your package's test script with ship npm/pnpm/yarn."]);
    if (process.stdout.isTTY && process.stderr.isTTY) heading(`Ship tests · ${terminalText(tool.definition.label)}`, process.stderr);
    const forwarded = args[0] === "--" ? args.slice(1) : args;
    if (tool.definition.key === "cypress") {
      await buildImages([...prefix, "--progress", "plain", "build", tool.context.serviceName], root, run, `Building the Cypress image for ${config.name}…`, verbose);
      const pull = await runPullArgs(prefix, root, tool.context.serviceName);
      await run([...prefix, "run", ...pull, "--rm", "--no-deps", ...(!process.stdin.isTTY ? ["-T"] : []), "--entrypoint", "sh", tool.context.serviceName, "-c", 'set -eu; if [ ! -e /e2e/node_modules/cypress ]; then ln -s /usr/local/lib/node_modules/cypress /e2e/node_modules/cypress; fi; exec cypress run "$@"', "ship-cypress", ...forwarded], root);
    } else if (tool.definition.key === "playwright") await run(applicationCommand(app, [config.packageManager, "exec", ...(config.packageManager === "npm" ? ["--"] : []), "playwright", "test", ...forwarded]), root);
    else {
      const manifest = await readManifest(applicationRoot(config, root));
      if (!manifest.scripts?.["test:e2e"]) throw new ConfigError(["For Selenium, define a test:e2e package script using selenium-webdriver or WebdriverIO and SELENIUM_REMOTE_URL."]);
      await run(applicationCommand(app, scriptCommand(config, "test:e2e", forwarded)), root);
    }
    return;
  }
  if (command === "npm" || command === "pnpm" || command === "yarn") {
    if (command !== config.packageManager) throw new ConfigError([`This project selects ${config.packageManager}; use ship ${config.packageManager} to keep its lockfile authoritative.`]);
    await run(applicationCommand(app, [...(config.build.npmrc ? ["env", "NPM_CONFIG_USERCONFIG=/run/secrets/ship_npmrc"] : []), command, ...args]), root); return;
  }
  if (command === "exec") {
    if (args.length < 2 || args[0]!.startsWith("-")) throw new ConfigError(["Usage: ship exec SERVICE COMMAND [ARGUMENTS...]" ]);
    await run(applicationCommand(args[0]!, args.slice(1)), root); return;
  }
  if (command === "bun") {
    if (config.javascriptRuntime !== "bun") throw new ConfigError(["Select the Bun runtime with ship init --runtime bun first."]);
    await run(applicationCommand(app, ["bun", ...args]), root); return;
  }
  if (command === "shell") {
    if (args.length > 1 || args[0]?.startsWith("-")) throw new ConfigError(["Usage: ship shell [SERVICE]"]);
    await run(applicationCommand(args[0] ?? app, ["sh"]), root); return;
  }
  if (command === "logs") {
    const values = parseArgs({ args, options: { follow: { type: "boolean", short: "f" } }, allowPositionals: true });
    if (values.positionals.length > 1) throw new ConfigError(["Usage: ship logs [SERVICE] [-f]"]);
    if (process.stdout.isTTY && process.stderr.isTTY) {
      heading(`Ship logs · ${terminalText(values.positionals[0] ?? "All services")}`, process.stderr);
      if (values.values.follow) detail("Following new output. Press Ctrl+C to stop.", process.stderr);
    }
    await run([...prefix, "logs", ...(values.values.follow ? ["-f"] : []), ...values.positionals], root); return;
  }
  if (command === "db") {
    if (args.length > 1 || args[0]?.startsWith("-")) throw new ConfigError(["Usage: ship db [INSTANCE]"]);
    const selected = selections(config, "development", root, registry).find(s => s.definition.group === "database" &&
      (args[0] ? s.context.envPrefix === `${args[0].toUpperCase()}_` : s.context.envPrefix === ""));
    if (!selected?.definition.databaseShell) throw new ConfigError(["No matching database selected."]);
    await run([...exec, selected.context.serviceName, ...selected.definition.databaseShell(selected.context)], root);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof ConfigError && error.problems.length > 1) {
    diagnostics("Problems", error.problems);
    failure(`${error.problems.length} problems found.`);
  } else failure(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof ProcessError ? error.exitCode : 1;
});
