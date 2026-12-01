import { readFile } from "node:fs/promises";
import { renderTemplates } from "./templates.js";
import { resolveWorkspace } from "./workspaces.js";
import { resolve } from "node:path";
import { exists, parseConfig, projectName, readJson, readManifest } from "./config.js";
import { detectFramework, adapterFor } from "./adapters.js";
import { loadExtensions } from "./extensions.js";
import { DEFAULT_NPM_VERSION, EXACT_VERSION, manifestManager } from "./package-managers.js";
import { defaultDeployment } from "./framework-profiles.js";
import { applicationRoot, containedDirectory, workspacePackages } from "./workspaces.js";
import { planInitProject, type InitOptions } from "./init.js";
import { NAME, NETWORK_NAME, RESERVED } from "./config-rules.js";
import { scriptProcessSuggestions } from "./adapter-capabilities.js";
import { runWizard } from "./wizard.js";
import { ConfigError, ProcessError } from "./errors.js";
import { buildProjectCompose } from "./compose.js";
import { availablePorts, localPortAvailable, portNumber } from "./ports.js";
import { parseEnv } from "./production.js";
import { DOCKER_DIRECTORY, dockerDirectory } from "./layout.js";
import { deploymentLabels, runtimeLabels, serviceGroupLabel, serviceGroups, setupRows } from "./init-summary.js";
import { frameworkGroups, frameworkLabel } from "./framework-choices.js";
import type { table } from "./terminal.js";

export interface InitQuestion {
  key: string;
  label: string;
  defaultValue: string;
  choices?: readonly string[];
  choiceGroups?: readonly { label: string; choices: readonly string[] }[];
  choiceLabels?: Readonly<Record<string, string>>;
  hint?: string;
  emptyValue?: string;
  multiple?: boolean;
  validate?: (value: string) => boolean;
}
export type AskInit = (question: InitQuestion) => Promise<string>;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, fallback = ""): string => typeof value === "string" ? value : fallback;
export const shouldPromptInit = (inputTTY: boolean, outputTTY: boolean, noInteraction: boolean, ci: string | undefined): boolean =>
  inputTTY && outputTTY && !noInteraction && (!ci || ci === "false" || ci === "0");

