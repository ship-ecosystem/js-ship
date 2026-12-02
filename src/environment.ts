import { mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ComposeModel } from "./contracts.js";
import { exists } from "./config.js";
import { parseEnv } from "./production.js";
import { availablePorts, portNumber } from "./ports.js";

export function* composeVariables(text: string) {
  for (const match of text.matchAll(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(:[+?-]|[+?-]|(?=\}))|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = match[1] ?? match[3];
    if (!name) continue;
    const braced = match[1] !== undefined;
    const start = match.index + match[0].length;
    const end = text.indexOf("}", start);
    if (braced && end < 0) continue;
    const operation = match[2];
    const fallback = operation === ":-" || operation === "-" ? text.slice(start, end) : "";
    // An empty outer value lets Compose evaluate a nested legacy setting at runtime.
    yield { name, braced, required: operation === ":?" || operation === "?", defaultValue: fallback.includes("${") ? "" : fallback };
  }
}

/** Names and development defaults, never inferred from the host's environment. */
export function environmentDefaults(model: ComposeModel): Record<string, string> {
  const values: Record<string, string> = {};
  function visit(value: unknown): void {
    if (typeof value === "string") for (const variable of composeVariables(value)) {
      if (variable.braced && !Object.hasOwn(values, variable.name)) values[variable.name] = variable.defaultValue;
    }
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  }
  visit(model);
  return values;
}
const browserSetting = /(?:^|_)(?:PW_TEST_CONNECT_WS_ENDPOINT|PLAYWRIGHT_BASE_URL|PLAYWRIGHT_WS_URL|SELENIUM_REMOTE_URL|CYPRESS_BASE_URL|CYPRESS_INSTALL_BINARY)$/;
const sensitive = /(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|_AUTH)(?:_|$)/i;
const managed = /(?:^|_)(?:DB_HOST|DB_PORT|MONGODB_HOST|MONGODB_PORT|CLICKHOUSE_HOST|CLICKHOUSE_HTTP_URL|CLICKHOUSE_PORT|REDIS_HOST|REDIS_PORT|REDIS_URL|MEMCACHED_HOST|MEMCACHED_PORT|MAIL_HOST|MAIL_PORT|RABBITMQ_HOST|RABBITMQ_PORT|ELASTICSEARCH_HOST|MEILISEARCH_HOST|TYPESENSE_HOST|TYPESENSE_PORT|AWS_ENDPOINT|MERCURE_URL)$/;
const assignment = /^([\uFEFF \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*)([^\r\n]*)/gm;
const trailingComment = /^(?:"(?:\\.|[^"\\])*"|'[^']*'|[^#]*?)([ \t]+#.*)$/;
const quoteEnv = (value: string) => JSON.stringify(value).replaceAll("$", "\\$");

function managedConnections(model: ComposeModel, app: string): Record<string, string> {
  return Object.fromEntries(Object.entries(model.services[app]?.environment ?? {}).filter(([key, value]) =>
    typeof value === "string" && value !== "" && !value.includes("$") && (managed.test(key) || browserSetting.test(key))));
}

export interface EnvironmentSetting {
  key: string;
  value: string;
  purpose: string;
  status: "Added" | "Updated" | "Removed" | "Unchanged";
}

export interface EnvironmentUpdate {
  file: string;
  added: string[];
  updated: string[];
  removed: string[];
  settings: EnvironmentSetting[];
}

function displaySetting(key: string, value: string | undefined, required: boolean, hostPort: boolean): Pick<EnvironmentSetting, "value" | "purpose"> {
  const purpose = required ? "Required for production" : hostPort ? "Published host port"
    : browserSetting.test(key) ? "Browser testing"
    : sensitive.test(key) ? "Credential"
    : managed.test(key) ? "Service connection" : "Application or service setting";
  // Report only static placeholders and numeric ports. Existing environment files
  // and extensions can store credentials under arbitrary names, including URLs.
  const display = !value ? "—" : value === "CHANGE_ME" ? "CHANGE_ME"
    : hostPort && !sensitive.test(key) && portNumber(value) !== undefined ? value : "******";
  return { value: display, purpose };
}

