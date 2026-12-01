import { basename } from "node:path";
import type { ComposeModel, ExtensionRegistry, FrameworkAdapter, ShipConfig } from "./contracts.js";
import type { EnvironmentUpdate } from "./environment.js";
import { availablePorts } from "./ports.js";
import { detail, heading, success, table } from "./terminal.js";

export interface InitSummary {
  config: ShipConfig;
  registry: ExtensionRegistry;
  updates: EnvironmentUpdate[];
  development: ComposeModel;
  production: ComposeModel;
  packages: ReadonlySet<string>;
}

export const serviceGroups: Readonly<Record<string, string>> = {
  database: "Database", cache: "Cache", mail: "Mail", storage: "Object storage",
  queue: "Message broker", search: "Search", testing: "Browser testing",
  "queue-dashboard": "Queue dashboard", broadcasting: "Real-time broadcasting",
};

export const deploymentLabels = { node: "Application server", static: "Static files" };
export const runtimeLabels = { node: "Node.js", bun: "Bun" };
const frameworkNames = new Map([
  ["next", "Next.js"], ["nuxt", "Nuxt"], ["sveltekit", "SvelteKit"], ["astro", "Astro"],
  ["angular", "Angular"], ["tanstack-start", "TanStack Start"], ["gatsby", "Gatsby"],
]);

export function frameworkLabel(adapter: FrameworkAdapter): string {
  return adapter.label === adapter.key ? frameworkNames.get(adapter.key) ?? adapter.label : adapter.label;
}

export function setupRows(config: ShipConfig, registry: ExtensionRegistry): [string, string][] {
  const networks = config.externalNetwork;
  const adapter = registry.adapters.get(config.framework);
  const renamed = Object.entries(config.serviceNames).map(([key, name]) => `${key} → ${name}`);
  return [
    ["Project", config.name],
    ["Application directory", config.workspace?.app ?? "."],
    ["Framework", adapter ? frameworkLabel(adapter) : config.framework],
    ["Production deployment", deploymentLabels[config.deployment]],
    ["Application runtime", `${runtimeLabels[config.javascriptRuntime]}${config.javascriptRuntime === "node" ? ` ${config.node}` : ""}`],
    ["Package manager", `${config.packageManager}@${config.packageManagerVersion}`],
    ["Services", Object.entries(config.services).map(([group, key]) =>
      `${serviceGroupLabel(group)} · ${registry.services.get(key)?.label ?? key}`).join(", ") || "None"],
    ["Named instances", config.additionalServices.map(({ name, service }) =>
      `${name} (${registry.services.get(service)?.label ?? service})`).join(", ") || "None"],
    ["Production processes", Object.keys(config.processes).join(", ") || "None"],
    ["External networks", (Array.isArray(networks) ? networks.join(", ") : networks) || "None"],
    ...(renamed.length ? [["Compose service names", renamed.join(", ")] as [string, string]] : []),
  ];
}

export function serviceGroupLabel(group: string): string {
  return Object.hasOwn(serviceGroups, group) ? serviceGroups[group]! : group;
}

const serviceClients: Readonly<Record<string, readonly string[]>> = {
  postgres: ["pg", "postgres"], mysql: ["mysql2"], mariadb: ["mariadb", "mysql2"], mongodb: ["mongodb", "mongoose"],
  sqlserver: ["mssql", "tedious"], redis: ["redis", "ioredis"], valkey: ["redis", "ioredis"], rabbitmq: ["amqplib"],
  garage: ["@aws-sdk/client-s3"], seaweedfs: ["@aws-sdk/client-s3"], rustfs: ["@aws-sdk/client-s3"], silo: ["@aws-sdk/client-s3"],
  playwright: ["@playwright/test", "playwright"], cypress: ["cypress"], selenium: ["selenium-webdriver", "webdriverio"],
  "bull-board": ["bullmq"], meilisearch: ["meilisearch"], elasticsearch: ["@elastic/elasticsearch"], typesense: ["typesense"],
};

export function printInitSummary({ config, registry, updates, development, production, packages }: InitSummary): void {
  table("Project setup", ["Setting", "Selection"], setupRows(config, registry));
  table("Published ports", ["Environment", "Service and container port", "Host setting"], (["development", "production"] as const).flatMap(environment => {
    const isDevelopment = environment === "development";
    const label = isDevelopment ? "Development" : "Production";
    const ports = availablePorts(isDevelopment ? development : production, environment, config.serviceNames, true);
    return ports.size ? [...ports].map(([target, port]) => [label, target, port.variable]) : [[label, "None", "—"]];
  }));
  for (const { file, settings } of updates) {
    if (settings.length) table(basename(file), ["Key", "Value", "Used for", "Status"],
      settings.map(({ key, value, purpose, status }) => [key, value, purpose, status]));
  }
  const dependencies = [...new Set([...Object.values(config.services), ...config.additionalServices.map(entry => entry.service)])].flatMap(key => {
    const clients = Object.hasOwn(serviceClients, key) ? serviceClients[key] : undefined;
    return clients && !clients.some(client => packages.has(client))
      ? [[registry.services.get(key)?.label ?? key, clients.join(" or ")]] : [];
  });
  if (dependencies.length) {
    table("Suggested application dependencies", ["Service", "Package"], dependencies);
    detail(`Add the clients your application uses with \`ship ${config.packageManager} ${config.packageManager === "npm" ? "install" : "add"} PACKAGE\` after starting the stack.`);
  }
  console.log();
  success("Initialized ship.json and docker/ship/.");
  heading("Next steps");
  detail("Run \`ship up\` to start the development stack.");
  detail("Use \`ship ps\` for container status, \`ship logs -f\` to follow logs, or \`ship doctor\` to troubleshoot.");
  if (updates.some(({ file, settings }) => basename(file) === ".env.production" && settings.some(setting => setting.value === "CHANGE_ME"))) {
    detail("Replace CHANGE_ME values in .env.production before building or releasing.");
  }
}