/** Collect choices without installing dependencies, invoking Docker or writing project files. */
export async function interactiveInitOptions(root: string, supplied: InitOptions, ask: AskInit, inform: (message: string) => void,
  review: typeof table = (title, headers, rows) => inform([title, headers.join(" | "), ...rows.map(row => row.join(" | "))].join("\n"))): Promise<InitOptions> {
  return runWizard(prompt => collectInitOptions(root, supplied, prompt, inform, review), ask);
}
async function collectInitOptions(root: string, supplied: InitOptions, ask: AskInit, inform: (message: string) => void, review: typeof table): Promise<InitOptions> {
  const options = { ...supplied };
  const choose = async (key: string, label: string, fallback: string, choices?: readonly string[], valid?: (value: string) => boolean,
    presentation?: Pick<InitQuestion, "choiceGroups" | "choiceLabels" | "hint" | "emptyValue">): Promise<string> => {
    for (;;) {
      const answer = (await ask({ key, label, defaultValue: fallback, ...(choices ? { choices } : {}), ...(valid ? { validate: valid } : {}), ...presentation })).trim() || fallback;
      if ((!choices || choices.includes(answer)) && (!valid || valid(answer))) return answer;
      inform(choices ? `Choose one of: ${choices.join(", ")}.` : "Enter a valid value.");
    }
  };
  const raw = await exists(resolve(root, "ship.json")) ? await readJson(resolve(root, "ship.json")) : {};
  if (!object(raw)) throw new ConfigError(["ship.json must contain an object."]);
  if (Object.keys(raw).length) parseConfig(raw, root);
  if (options.name === undefined) options.name = await choose("name", "Application name", text(raw.name, projectName(root)), undefined, value => NAME.test(value),
    { hint: "Start with a lowercase letter. Keep the name stable to reuse Docker volumes." });
  const rootManifest = await readManifest(root);
  const declared = manifestManager(rootManifest);
  const existingWorkspace = object(raw.workspace) ? text(raw.workspace.app) : "";
  if (options.workspace === undefined && (rootManifest.workspaces || existingWorkspace || await exists(resolve(root, "pnpm-workspace.yaml")))) {
    const manager = declared?.name ?? (raw.packageManager === "pnpm" || await exists(resolve(root, "pnpm-workspace.yaml")) ? "pnpm" : "npm");
    const packages = await workspacePackages(root, manager, rootManifest);
    if (!packages.length) throw new ConfigError(["No workspace packages were found; check the root workspace patterns and package.json files."]);
    options.workspace = await choose("workspace", "Workspace app path (--workspace)", existingWorkspace || packages[0]!, packages);
  }
  const workspace = parseConfig({ workspace: options.workspace === undefined ? raw.workspace ?? null : { app: options.workspace } }, root).workspace;
  const appRoot = applicationRoot({ workspace }, root);
  if (workspace) await containedDirectory(root, appRoot);
  const manifest = workspace ? await readManifest(appRoot) : rootManifest;
  const registry = await loadExtensions(root, parseConfig({ extensions: raw.extensions }, root).extensions);
  const changedWorkspace = options.workspace !== undefined && options.workspace !== existingWorkspace;
  if (options.framework === undefined) {
    const choiceGroups = frameworkGroups(registry.adapters.keys());
    const choiceLabels = Object.fromEntries([...registry.adapters].map(([key, adapter]) => [key, frameworkLabel(adapter)]));
    options.framework = await choose("framework", "Framework (--framework)",
      (!changedWorkspace ? text(raw.framework) : "") || detectFramework(manifest),
      choiceGroups.flatMap(group => group.choices), undefined, { choiceGroups, choiceLabels });
  }
  const adapter = adapterFor({ framework: options.framework }, registry);
  const inferred = adapter.defaultDeployment ?? defaultDeployment(options.framework);
  const sameFramework = !changedWorkspace && (raw.framework === undefined || raw.framework === options.framework);
  const modes = ["react", "vue", "svelte", "vitepress", "gatsby"].includes(options.framework) ? ["static"]
    : ["generic", "expressjs", "fastify", "nestjs", "hono", "tanstack-start"].includes(options.framework) ? ["node"] : ["node", "static"];
  if (options.deployment === undefined) options.deployment = await choose("deployment", "Production deployment", sameFramework ? text(raw.deployment, inferred) : inferred, modes, undefined,
    { choiceLabels: deploymentLabels, hint: "Choose an application server for server-side code, or static files for prebuilt pages and assets." });
  if (options.javascriptRuntime === undefined && options.deployment === "node" && ["generic", "hono"].includes(options.framework)) {
    options.javascriptRuntime = await choose("javascriptRuntime", "JavaScript server runtime", text(raw.javascriptRuntime, "node"), ["node", "bun"], undefined, { choiceLabels: runtimeLabels });
  }
  if (options.framework === "angular" && options.angularProject === undefined) {
    const angular = await readJson(resolve(appRoot, "angular.json"));
    const projects = object(angular) && object(angular.projects) ? Object.entries(angular.projects)
      .filter(([, value]) => object(value) && value.projectType === "application").map(([key]) => key) : [];
    if (!projects.length) throw new ConfigError(["angular.json has no application projects."]);
    options.angularProject = await choose("angularProject", "Angular application (--angular-project)", text(raw.angularProject, projects[0]!), projects);
  }
  if (options.packageManager === undefined) options.packageManager = await choose("packageManager", "Package manager (--package-manager)",
    text(raw.packageManager) || declared?.name || (await exists(resolve(root, "pnpm-lock.yaml")) ? "pnpm" : await exists(resolve(root, "yarn.lock")) ? "yarn" : "npm"), ["npm", "pnpm", "yarn"]);
  if (options.packageManagerVersion === undefined) options.packageManagerVersion = await choose("packageManagerVersion", "Exact package-manager version (--package-manager-version)",
    (raw.packageManager === options.packageManager ? text(raw.packageManagerVersion) : "") ||
    (declared?.name === options.packageManager ? declared.version : options.packageManager === "npm" ? DEFAULT_NPM_VERSION : ""), undefined,
    value => EXACT_VERSION.test(value));
  const existingServices = object(raw.services) ? raw.services as Record<string, string> : {};
  const providerLabels = Object.fromEntries([...registry.services].map(([key, provider]) => [key, provider.label]));
  const groups = [...new Set([...registry.services.values()].map(s => s.group))];
  const availableGroups = groups.filter(group => !Object.hasOwn(supplied.services ?? {}, group) && !((group === "database" || group === "cache") && supplied[group] !== undefined));
  for (let attempt = 0; ; attempt++) {
    const suffix = attempt || "";
    const categories = availableGroups.length ? await ask({ key: `serviceGroups${suffix}`, label: "Service categories", defaultValue: availableGroups.filter(g => existingServices[g]).join(",") || "none", choices: availableGroups, choiceLabels: serviceGroups, multiple: true,
      hint: "Select the infrastructure your application needs. You can leave this empty for an app-only stack." }) : "none";
    const selectedGroups = categories === "none" || !categories ? [] : categories.split(",").map(v => v.trim());
    if (selectedGroups.some(g => !availableGroups.includes(g))) throw new ConfigError(["Unknown service category."]);
    options.services = { ...(supplied.services ?? existingServices) };
    for (const group of availableGroups) {
      if (!selectedGroups.includes(group)) { delete options.services[group]; continue; }
      const choices = [...registry.services.values()].filter(service => service.group === group).map(service => service.key);
      const provider = await choose(`${group}${suffix}`, `${serviceGroupLabel(group)} provider`, existingServices[group] ?? choices[0]!, [...choices, "none"], undefined, { choiceLabels: providerLabels });
      if (provider === "none") delete options.services[group];
      else options.services[group] = provider;
    }
    const configured = [...Object.values(options.services), supplied.database, supplied.cache].some(value => value && value !== "none");
    if (configured || !availableGroups.length || await choose(`appOnly${suffix}`, "No providers selected", "app only", ["app only", "choose services"]) === "app only") break;
  }
  // Keep database/cache flags authoritative, including their legacy prompt keys.
  for (const group of ["database", "cache"] as const) if (supplied[group] !== undefined) options[group] = supplied[group];
  if (options.database === undefined) options.database = options.services.database ?? "none";
  if (options.cache === undefined) options.cache = options.services.cache ?? "none";
  const additional = Array.isArray(raw.additionalServices) ? raw.additionalServices as import("./contracts.js").AdditionalService[] : [];
  if (supplied.additionalServices !== undefined) options.additionalServices = [...supplied.additionalServices];
  else {
  options.additionalServices = [];
  if (additional.length) {
    const keep = await ask({ key: "keepInstances", label: "Keep named instances", choices: additional.map(s => s.name), defaultValue: additional.map(s => s.name).join(","), multiple: true });
    options.additionalServices = additional.filter(s => keep.split(",").includes(s.name));
  }
  const namedServices = [...registry.services.values()].filter(service => service.supportsNamedInstances !== false);
  const namedGroups = [...new Set(namedServices.map(service => service.group))];
  while (namedGroups.length && await choose(`addInstance${options.additionalServices.length}`, "Add a named service instance?", "no", ["yes", "no"]) === "yes") {
    const i = options.additionalServices.length;
    const group = await choose(`instanceGroup${i}`, "Instance category", namedGroups.includes("database") ? "database" : namedGroups[0]!, namedGroups, undefined, { choiceLabels: serviceGroups });
    const choices = namedServices.filter(s => s.group === group).map(s => s.key);
    const service = await choose(`instanceService${i}`, "Instance provider", choices[0]!, choices, undefined, { choiceLabels: providerLabels });
    const name = await choose(`instanceName${i}`, "Instance name (environment prefix)", "", undefined, v => /^[a-z][a-z0-9_]*$/.test(v) && !options.additionalServices!.some(s => s.name === v));
    options.additionalServices.push({ group, service, name });
  }
  }
  if (options.node === undefined) options.node = await choose("node", "Container Node.js major", text(raw.node, "24"), ["22", "24", "26"]);
  if (options.siloImage === undefined && (options.services.storage === "silo" || options.additionalServices.some(s => s.service === "silo"))) options.siloImage = await choose("siloImage", "Silo image variant", text(raw.siloImage, "standard"), ["standard", "distroless"]);
  if (options.externalNetwork === undefined) {
    const previous = Array.isArray(raw.externalNetwork) ? raw.externalNetwork.join(",") : text(raw.externalNetwork);
    const networks = await choose("externalNetwork", "External networks (comma-separated)", previous || "none", undefined,
      v => v === "none" || v.split(",").every(n => NETWORK_NAME.test(n.trim())), { emptyValue: "none" });
    options.externalNetwork = networks === "none" ? null : [...new Set(networks.split(",").map(v => v.trim()))];
  }
  options.processes = options.processes ?? (object(raw.processes) ? raw.processes as import("./contracts.js").ShipConfig["processes"] : {});
  if (options.deployment === "node") {
    if ((manifest.dependencies?.bullmq || manifest.dependencies?.["@nestjs/bullmq"]) &&
      options.cache !== "redis" && options.cache !== "valkey") {
      inform("BullMQ needs a Redis or Valkey connection. Select one or supply REDIS_URL for your external service.");
    }
    if (Object.keys(options.processes).length && supplied.processes === undefined) {
      const retained = await ask({ key: "keepProcesses", label: "Keep production processes", defaultValue: Object.keys(options.processes).join(","), choices: Object.keys(options.processes), multiple: true });
      options.processes = Object.fromEntries(Object.entries(options.processes).filter(([name]) => retained.split(",").includes(name)));
    }
    const suggestionConfig = parseConfig({ ...raw, framework: options.framework, deployment: options.deployment, javascriptRuntime: options.javascriptRuntime ?? "node", packageManager: options.packageManager, packageManagerVersion: options.packageManagerVersion }, root);
    const suggestions = adapter.suggestProcesses?.(suggestionConfig, manifest) ?? scriptProcessSuggestions(suggestionConfig, manifest);
    for (const [name, suggestion] of Object.entries(suggestions)) {
      if (!Object.hasOwn(options.processes, name) && await choose(`process-${name}`, `Add production process: ${suggestion.label}?`, "no", ["yes", "no"]) === "yes") options.processes = { ...options.processes, [name]: suggestion.definition };
    }
    while (await choose(`addProcess${Object.keys(options.processes).length}`, "Add a custom production process?", "no", ["yes", "no"]) === "yes") {
      const n = Object.keys(options.processes).length;
      const name = await choose(`processName${n}`, "Process name", "", undefined, v => NAME.test(v) && !RESERVED.has(v) && !Object.hasOwn(options.processes!, v));
      const command = await choose(`processCommand${n}`, "Process shell command", "", undefined, v => !!v.trim());
      const port = await choose(`processPort${n}`, "HTTP port (blank for a worker)", "none", undefined,
        v => v === "none" || /^\d+$/.test(v) && Number(v) > 0 && Number(v) <= 65535, { emptyValue: "none" });
      const healthcheck = await choose(`processCheck${n}`, "Health command (optional)", "none", undefined, undefined, { emptyValue: "none" });
      let http: import("./contracts.js").HttpEndpoint | undefined;
      if (port !== "none") {
        const role = await choose(`processRole${n}`, "HTTP role", "site", ["site", "websocket", "dashboard"]);
        const health = await choose(`processHealth${n}`, "HTTP healthy path (optional)", "none", undefined,
          v => v === "none" || v.startsWith("/"), { emptyValue: "none" });
        const urlSetting = await choose(`processUrl${n}`, "Public URL setting name (optional)", "none", undefined,
          v => v === "none" || /^[A-Za-z_][A-Za-z0-9_]*$/.test(v), { emptyValue: "none" });
        http = { port: Number(port), role, health: health === "none" ? null : health, urlSetting: urlSetting === "none" ? null : urlSetting };
      }
      options.processes = { ...options.processes, [name]: { command, ...(http ? { http } : {}), ...(healthcheck === "none" ? {} : { healthcheck }) } };
    }
  }
  if (options.mongodbMode === undefined && (options.database === "mongodb" || (Array.isArray(raw.additionalServices) && raw.additionalServices.some(s => object(s) && s.service === "mongodb")))) {
    options.mongodbMode = await choose("mongodbMode", "MongoDB mode (--mongodb-mode)", text(raw.mongodbMode, "replica-set"), ["replica-set", "standalone"]);
  }
  if (options.serviceNames === undefined) {
    const providers = Object.values({ ...options.services, database: options.database, cache: options.cache }).filter(key => key !== "none");
    const defaults = [...new Set(["app", ...providers, ...options.additionalServices.map(({ service, name }) => `${service}-${name}`)])];
    const previous = object(raw.serviceNames) ? raw.serviceNames : {};
    const occupied = new Set(Object.keys(options.processes));
    const example = options.externalNetwork?.length ? `${options.name}-app` : "my-app";
    inform(`Names must be unique within the project. Example: app=${example}.`);
    options.serviceNames = {};
    for (const key of defaults) {
      const fallback = text(previous[key], key);
      const valid = (value: string) => NAME.test(value) && !occupied.has(value);
      let suggested = valid(fallback) ? fallback : key;
      for (let suffix = 2; !valid(suggested); suffix++) suggested = `${key}-${suffix}`;
      const name = await choose(`serviceName-${key}`, `Compose service name for ${key}`, suggested, undefined, valid);
      occupied.add(name);
      if (name !== key) options.serviceNames[key] = name;
    }
  }
  if (options.portPublishing === undefined) {
    const selections = { development: [] as string[], production: [] as string[] };
    const { config } = await planInitProject(root, { ...options, portPublishing: selections }, registry);
    const original = parseConfig(raw, root);
    const hostPorts = { development: {} as Record<string, string>, production: {} as Record<string, string> };
    for (const environment of ["development", "production"] as const) {
      const model = await buildProjectCompose(config, root, environment, "local", registry, true);
      const candidates = availablePorts(model, environment, config.serviceNames);
      const previous = original.portPublishing?.[environment].map(id => {
        const separator = id.indexOf(":");
        const name = id.slice(0, separator);
        const source = Object.entries(original.serviceNames).find(([, renamed]) => renamed === name)?.[0] ?? name;
        return (config.serviceNames[source] ?? source) + id.slice(separator);
      }) ?? (environment === "development" || config.publishPorts ? [...availablePorts(model, environment, config.serviceNames, true).keys()] : []);
      const selected = (await ask({ key: `ports-${environment}`, label: `Host ports for ${environment}`,
        defaultValue: previous.filter(id => candidates.has(id)).join(",") || "none", choices: [...candidates.keys()], multiple: true,
        hint: environment === "development" ? "Publish ports for tools on this machine. Other containers can use service names on the Docker network."
          : "Published production ports may be public. Leave them clear when a reverse proxy reaches the app on the Docker network.",
        choiceLabels: Object.fromEntries([...candidates].flatMap(([id, port]) => port.label ? [[id, `${port.label} (${id})`]] : [])) })).trim();
      const ids = !selected || selected === "none" ? [] : selected.split(",").map(id => id.trim());
      selections[environment] = ids;
      const path = resolve(root, environment === "development" ? ".env" : ".env.production");
      const saved = parseEnv(await exists(path) ? await readFile(path, "utf8") : "");
      const reserved = new Set<string>();
      for (const id of ids) {
        const port = candidates.get(id);
        if (!port) throw new ConfigError([`Unknown ${environment} published port ${id}.`]);
        if (Object.hasOwn(hostPorts[environment], port.variable)) throw new ConfigError([`Multiple ${environment} ports use ${port.variable}.`]);
        const existing = saved[port.variable];
        const existingNumber = portNumber(existing?.split(":").at(-1));
        const isAvailable = async (number: number): Promise<boolean> => !reserved.has(`${port.protocol}:${number}`) &&
          (environment === "production" || (number === existingNumber && previous.includes(id)) || await localPortAvailable(number, port.protocol));
        let suggested = existingNumber ?? port.defaultPort;
        while (!await isAvailable(suggested)) {
          suggested = suggested % 65535 + 1;
          if (suggested === (existingNumber ?? port.defaultPort)) throw new ConfigError([`No ${port.protocol.toUpperCase()} host ports available for ${id}.`]);
        }
        for (let attempt = 0; ; attempt++) {
          const fallback = suggested === existingNumber && existing ? existing : String(suggested);
          const answer = await choose(`host-port-${environment}-${id}${attempt ? `-retry-${attempt}` : ""}`, `Host port for ${id} (${port.variable})`, fallback,
            undefined, value => portNumber(value) !== undefined || (value === existing && existingNumber !== undefined));
          const number = portNumber(answer.split(":").at(-1))!;
          if (!await isAvailable(number)) { inform(`Port ${number}/${port.protocol} is already in use.`); continue; }
          reserved.add(`${port.protocol}:${number}`);
          hostPorts[environment][port.variable] = answer;
          break;
        }
      }
    }
    options.portPublishing = selections;
    options.hostPorts = hostPorts;
  }
  const { config } = await planInitProject(root, options, registry);
  const rows = setupRows(config, registry);
  if (config.portPublishing) {
    rows.push(["Development host ports", config.portPublishing.development.join(", ") || "None"]);
    rows.push(["Production host ports", config.portPublishing.production.join(", ") || "None"]);
  }
  review("Review setup", ["Setting", "Selection"], rows);
  const templates = await renderTemplates(config, await resolveWorkspace(config, root), registry);
  const changes: string[] = ["ship.json", "ship launcher", ".dockerignore", ".gitignore", "development and production environment files"];
  const currentDirectory = dockerDirectory(root);
  for (const [name, content] of Object.entries(templates)) {
    const path = resolve(root, currentDirectory, name);
    if (!await exists(path)) changes.push(`create ${DOCKER_DIRECTORY}/${name}`);
    else if (await readFile(path, "utf8") !== content) changes.push(`${options.force || name === "ship.schema.json" ? "update" : "preserve edited"} ${DOCKER_DIRECTORY}/${name}`);
  }
  inform(`Files: ${changes.join(", ")}.`);
  if (typeof raw.name === "string" && raw.name !== config.name) inform(`WARNING: changing name from ${raw.name} to ${config.name} creates a different Docker project and volume prefix. Existing data remains under the old identity; migrate it explicitly before deploying.`);
  inform(options.force ? "--force will replace generated templates, including edited templates." : "Edited templates are preserved; --force is required to replace them.");
  if (await choose("confirm", "Write ship.json and generated files?", "no", ["yes", "no"]) !== "yes") throw new ProcessError("Initialization cancelled; no files written.", 130);
  return options;
}

export { terminalInitPrompter } from "./terminal-prompts.js";