async function reconcile(path: string, defaults: Record<string, string>, changes: Record<string, string>,
  options: { privateFile?: boolean; production?: boolean; initial?: string; required?: ReadonlySet<string>; ports: ReadonlySet<string> }): Promise<EnvironmentUpdate> {
  const present = await exists(path);
  const destination = present ? await realpath(path) : path;
  const current = present ? await readFile(destination, "utf8") : options.initial ?? "";
  const declared = parseEnv(current);
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const removed = options.production ? Object.keys(declared).filter(key => browserSetting.test(key)) : [];
  const missing = Object.entries({ ...defaults, ...changes }).filter(([key]) => !Object.hasOwn(declared, key));
  const updated = Object.keys(changes).filter(key => Object.hasOwn(declared, key) && declared[key] !== changes[key]);
  const last = new Map([...current.matchAll(assignment)].map(match => [match[2]!, match.index]));
  let contents = current.replace(assignment, (line: string, prefix: string, key: string, value: string, index: number) => {
    const comment = trailingComment.exec(value)?.[1] ?? "";
    if (removed.includes(key)) return comment.trimStart();
    return updated.includes(key) && last.get(key) === index ? prefix + quoteEnv(changes[key]!) + comment : line;
  });
  const added = missing.map(([key]) => key);
  if (missing.length) {
    const section = missing.sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${quoteEnv(value)}`).join(eol);
    contents += `${contents && !contents.endsWith("\n") ? eol : ""}${eol}# JavaScript Ship${eol}${section}${eol}`;
  }
  if (contents !== current || (!present && contents)) {
    const mode = options.privateFile ? 0o600 : present ? (await stat(destination)).mode & 0o777 : 0o644;
    const directory = await mkdtemp(join(dirname(destination), ".ship-env-"));
    try {
      const pending = join(directory, "env");
      await writeFile(pending, contents, { mode });
      await rename(pending, destination);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  const written = parseEnv(contents);
  const addedKeys = new Set(added), updatedKeys = new Set(updated), removedKeys = new Set(removed);
  const settings: EnvironmentSetting[] = [...new Set([...Object.keys(defaults), ...Object.keys(changes), ...removed])].sort().map(key => ({
    key,
    ...displaySetting(key, Object.hasOwn(written, key) ? written[key] : undefined, options.required?.has(key) ?? false, options.ports.has(key)),
    status: removedKeys.has(key) ? "Removed" : !present || addedKeys.has(key) ? "Added" : updatedKeys.has(key) ? "Updated" : "Unchanged",
  }));
  return { file: path, added, updated, removed, settings };
}

export async function writeProjectEnvironment(root: string, development: ComposeModel, production: ComposeModel, app: string,
  additionalRequired: readonly string[] = [], hostPorts?: Partial<Record<"development" | "production", Record<string, string>>>): Promise<EnvironmentUpdate[]> {
  const path = (file: string) => resolve(root, file);
  const example = await exists(path(".env.example")) ? await readFile(path(".env.example"), "utf8") : "";
  const devManaged = { ...managedConnections(development, app), ...hostPorts?.development };
  const prodManaged = { ...managedConnections(production, app), ...hostPorts?.production };
  const productionValues = environmentDefaults(production);
  const required = new Set([...composeVariables(JSON.stringify(production))].filter(v => v.required).map(v => v.name));
  for (const key of additionalRequired) required.add(key);
  for (const key of required) productionValues[key] = "CHANGE_ME";
  for (const key of Object.keys(productionValues)) if (browserSetting.test(key)) delete productionValues[key];
  const developmentValues = environmentDefaults(development);
  const devPorts = new Set([...availablePorts(development, "development", {}, true).values()].map(port => port.variable));
  const prodPorts = new Set([...availablePorts(production, "production", {}, true).values()].map(port => port.variable));
  const results = [await reconcile(path(".env"), developmentValues, devManaged, { privateFile: true, initial: example, ports: devPorts })];
  const current = await exists(path(".env")) ? parseEnv(await readFile(path(".env"), "utf8")) : {};
  const placeholders = Object.fromEntries(Object.keys(current).filter(key => !browserSetting.test(key)).map(key => [key, ""]));
  const exampleDefaults = Object.fromEntries(Object.entries({ ...placeholders, ...developmentValues }).map(([key, value]) => [key, sensitive.test(key) ? "" : value]));
  results.push(await reconcile(path(".env.example"), exampleDefaults, devManaged, { ports: devPorts }));
  results.push(await reconcile(path(".env.production"), productionValues, prodManaged, { privateFile: true, production: true, required, ports: prodPorts }));
  const productionPlaceholders = Object.fromEntries(Object.entries(placeholders).filter(([key]) =>
    !Object.hasOwn(developmentValues, key) && !Object.hasOwn(devManaged, key)));
  results.push(await reconcile(path(".env.production.example"), { ...productionPlaceholders, ...productionValues }, prodManaged, { production: true, required, ports: prodPorts }));
  return results;
}
